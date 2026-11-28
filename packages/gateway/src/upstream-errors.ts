/**
 * Why a server failed, as a code the console puts into words. Used by the
 * gateway and by the console's "Test it".
 *
 * The person reading the result usually did not write the command that
 * failed -- it came from a catalog card or a pasted README -- so "spawn npx
 * ENOENT" is not an answer. A code is: the console turns `runtime-missing`
 * with `runtime: "npx"` into "Node.js is not installed" and a button that
 * shows how to install it. The original text is kept in `message`, under
 * "Details", for whoever wants it.
 *
 * Classification only reads what the failure already carries -- the error,
 * its cause chain, the spec and the last lines the server wrote -- plus a
 * stat of the folders the spec names. It never makes a request of its own;
 * the one thing that needs one, telling an old SSE-only server apart from a
 * wrong URL, is asked by the connection before it gives up (see
 * `UpstreamSseOnly`).
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { isSecretRef, type UpstreamProblem, type UpstreamProblemCode } from "hmcp-core";
import type { Upstream } from "./config.js";

/** Connecting took longer than `connect_timeout_ms`. */
export class UpstreamTimeout extends Error {
  constructor(message: string, readonly upstream: string, readonly limitMs: number) {
    super(message);
    this.name = "UpstreamTimeout";
  }
}

/**
 * A stdio server's process ended -- before it answered, or later, while it
 * was serving. Carries what the process left behind, because "it quit" with
 * no exit code and no last words is the least useful thing a log can say.
 */
export class UpstreamExited extends Error {
  constructor(
    readonly upstream: string,
    readonly exitCode: number | null,
    readonly stderrTail: readonly string[],
    readonly signal: string | null = null
  ) {
    super(
      `upstream "${upstream}" exited` +
        (exitCode !== null ? ` with code ${exitCode}` : signal ? ` on signal ${signal}` : "") +
        (stderrTail.length > 0 ? `; it last wrote: ${stderrTail[stderrTail.length - 1]}` : "")
    );
    this.name = "UpstreamExited";
  }
}

/**
 * The URL answers only the old HTTP+SSE transport (an event stream on GET,
 * nothing on POST). Streamable HTTP is what this gateway speaks, so this is a
 * dead end to be told about rather than a 405 to puzzle over.
 */
export class UpstreamSseOnly extends Error {
  constructor(readonly url: string) {
    super(`${url} only speaks the older SSE transport, not Streamable HTTP`);
    this.name = "UpstreamSseOnly";
  }
}

/** The programs a catalog entry or a pasted snippet launches through, by what has to be installed. */
const RUNTIMES: Record<string, string> = {
  npx: "npx",
  node: "node",
  npm: "npx",
  uvx: "uvx",
  uv: "uv",
  docker: "docker",
  python: "python",
  python3: "python",
  pip: "python",
  git: "git"
};

const NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED"
]);

const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);

const TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "EPROTO"
]);

interface Facts {
  readonly chain: readonly unknown[];
  readonly names: ReadonlySet<string>;
  readonly codes: ReadonlySet<string>;
  readonly text: string;
}

/** Every error in the `cause` chain, outermost first, bounded against a cycle. */
function causeChain(err: unknown): unknown[] {
  const out: unknown[] = [];
  let current: unknown = err;
  while (current !== undefined && current !== null && out.length < 8 && !out.includes(current)) {
    out.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return out;
}

function facts(err: unknown): Facts {
  const chain = causeChain(err);
  const names = new Set<string>();
  const codes = new Set<string>();
  const texts: string[] = [];
  for (const e of chain) {
    if (typeof e !== "object" || e === null) {
      texts.push(String(e));
      continue;
    }
    const { name, code, message } = e as { name?: unknown; code?: unknown; message?: unknown };
    if (typeof name === "string") names.add(name);
    if (typeof code === "string") codes.add(code);
    if (typeof message === "string") texts.push(message);
  }
  return { chain, names, codes, text: texts.join(" | ") };
}

function find<T>(chain: readonly unknown[], name: string): T | undefined {
  return chain.find((e) => typeof e === "object" && e !== null && (e as { name?: unknown }).name === name) as
    | T
    | undefined;
}

/** The HTTP status a failure carries, from the SDK's StreamableHTTPError (its `code`) or our own text. */
function httpStatus(f: Facts): number | undefined {
  for (const e of f.chain) {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "number" && code >= 100 && code < 600) return code;
  }
  const m = /\(HTTP (\d{3})\)|\bstatus(?: code)? (\d{3})\b|\breturned (\d{3})\b/i.exec(f.text);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw ? Number(raw) : undefined;
}

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** An argument that names a place on disk, rather than a flag or a package. */
function looksLikePath(arg: string): boolean {
  if (arg.startsWith("-") || arg.includes("://")) return false;
  return isAbsolute(arg) || arg.startsWith("~/") || arg === "~" || /^[A-Za-z]:[\\/]/.test(arg);
}

