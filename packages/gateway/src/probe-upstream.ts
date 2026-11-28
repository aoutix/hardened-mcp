/**
 * Connect to one server, list what it offers, decide each tool, disconnect.
 * The console's "Test it". CONTRACT (phase 0); implemented by workstream F
 * from adopt-cli.ts's probe()/probeEach().
 *
 * Built on a real `Gateway` rather than a bare MCP client, because the point
 * of testing is to show what the AI app will actually get: the names as the
 * gateway exposes them, descriptions after injection handling, the tools the
 * gateway withholds, and the verdict policy gives each one. A bare client
 * would show the server's own view, which is the one view nobody will use.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  decide,
  resolveEffect,
  resolveSecretRecord,
  RuleSchema,
  type Policy,
  type Rule,
  type SecretStore,
  type UpstreamProblem
} from "hmcp-core";
import { GatewayConfigSchema, type Upstream } from "./config.js";
import type { ProbeOutcome, ProbeTool, ProbeVerdict } from "./contracts.js";
import { Gateway, type GatewayOptions } from "./gateway.js";
import { applyPack, loadPacks } from "./packs.js";
import { classifyUpstreamError } from "./upstream-errors.js";
import { VERSION } from "./version.js";

export interface ProbeUpstreamOptions {
  /** The gateway's policy, with the upstream's hosts already allowed for the test. */
  policy: Policy;
  /** Where `{ secret }` values resolve from. */
  secrets?: SecretStore;
  /** Folder the server starts in when it has no cwd. */
  cwd: string;
  timeoutMs?: number;
  /** Rule pack to preview against the tools found. */
  packId?: string;
  within?: string[];
  /**
   * Stops the test: the gateway it built is closed, which closes the server
   * it started, and the probe returns once that is done. The console's hard
   * stop uses it, so a test past its time does not go on in the background.
   */
  signal?: AbortSignal;
  /**
   * A harmless call to make once the tools are listed (from our own catalog
   * only), so a wrong key or an unusable file shows up in the test. Its
   * answer is never shown; only whether it failed, and why in plain words.
   */
  checkCall?: { tool: string; args: Record<string, unknown> };
}

/** How long the check call may take: it is a nicety, not the test. */
const CHECK_TIMEOUT_MS = 8_000;

const DEFAULT_TIMEOUT_MS = 20_000;
/** How many stderr lines a failure carries; enough to show the error, not the whole log. */
const STDERR_TAIL = 20;
const KEPT = "[kept secret]";

/**
 * Options the gateway takes once workstream B threads them through. Passed
 * now so the probe needs no change when it lands; a Gateway that does not
 * know them ignores them.
 */
type ProbeGatewayOptions = GatewayOptions & {
  readonly secrets?: SecretStore;
  readonly onUpstreamStderr?: (upstream: string, line: string) => void;
};

