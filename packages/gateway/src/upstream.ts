import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ChildProcess } from "node:child_process";
import { credentialFetch } from "./credential.js";
import { EgressDenied, isSecretRef, resolveSecretRecord, type EgressGuard, type SecretStore } from "hmcp-core";
import type { Upstream } from "./config.js";
import type { Readable } from "node:stream";
import type { UpstreamTokenSource } from "./contracts.js";
import { UpstreamExited, UpstreamSseOnly, scrub, specValues } from "./upstream-errors.js";
import { VERSION } from "./version.js";

/** How many of a server's last stderr lines are kept for a problem report. */
export const STDERR_TAIL_LINES = 20;

/**
 * The SDK's stdio transport, plus the one fact it does not keep: how the
 * child ended. "Exited with code 1" next to the server's last words is the
 * whole diagnosis for most broken servers, and the SDK drops the code on the
 * floor in its `close` handler. Read off the child right after spawn, which is
 * the only moment the private handle is guaranteed to be there.
 */
class WatchedStdioTransport extends StdioClientTransport {
  exitCode: number | null = null;
  exitSignal: string | null = null;
  exited = false;

  override async start(): Promise<void> {
    await super.start();
    const child = (this as unknown as { _process?: ChildProcess })._process;
    child?.once("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
    });
  }
}

export interface UpstreamTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  /**
   * The upstream's own output schema, when it declared one. Carried verbatim
   * and never synthesised: half a tool's contract is what comes back.
   */
  readonly outputSchema: unknown | undefined;
  readonly annotations:
    | { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; title?: string }
    | undefined;
}

/**
 * A resource as the upstream advertises it. `uri` is the identifier the model
 * sends back verbatim, so it is carried exactly as given and never rewritten.
 */
export interface UpstreamResource {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string | undefined;
  /** A template (`docs://{id}`) rather than a resource that exists now. */
  readonly template: boolean;
}

export interface UpstreamPrompt {
  readonly name: string;
  readonly description: string;
  readonly arguments: readonly { name: string; description?: string; required?: boolean }[];
}

/**
 * How many pages of one list to follow before giving up.
 *
 * Every list in the protocol may be paginated and the cursor is opaque, so
 * there is nothing in a cursor to tell a well-behaved server from one that
 * answers every request with another page. The cap bounds the second case:
 * 500 pages is far past any real inventory and still finite.
 */
const PAGE_LIMIT = 500;

/**
 * Follows a paginated list to its end, collecting every page.
 *
 * A server stops by omitting `nextCursor`. A server that repeats a cursor, or
 * that answers an empty page while still offering one, would otherwise loop
 * forever holding up startup, so both end the walk.
 */
async function allPages<T>(
  fetch: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string | undefined }>
): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGE_LIMIT; page += 1) {
    const { items, nextCursor } = await fetch(cursor);
    out.push(...items);
    if (nextCursor === undefined || nextCursor === cursor || seen.has(nextCursor)) break;
    seen.add(nextCursor);
    cursor = nextCursor;
  }
  return out;
}

/**
 * A connection to one upstream MCP server. HTTP upstreams are vetted by the
 * egress guard before a connection is opened, so the allowlist and the SSRF
 * checks apply to servers we did not build just as they do to a REST API.
 */
export class UpstreamConnection {
  readonly client: Client;
  private tools: UpstreamTool[] = [];
  private resources: UpstreamResource[] = [];
  private prompts: UpstreamPrompt[] = [];
  /** Set by `close()`, so an intended close is not reported as a crash. */
  private closing = false;

  private constructor(
    readonly spec: Upstream,
    client: Client,
    private readonly tail: string[],
    private readonly transport: WatchedStdioTransport | undefined
  ) {
    this.client = client;
  }

  /** The last lines a stdio server wrote to stderr, secrets removed. */
  stderrTail(): string[] {
    return [...this.tail];
  }

  /**
   * Calls back once if the server goes away on its own -- a stdio child that
   * exits or crashes while serving. Not called for `close()`.
   */
  onClosed(listener: (err: UpstreamExited) => void): void {
    const previous = this.client.onclose;
    this.client.onclose = () => {
      previous?.();
      if (this.closing || this.spec.transport !== "stdio") return;
      listener(
        new UpstreamExited(
          this.spec.name,
          this.transport?.exitCode ?? null,
          this.stderrTail(),
          this.transport?.exitSignal ?? null
        )
      );
    };
  }