/**
 * A folder the spec names that is not there.
 *
 * The cwd always counts: a missing cwd makes Node report the *command* as
 * missing (`spawn npx ENOENT`), which would send someone off reinstalling
 * Node over a folder they renamed. An argument counts when it reads like a
 * folder (no extension): a missing *file* is more often the script being run
 * or a database the server will create, and calling either a missing folder
 * would send someone looking for the wrong thing. The server's own last
 * words, in the tail, cover those.
 */
function missingFolder(spec: Upstream, includeArgs: boolean): string | undefined {
  if (spec.transport !== "stdio") return undefined;
  if (spec.cwd && !existsSync(expandHome(spec.cwd))) return spec.cwd;
  if (!includeArgs) return undefined;
  for (const arg of spec.args) {
    const candidate = arg.includes("=") && !looksLikePath(arg) ? arg.slice(arg.indexOf("=") + 1) : arg;
    if (!looksLikePath(candidate)) continue;
    const full = expandHome(candidate);
    if (existsSync(full)) continue;
    if (!/\.[A-Za-z0-9]{1,6}$/.test(basename(full))) return candidate;
  }
  return undefined;
}

/** The literal values in a spec's env and headers, which must never be repeated in a problem. */
export function specValues(spec: Upstream): string[] {
  const record = spec.transport === "stdio" ? spec.env : spec.headers;
  return Object.values(record).filter((v): v is string => typeof v === "string" && !isSecretRef(v));
}

/**
 * Replaces every known value with `[redacted]`.
 *
 * Short values are left alone: an env of `DEBUG=1` would otherwise turn
 * every "1" in a log line into noise, and a value that short is not a
 * credential anyone could lose. Anything that came out of the locked-keys
 * file is redacted whatever its length -- the caller passes those as `always`.
 */
export function scrub(text: string, values: readonly string[], always: readonly string[] = []): string {
  let out = text;
  const all = [...always.filter((v) => v.length > 0), ...values.filter((v) => v.length >= 6)];
  // Longest first, so a value that contains another is replaced whole.
  for (const v of [...new Set(all)].sort((a, b) => b.length - a.length)) out = out.split(v).join("[redacted]");
  return out;
}

function hostOf(spec: Upstream): string | undefined {
  if (spec.transport !== "http") return undefined;
  try {
    return new URL(spec.url).host;
  } catch {
    return undefined;
  }
}

/**
 * What the Docker CLI says when Docker Desktop (the daemon) isn't running,
 * across versions and systems: the old "Cannot connect to the Docker daemon",
 * 29.x's "failed to connect to the docker API at unix:///var/run/docker.sock",
 * and Windows' named pipe.
 */
const DOCKER_NOT_RUNNING =
  /Cannot connect to the Docker daemon|docker daemon is not running|error during connect|Is the docker daemon running|failed to connect to the docker API|check if the path is correct and if the daemon is running|dial unix [^\s]*docker\.sock|docker_engine.*(cannot find|not found|no such)|pipe\/docker_engine|Docker Desktop is (not running|starting|stopped|unable to start)|daemon is not running/i;

/**
 * A name and password before an address's host, or a key-named query value,
 * taken out of a message: messages are what people screenshot and paste into
 * support chats.
 */