export async function probeUpstream(spec: Upstream, options: ProbeUpstreamOptions): Promise<ProbeOutcome> {
  const started = Date.now();
  const stderr: string[] = [];
  /** Every resolved secret value, so none can leave in an error or a stderr line. */
  const values: string[] = [];
  const scrub = (text: string): string =>
    values.reduce((out, value) => (value.length >= 4 ? out.split(value).join(KEPT) : out), text);

  const failed = (err: unknown): ProbeOutcome => ({
    ok: false,
    problem: scrubProblem(classifyUpstreamError(err, spec, stderr.slice(-STDERR_TAIL).map(scrub)), scrub),
    tools: [],
    resources: 0,
    prompts: 0,
    findings: [],
    elapsedMs: Date.now() - started
  });

  /*
   * `{ secret }` values are resolved here, in memory, rather than left for the
   * connection: the config handed to the gateway below is never written to
   * disk, so the value exists only in this process for as long as the test
   * runs -- and a missing key is reported as that, before anything starts.
   * The store is still passed on for what only the gateway can resolve: a
   * sign-in (`oauth:`), whose token source belongs to the connection.
   */
  let resolved: Upstream;
  try {
    resolved = resolveRefs(spec, options.secrets, values);
  } catch (err) {
    return failed(err);
  }

  /*
   * The audit log and approvals store go to a scratch folder. A test is not
   * the gateway running: a server someone tried and did not keep should not
   * leave records in the log they will later read as their gateway's history.
   */
  const scratch = mkdtempSync(join(tmpdir(), "hmcp-probe-"));
  // Who made it, so a console that starts after a crash can tell a leftover from a test still running.
  writeFileSync(join(scratch, "owner"), String(process.pid), { mode: 0o600 });
  const childrenBefore = childPids();
  const policy: Policy = {
    ...structuredClone(options.policy),
    audit: { ...options.policy.audit, path: join(scratch, "audit.jsonl"), on_failure: "continue" },
    approvals: { ...options.policy.approvals, store_path: join(scratch, "approvals.sqlite") }
  };
  // The check call is the test's own, not the AI's: it runs whatever protection is set to, and is written nowhere that lasts.
  if (options.checkCall) policy.enforcement = "observe";
  const config = GatewayConfigSchema.parse({
    version: 1,
    name: "hmcp-test",
    policy: {},
    upstreams: [{ ...resolved, ...(resolved.transport === "stdio" && !resolved.cwd ? { cwd: options.cwd } : {}) }],
    connect_timeout_ms: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    // One server, connected once: it either works or the test says why.
    startup: "strict",
    upstream_reload: false,
    policy_reload: false
  });

  const signal = options.signal;
  let gateway: Gateway | undefined;
  let onAbort: (() => void) | undefined;
  let work: Promise<ProbeOutcome> | undefined;
  const run = async (): Promise<ProbeOutcome> => {
    const gatewayOptions: ProbeGatewayOptions = {
      config,
      policy,
      cwd: options.cwd,
      ...(options.secrets ? { secrets: options.secrets } : {}),
      onUpstreamStderr: (_upstream, line) => {
        stderr.push(line);
        if (stderr.length > STDERR_TAIL * 2) stderr.splice(0, stderr.length - STDERR_TAIL);
      }
    };
    gateway = new Gateway(gatewayOptions);
    /*
     * Recorded while it connects, not only after: a server that hangs while
     * starting is exactly the one a crash leaves behind, and a record written
     * after connecting was never written for it (R2 N1).
     */
    const recorder = setInterval(() => recordChildren(scratch, childrenBefore), CHILD_RECORD_MS);
    recorder.unref?.();
    try {
      await gateway.connectUpstreams();
    } finally {
      clearInterval(recorder);
      recordChildren(scratch, childrenBefore);
    }
    // Stopped while connecting: go no further on a gateway being closed.
    if (signal?.aborted) throw signal.reason;

    const inventory = gateway.inventory();
    const prefix = config.namespace ? `${spec.name}__` : "";
    const packRules = previewPackRules(options, spec.name, config.namespace, inventory.map((t) => t.localName));
    const preview: Policy = packRules.length > 0 ? { ...policy, rules: [...policy.rules, ...packRules] } : policy;
    const packIds = new Set(packRules.map((r) => r.id));

    const tools: ProbeTool[] = inventory.map((entry) => {
      const effect = resolveEffect({ tool: entry.localName, effect: entry.effect ?? undefined, policy: preview });
      const decision = decide({ tool: entry.localName, effect: entry.effect ?? undefined, policy: preview, argsUnknown: true });
      return {
        name: entry.tool.name,
        exposedName: entry.localName,
        ...(entry.title ? { title: entry.title } : {}),
        description: entry.description,
        effect: effect ?? "unknown",
        verdict: entry.hidden ? "blocked" : verdictOf(decision.kind),
        ...(packIds.has(decision.ruleId) ? { packRule: true } : {}),
        ...(entry.hidden
          ? { withheld: "Its description carries instructions aimed at the AI, so it is hidden from the app." }
          : {})
      };
    });
    for (const held of gateway.withheld()) {
      tools.push({
        name: held.localName.startsWith(prefix) ? held.localName.slice(prefix.length) : held.localName,
        exposedName: held.localName,
        description: "",
        effect: "unknown",
        verdict: "blocked",
        withheld: held.reason
      });
    }

    const scan = gateway.scanUpstreams();
    const findings = scan.findings.map((f) => ({
      severity: f.severity,
      message: `${f.title}. ${f.message}`,
      ...(toolOf(f.location.path, inventory.map((t) => t.localName)) ?? {})
    }));

    const { resources, prompts } = await countRelayed(gateway);
    if (options.checkCall && inventory.some((t) => t.tool.name === options.checkCall!.tool)) {
      const problem = await runCheckCall(gateway, `${prefix}${options.checkCall.tool}`, options.checkCall.args, scrub);
      if (problem) return { ok: false, problem, tools, resources, prompts, findings, elapsedMs: Date.now() - started };
    }
    return { ok: true, tools, resources, prompts, findings, elapsedMs: Date.now() - started };
  };

  try {
    if (signal?.aborted) throw signal.reason;
    work = run();
    if (!signal) return await work;
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason ?? new Error("the test was stopped"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([work, stopped]);
  } catch (err) {
    return failed(err);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    await gateway?.close().catch(() => undefined);
    if (signal?.aborted && work) {
      /*
       * Stopped part way: wait for the rest to finish failing, now that the
       * gateway is closed (a connect still under way ends at connect_timeout_ms
       * and closes what it opened), then close again for anything it opened
       * after the first close -- before the scratch folder goes.
       */
      await work.catch(() => undefined);
      await gateway?.close().catch(() => undefined);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** This process's child processes, by pid; empty where `pgrep` is missing (Windows). */
/** How often a test's servers are written down while it connects. */
const CHILD_RECORD_MS = 400;

function childPids(parent: number = process.pid): Set<number> {
  try {
    const out = execFileSync("pgrep", ["-P", String(parent)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    return new Set(out.split(/\s+/).filter(Boolean).map(Number));
  } catch {
    return new Set();
  }
}

/**
 * The servers this test started, and every process they started in turn,
 * with when each started, written beside the scratch files. A wrapper
 * (`sh -c "node server & wait"`) whose real server is its own child is
 * written down with that child (R2 N1, round 3). If the console is killed
 * mid-test, the next console start stops exactly these -- and only while they
 * are still orphaned (or the child of one being stopped) and are the same
 * processes (a reused pid has a different start time).
 */
function recordChildren(scratch: string, before: Set<number>): void {
  try {
    const tree: number[] = [];
    const queue = [...childPids()].filter((p) => !before.has(p));
    while (queue.length > 0 && tree.length < 200) {
      const pid = queue.shift()!;
      if (tree.includes(pid)) continue;
      tree.push(pid);
      queue.push(...childPids(pid));
    }
    const lines = tree.flatMap((pid) => {
      try {
        const lstart = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
        return lstart ? [`${pid}\t${lstart}`] : [];
      } catch {
        return [];
      }
    });
    if (lines.length > 0) writeFileSync(join(scratch, "children"), lines.join("\n") + "\n", { mode: 0o600 });
  } catch {
    /* best effort: a record that can't be written only means a crash leftover can't be stopped later */
  }
}

function verdictOf(kind: "allow" | "approve" | "deny"): ProbeVerdict {
  return kind === "allow" ? "run" : kind === "approve" ? "ask" : "blocked";
}

/** The spec with every `{ secret }` env/header value replaced by its value. */
function resolveRefs(spec: Upstream, store: SecretStore | undefined, values: string[]): Upstream {
  const record = spec.transport === "stdio" ? spec.env : spec.headers;
  const hasRef = Object.values(record).some((v) => typeof v !== "string");
  if (!hasRef) return spec;
  const plain = resolveSecretRecord(record, store);
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string") values.push(plain[key]!, ...(value.prefix ? [plain[key]!.slice(value.prefix.length)] : []));
  }
  return spec.transport === "stdio" ? { ...spec, env: plain } : { ...spec, headers: plain };
}

function scrubProblem(problem: UpstreamProblem, scrub: (text: string) => string): UpstreamProblem {
  return {
    ...problem,
    message: scrub(problem.message),
    ...(problem.detail
      ? {
          detail: {
            ...problem.detail,
            ...(problem.detail.stderrTail ? { stderrTail: problem.detail.stderrTail.map(scrub) } : {})
          }
        }
      : {})
  };
}

/**
 * The rules a pack would add, as policy rules, for the tools actually found.
 * Appended after the policy's own rules, which is where install puts them: a
 * rule someone wrote by hand keeps deciding the tool it names.
 */
function previewPackRules(
  options: ProbeUpstreamOptions,
  upstreamName: string,
  namespace: boolean,
  advertised: string[]
): Rule[] {
  if (!options.packId) return [];
  const pack = loadPacks().find((p) => p.name === options.packId);
  if (!pack) return [];
  const within = options.within;
  const applied = applyPack(pack, { upstreamName, namespace, advertised, within });
  return applied.rules.flatMap((rule) => {
    const parsed = RuleSchema.safeParse(rule);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Which tool a scanner finding is about, from its location path. */
function toolOf(path: string | undefined, names: string[]): { tool: string } | undefined {
  if (!path) return undefined;
  const found = names.find((n) => path === n || path.includes(`.${n}.`) || path.endsWith(`.${n}`) || path.startsWith(`${n}.`));
  return found ? { tool: found } : undefined;
}

/** What a check call's failure says about a key. */
const KEY_REFUSED = /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[^.\n]{0,40}(key|token|credential)|(key|token)[^.\n]{0,40}(invalid|not valid|expired|revoked)|SUBSCRIPTION_TOKEN_INVALID|authentication failed/i;
/** A failure that says nothing about the setup: try again later, it is fine. */
const TRANSIENT = /\b429\b|rate.?limit|too many requests|quota|timed? ?out|temporar/i;

/**
 * The catalog's check call, over an in-memory session like the AI app's.
 * Null when it worked (or failed only for a reason that is no fault of the
 * setup, such as a rate limit); otherwise the problem, in the same codes as
 * any other failure, so the page offers the same fix.
 */
async function runCheckCall(
  gateway: Gateway,
  name: string,
  args: Record<string, unknown>,
  scrub: (text: string) => string
): Promise<UpstreamProblem | null> {
  const { server } = gateway.newSessionServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hmcp-test", version: VERSION }, { capabilities: {} });
  let timer: NodeJS.Timeout | undefined;
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const result = await Promise.race([
      client.callTool({ name, arguments: args }),
      new Promise<"slow">((done) => {
        timer = setTimeout(() => done("slow"), CHECK_TIMEOUT_MS);
      })
    ]);
    if (result === "slow" || !result.isError) return null;
    const text = scrub(
      (Array.isArray(result.content) ? result.content : [])
        .map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
        .join(" ")
        .slice(0, 600)
    );
    if (TRANSIENT.test(text)) return null;
    if (KEY_REFUSED.test(text)) return { code: "auth-rejected", message: `a first test call to ${name} was refused: ${text}` };
    return { code: "unknown", message: `the server started, but a first test call to ${name} failed: ${text}` };
  } catch {
    return null; // A check that can't even be made says nothing about the setup.
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

/**
 * Resources and prompts as the gateway would advertise them, asked over an
 * in-memory session: the gateway keeps its upstream connections private, and
 * a session sees exactly what the AI app will.
 */
async function countRelayed(gateway: Gateway): Promise<{ resources: number; prompts: number }> {
  const { server } = gateway.newSessionServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hmcp-test", version: VERSION }, { capabilities: {} });
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const caps = client.getServerCapabilities() ?? {};
    let resources = 0;
    let prompts = 0;
    if (caps.resources) {
      resources += (await client.listResources().catch(() => ({ resources: [] }))).resources.length;
      resources += (await client.listResourceTemplates().catch(() => ({ resourceTemplates: [] }))).resourceTemplates.length;
    }
    if (caps.prompts) prompts = (await client.listPrompts().catch(() => ({ prompts: [] }))).prompts.length;
    return { resources, prompts };
  } catch {
    return { resources: 0, prompts: 0 };
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