  /**
   * Reads a stdio upstream's stderr and hands over whole lines.
   *
   * Whole lines rather than chunks, because a chunk boundary falls mid-message
   * and a half-line prefixed with the upstream's name is worse than no line
   * at all. The stream is read to its end either way: this is the only place
   * a stdio server can say why it will not start.
   */
  private static drainStderr(stream: Readable, name: string, sink: (line: string) => void): void {
    let held = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      held += chunk;
      const lines = held.split("\n");
      // The last element is whatever came after the final newline: either the
      // empty string, or the start of a line still being written.
      held = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() !== "") sink(`[${name}] ${line}`);
      }
    });
    stream.on("end", () => {
      if (held.trim() !== "") sink(`[${name}] ${held}`);
      held = "";
    });
    // A read error on a stream that exists only for diagnostics must not take
    // down the connection it belongs to.
    stream.on("error", () => undefined);
  }

  static async connect(
    spec: Upstream,
    egress: EgressGuard,
    options: {
      /**
       * Where a stdio upstream's stderr lines go. The default is the
       * gateway's own stderr, which is safe even over stdio: stdout is the
       * protocol, stderr is not.
       */
      readonly onStderr?: (line: string) => void;
      /** Where `{ secret: name }` values are resolved from. */
      readonly secrets?: SecretStore;
      /** For an http upstream with `oauth:`: where its Authorization header comes from. */
      readonly tokenSource?: UpstreamTokenSource;
      /** Aborting closes whatever was started, so a timed-out connect leaves no child behind. */
      readonly signal?: AbortSignal;
      /** Receives the values resolved from the locked-keys file, so a caller can redact them too. */
      readonly onResolved?: (values: string[]) => void;
    } = {}
  ): Promise<UpstreamConnection> {
    const client = new Client(
      { name: "hmcp-gateway", version: VERSION },
      // The gateway does not forward sampling or elicitation on the upstream's
      // behalf: an upstream server must not be able to prompt the human
      // through us, because the human's trust is in the gateway's prompts.
      { capabilities: {} }
    );

    const tail: string[] = [];
    let watched: WatchedStdioTransport | undefined;
    const abort = () => void client.close().catch(() => undefined);
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("connect aborted");
    options.signal?.addEventListener("abort", abort, { once: true });

    // What came out of the locked-keys file, so no log line or problem report repeats it.
    const record = spec.transport === "stdio" ? spec.env : spec.headers;
    const secretValues = Object.entries(record)
      .filter(([, v]) => isSecretRef(v))
      .map(([k]) => k);
    const literals = specValues(spec);

    try {
      if (spec.transport === "stdio") {
        // Throws SecretMissing, which the caller reports as "secret-missing".
        const env: Record<string, string> = resolveSecretRecord(spec.env, options.secrets);
        const resolved = secretValues.map((k) => env[k]!).filter((v) => v !== undefined);
        options.onResolved?.(resolved);
        for (const name of spec.pass_env) {
          const value = process.env[name];
          if (value !== undefined) env[name] = value;
        }
        // A child process gets only what the config names, so the gateway's own
        // credentials are not handed to every upstream by default.
        watched = new WatchedStdioTransport({
          command: spec.command,
          args: spec.args,
          env,
          ...(spec.cwd ? { cwd: spec.cwd } : {}),
          stderr: "pipe"
        });
        /*
         * Before `connect`: the SDK hands out the stderr stream ahead of the
         * spawn precisely so that a server which writes why it cannot start
         * and exits is heard. Those last lines are the tail kept for the
         * problem report, and the only explanation a broken server gives.
         */
        const sink =
          options.onStderr ??
          ((line: string) => {
            process.stderr.write(`${line}\n`);
          });
        if (watched.stderr) {
          UpstreamConnection.drainStderr(watched.stderr as Readable, spec.name, (line) => {
            const clean = scrub(line, literals, resolved);
            tail.push(clean.slice(`[${spec.name}] `.length));
            if (tail.length > STDERR_TAIL_LINES) tail.shift();
            sink(clean);
          });
        }
        try {
          await client.connect(watched);
        } catch (err) {
          /*
           * "Connection closed" says nothing a person can act on. If the
           * child is gone, say that it exited, with its code and its last
           * words -- after a beat, because the exit and the final stderr
           * bytes can land just after the protocol notices.
           */
          if (/Connection closed/i.test((err as Error)?.message ?? "")) {
            await new Promise((r) => setTimeout(r, 50));
            if (watched.exited || !watched.pid) {
              throw Object.assign(
                new UpstreamExited(spec.name, watched.exitCode, [...tail], watched.exitSignal),
                { cause: err }
              );
            }
          }
          throw err;
        }
      } else {
        const check = egress.check(spec.url, "POST");
        if (!check.ok) {
          throw new EgressDenied(
            `upstream "${spec.name}" at ${spec.url} is not permitted by egress policy: ${check.reason}`,
            check.code ?? "refused"
          );
        }
        // Resolving here refuses an upstream URL that points into private space
        // before any connection is attempted.
        await egress.resolveVerified(new URL(spec.url).hostname);
        const headers = resolveSecretRecord(spec.headers, options.secrets);
        options.onResolved?.(secretValues.map((k) => headers[k]!).filter((v) => v !== undefined));
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(spec.url), {
              requestInit: { headers },
              /*
               * One client for the process, with the headers decided at send time
               * rather than baked in here. This is what lets a caller's own
               * credential reach the upstream without the gateway ever storing
               * one, and it re-runs the egress check per request instead of only
               * at connect. Outside a tool call -- here, and for tool discovery
               * -- there is no credential in scope, so these requests carry the
               * configured headers and nothing else.
               */
              fetch: credentialFetch(spec, egress, options.tokenSource)
            })
          );
        } catch (err) {
          const status = (err as { code?: unknown }).code;
          if ((status === 404 || status === 405 || status === 400) && (await UpstreamConnection.answersSse(spec.url, egress))) {
            throw new UpstreamSseOnly(spec.url);
          }
          throw err;
        }
      }

      const connection = new UpstreamConnection(spec, client, tail, watched);
      await connection.refreshTools();
      await connection.refreshResources();
      await connection.refreshPrompts();
      return connection;
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * Whether a URL that refused a POST answers a GET with an event stream --
   * the shape of the old HTTP+SSE transport. Asked only after a failure, so a
   * working server never sees the extra request, and bounded to a few
   * seconds because the answer is only worth a better error message.
   */
  private static async answersSse(url: string, egress: EgressGuard): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref?.();
    try {
      const response = await egress.streamingFetch(url, {
        method: "GET",
        headers: { accept: "text/event-stream" },
        signal: controller.signal
      });
      const type = response.headers.get("content-type") ?? "";
      // Not cancelled: aborting the request below ends the stream without
      // leaving the guard's size-cap pipe rejected with nobody listening.
      return response.ok && type.toLowerCase().startsWith("text/event-stream");
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** What this upstream offers beyond tools, as it declared at initialize. */
  get offers(): { resources: boolean; prompts: boolean } {
    const capabilities = this.client.getServerCapabilities();
    return { resources: capabilities?.resources !== undefined, prompts: capabilities?.prompts !== undefined };
  }

  async refreshTools(): Promise<UpstreamTool[]> {
    const capabilities = this.client.getServerCapabilities();
    if (!capabilities?.tools) {
      this.tools = [];
      return this.tools;
    }
    const tools = await allPages(async (cursor) => {
      const page = await this.client.listTools(cursor === undefined ? undefined : { cursor });
      return { items: page.tools, nextCursor: page.nextCursor };
    });
    this.tools = tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations as UpstreamTool["annotations"]
    }));
    return this.tools;
  }

  listTools(): readonly UpstreamTool[] {
    return this.tools;
  }

  /**
   * Resources, including templates, which are listed by a separate call and
   * are the same thing to everything downstream: an advertised description
   * and a URI the model will send back.
   */
  async refreshResources(): Promise<UpstreamResource[]> {
    if (!this.offers.resources) {
      this.resources = [];
      return this.resources;
    }
    const found: UpstreamResource[] = [];
    const resources = await allPages(async (cursor) => {
      const page = await this.client.listResources(cursor === undefined ? undefined : { cursor });
      return { items: page.resources, nextCursor: page.nextCursor };
    });
    for (const r of resources) {
      found.push({
        uri: r.uri,
        name: r.name ?? r.uri,
        description: r.description ?? "",
        mimeType: r.mimeType,
        template: false
      });
    }
    /*
     * Not every server that has resources has templates, and the SDK answers
     * "method not found" rather than an empty list. That is not a failure
     * worth refusing an upstream over.
     */
    try {
      const templates = await allPages(async (cursor) => {
        const page = await this.client.listResourceTemplates(cursor === undefined ? undefined : { cursor });
        return { items: page.resourceTemplates, nextCursor: page.nextCursor };
      });
      for (const t of templates) {
        found.push({
          uri: t.uriTemplate,
          name: t.name ?? t.uriTemplate,
          description: t.description ?? "",
          mimeType: t.mimeType,
          template: true
        });
      }
    } catch {
      /* no templates on this server */
    }
    this.resources = found;
    return this.resources;
  }

  listResources(): readonly UpstreamResource[] {
    return this.resources;
  }

  async refreshPrompts(): Promise<UpstreamPrompt[]> {
    if (!this.offers.prompts) {
      this.prompts = [];
      return this.prompts;
    }
    const prompts = await allPages(async (cursor) => {
      const page = await this.client.listPrompts(cursor === undefined ? undefined : { cursor });
      return { items: page.prompts, nextCursor: page.nextCursor };
    });
    this.prompts = prompts.map((p) => ({
      name: p.name,
      description: p.description ?? "",
      arguments: (p.arguments ?? []).map((a) => ({
        name: a.name,
        ...(a.description === undefined ? {} : { description: a.description }),
        ...(a.required === undefined ? {} : { required: a.required })
      }))
    }));
    return this.prompts;
  }

  listPrompts(): readonly UpstreamPrompt[] {
    return this.prompts;
  }

  /**
   * Calls back when this upstream announces that its tool list changed.
   *
   * Registered only when the upstream said it would send them, because the
   * SDK treats a handler for an undeclared notification as a programming
   * error rather than ignoring it.
   */
  onToolsChanged(listener: () => void): void {
    if (this.client.getServerCapabilities()?.tools?.listChanged !== true) return;
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listener();
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.client.callTool({ name, arguments: args });
  }

  async readResource(uri: string): Promise<unknown> {
    return this.client.readResource({ uri });
  }

  async getPrompt(name: string, args: Record<string, string>): Promise<unknown> {
    return this.client.getPrompt({ name, arguments: args });
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.client.close();
  }
}