export function withoutAddressKeys(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@"']+@/gi, "$1")
    .replace(/([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|auth[_-]?token|auth|secret|client[_-]?secret|password|pass|pwd|sig|signature)=)[^&\s"']+/gi, "$1[removed]");
}

export interface ClassifyOptions {
  /**
   * Values resolved from the locked-keys file for this spec. Redacted from
   * the message and the stderr tail whatever their length.
   */
  readonly redact?: readonly string[];
}

export function classifyUpstreamError(
  err: unknown,
  spec: Upstream,
  stderrTail: readonly string[] = [],
  options: ClassifyOptions = {}
): UpstreamProblem {
  const f = facts(err);
  const literals = specValues(spec);
  const clean = (s: string): string => withoutAddressKeys(scrub(s, literals, options.redact ?? []));

  const exited = find<UpstreamExited>(f.chain, "UpstreamExited");
  const tailSource = stderrTail.length > 0 ? stderrTail : (exited?.stderrTail ?? []);
  const tail = tailSource.slice(-20).map(clean);

  const make = (code: UpstreamProblemCode, detail: UpstreamProblem["detail"] = {}): UpstreamProblem => {
    let message = clean(f.text || String(err));
    // The gateway's own log advice ("run that by hand", "raise connect_timeout_ms") is for its log, not for a person's screen.
    if (code === "timeout") message = message.replace(/\s*(It was started as:|Run that by hand|Raise connect_timeout_ms)[\s\S]*$/, "").trim() || message;
    const d = { ...detail, ...(tail.length > 0 ? { stderrTail: tail } : {}) };
    return { code, message, ...(Object.keys(d).length > 0 ? { detail: d } : {}) };
  };

  const command = spec.transport === "stdio" ? spec.command : undefined;
  const commandBase = command ? basename(command).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase() : undefined;
  const runtime = commandBase ? RUNTIMES[commandBase] : undefined;

  // Locked keys and sign-in first: a missing key can make anything else fail too.
  const missing = find<{ secretName: string }>(f.chain, "SecretMissing");
  if (missing) return make("secret-missing", { secret: missing.secretName });
  const signIn = find<{ secretName: string }>(f.chain, "NeedsSignIn");
  if (signIn) return make("needs-sign-in", { secret: signIn.secretName });

  if (find(f.chain, "UpstreamSseOnly")) return make("sse-only", { ...(hostOf(spec) ? { host: hostOf(spec)! } : {}) });

  // Spawning. A missing cwd looks exactly like a missing command, so it is checked first.
  if (f.codes.has("ENOENT") && /\bspawn\b/.test(f.text)) {
    const folder = missingFolder(spec, false);
    if (folder) return make("folder-missing", { path: folder });
    if (runtime) return make("runtime-missing", { runtime, ...(command ? { command } : {}) });
    return make("command-not-found", { ...(command ? { command } : {}) });
  }
  if (f.codes.has("EACCES") && /\bspawn\b/.test(f.text)) {
    return make("command-not-found", { ...(command ? { command } : {}) });
  }

  // Docker installed but not running: the CLI exists, the daemon does not answer.
  const said = `${tail.join("\n")}\n${f.text}`;
  if (
    commandBase === "docker" &&
    DOCKER_NOT_RUNNING.test(said)
  ) {
    return make("runtime-not-running", { runtime: "docker", command: command! });
  }

  if (find(f.chain, "UpstreamTimeout") || f.names.has("TimeoutError") || f.codes.has("ETIMEDOUT")) {
    return make("timeout");
  }

  const tlsCode = [...f.codes].find((c) => TLS_CODES.has(c) || c.startsWith("CERT_") || c.startsWith("ERR_TLS_"));
  if (tlsCode || /certificate|self[- ]signed|unable to verify the first certificate/i.test(f.text)) {
    return make("tls", { ...(hostOf(spec) ? { host: hostOf(spec)! } : {}) });
  }
  if ([...f.codes].some((c) => NETWORK_CODES.has(c)) || /\b(ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN)\b/.test(f.text)) {
    return make("network", { ...(hostOf(spec) ? { host: hostOf(spec)! } : {}) });
  }
  if ([...f.codes].some((c) => TIMEOUT_CODES.has(c))) return make("timeout");

  const egress = find<{ code?: string }>(f.chain, "EgressDenied");
  if (egress) {
    const host = hostOf(spec);
    const withHost = host ? { host } : {};
    if (egress.code === "dns" || egress.code === "network") return make("network", withHost);
    if (egress.code === "aborted") return make("timeout", withHost);
    return make("egress-refused", withHost);
  }

  if (f.names.has("UpstreamCredentialRejected") || f.names.has("UnauthorizedError")) {
    return make("auth-rejected", { status: 401 });
  }

  const status = httpStatus(f);
  if (spec.transport === "http") {
    if (status === 401 || status === 403) return make("auth-rejected", { status });
    if (status === 404 || status === 405 || status === 406 || status === 415) return make("not-mcp", { status });
    if (/Unexpected content type|text\/html|is not valid JSON|Unexpected token/i.test(f.text) || f.names.has("SyntaxError")) {
      return make("not-mcp", { ...(status !== undefined && status > 0 ? { status } : {}) });
    }
    if (f.names.has("ZodError") || /invalid_union|"code":\s*"invalid/i.test(f.text)) return make("not-mcp");
  }

  if (exited || /Connection closed/i.test(f.text)) {
    const folder = missingFolder(spec, true);
    if (folder) return make("folder-missing", { path: folder });
    return make("exited", { exitCode: exited?.exitCode ?? null });
  }

  // A stdio child whose stdout is not JSON-RPC: something answered, but not MCP.
  if (spec.transport === "stdio" && (f.names.has("SyntaxError") || f.names.has("ZodError"))) return make("not-mcp");

  return make("unknown");
}
