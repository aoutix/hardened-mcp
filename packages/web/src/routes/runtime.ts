import { readFileSync, statSync } from "node:fs";
import { writeAtomically } from "hmcp-core";
import { parseDocument, type Document } from "yaml";
import { z } from "zod";
import {
  AuditLog,
  PIN_ACCEPT_RULE,
  contractDigest,
  describeContractChange,
  expandPath,
  readRegistry,
  type AuditEntry,
  type RegistryEntry,
  type RuntimeStateRow,
  type ToolChangeRow
} from "hmcp-core";
import { UpstreamSchema, type GatewayConfig, type Upstream } from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { HttpError, conflict, notFound, route, unprocessable, type Route } from "../http.js";
import { loadServer, storeFor, type LoadedServer } from "../model/server.js";
import {
  GUARDED_SETTINGS,
  KEPT_SECRET,
  commitGatewayText,
  lineDiff,
  parseGatewayText,
  readGatewayFile,
  readGatewayFileOrBroken,
  isBroken,
  repairGatewayText,
  redactConfig,
  redactText,
  redactUpstream,
  restoreSecretsInText,
  restoreSecretsInUpstream,
  sameExcept,
  assertGuardsUnchanged,
  gatewayLoosens,
  applyPolicyChanges,
  applyStateFor,
  plainRefusal,
  refusalNeedsRestart,
  digestText,
  egressChangesFor,
  liveRows,
  refuseIfOverridesOff,
  removeRulesWrittenFor,
  type ApplyState,
  type CommitResult,
  type GatewayFile
} from "../model/gateway-config.js";
import { processes, type HttpOptions } from "../model/process.js";

/**
 * The gateway as a running thing: what changed under it, how it is
 * configured, and whether it is up.
 *
 * Three areas, one module, because each is about the gateway process rather
 * than its policy -- none of them is tenant-scoped. A change to `upstreams` is
 * applied live by a running gateway that has `upstream_reload` on; every other
 * write here takes effect at the gateway's next start.
 */

/* ------------------------------------------------------------------ helpers */

function entryById(options: ApiOptions, id: string): RegistryEntry {
  const found = readRegistry(options.registryPath).servers.find((s) => s.id === id);
  if (!found) throw notFound(`no registered server with id "${id}"`);
  return found;
}

function serverById(options: ApiOptions, id: string): LoadedServer {
  const entry = entryById(options, id);
  try {
    return loadServer(entry);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unprocessable(`server "${id}" could not be loaded: ${(err as Error).message}`);
  }
}

function auditFor(server: LoadedServer, actor: string): AuditLog {
  return new AuditLog({ config: server.policy.audit, actor, component: "hmcp-web", cwd: server.cwd });
}

/**
 * One record, after the write, reported rather than rolled back on failure --
 * the same choice the policy writers make, for the same reason: the file is
 * already on disk, and undoing it would be a second, unaudited write.
 */
function auditAfter(server: LoadedServer, actor: string, entry: AuditEntry, what: string): string | null {
  try {
    auditFor(server, actor).appendStrict(entry);
    return null;
  } catch (err) {
    return `${what}, but the audit record failed: ${(err as Error).message}`;
  }
}

function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  // An empty request body is an empty object; a JSON null is a value.
  const parsed = schema.safeParse(body === undefined ? {} : body);
  if (!parsed.success) {
    throw unprocessable(
      parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "(body)"}: ${i.message}`).join("; ")
    );
  }
  return parsed.data;
}

/** The announced row, only while the process that wrote it is still running (see `liveRuntimeState`). */
function liveRuntime(server: LoadedServer): RuntimeStateRow | undefined {
  return storeFor(server).liveRuntimeState(server.component);
}

/** Every running process of this server, by the shared judgement (`liveProcesses`). */
function livePids(server: LoadedServer): Set<number> {
  return new Set(storeFor(server).liveProcesses(server.component).map((p) => p.pid));
}

const Acknowledged = z.object({ loosens: z.boolean().optional() }).strict();

/* -------------------------------------------------------------- tool changes */

function changeDto(row: ToolChangeRow) {
  return {
    tool: row.tool,
    pinnedAt: row.pinnedAt,
    pinnedBy: row.pinnedBy,
    wasDigest: row.wasDigest,
    nowDigest: row.digest,
    /*
     * Empty with `previousKnown: false` when the old contract was never kept:
     * the change is real, only its description is lost.
     */
    changes: row.wasContract ? describeContractChange(row.wasContract, row.contract) : [],
    previousKnown: row.wasContract !== null,
    was: row.wasContract,
    now: row.contract,
    withheld: row.withheld,
    detectedAt: row.detectedAt
  };
}

/**
 * Accepts one published change, as the gateway saw it.
 *
 * The digest and contract come from the row the gateway wrote, never from the
 * request: a reviewer who could name a digest could accept a contract nobody
 * showed them. The row is also re-hashed, so a row that does not describe
 * itself honestly is refused rather than pinned.
 */
function acceptChange(server: LoadedServer, row: ToolChangeRow, actor: string): string | null {
  if (contractDigest(row.contract) !== row.digest) {
    throw unprocessable(`the published change for "${row.tool}" does not match its own digest, so it was not accepted`);
  }
  const store = storeFor(server);
  const previous = store.getPin(server.component, row.tool);
  store.acceptPin(server.component, row.tool, row.digest, actor, Date.now(), row.contract);

  /*
   * Unlike the config writes, this one is rolled back when it cannot be
   * audited. Accepting is what lets a withheld tool be served again, and a
   * permission with nobody recorded as granting it is the thing the log exists
   * to prevent -- the grants route makes the same call.
   */
  try {
    auditFor(server, actor).appendStrict({
      tool: row.tool,
      effect: row.contract.effect,
      decision: "allow",
      rule_id: PIN_ACCEPT_RULE,
      reason:
        `${actor} accepted what "${row.tool}" advertises now` +
        (row.wasContract ? ` (changed: ${describeContractChange(row.wasContract, row.contract).join(", ") || "unnamed"})` : "") +
        (row.withheld ? "; it was withheld and is served again after the gateway restarts" : ""),
      outcome: "completed",
      args_redacted: { was: row.wasDigest, now: row.digest, withheld: row.withheld, origin: "console" }
    });
  } catch (err) {
    if (previous) {
      store.acceptPin(server.component, row.tool, previous.digest, previous.pinnedBy, previous.pinnedAt, previous.contract);
    }
    throw new Error(`"${row.tool}" was not accepted because the acceptance could not be audited: ${(err as Error).message}`);
  }
  store.clearToolChange(server.component, row.tool);
  return null;
}

/**
 * The changes a reviewer may act on: published by a process that is running
 * now, whichever of its processes announced last. A dead gateway's list is
 * shown but not acted on -- the next process to start re-checks every pin and
 * may find something else.
 */
function actionableChanges(server: LoadedServer): ToolChangeRow[] {
  const live = livePids(server);
  if (live.size === 0) {
    throw unprocessable(
      "no running gateway is announcing itself for this server, so there is no current list of changed tools " +
        "to accept. Start the gateway, then review what it reports."
    );
  }
  return storeFor(server)
    .toolChanges(server.component)
    .filter((row) => live.has(row.pid));
}

/* ------------------------------------------------------------ gateway config */

/**
 * The settings a form may write, each with its own value schema. `null`
 * removes the key, which puts the schema's default back.
 *
 * Exactly `GatewayConfigSchema`'s top-level keys, less three: `version` is
 * fixed, `upstreams` has its own routes, and `policy` is edited on the policy
 * pages. `policy_writes` and `policy_overrides` are refused by name below.
 */
const SETTINGS: Record<string, z.ZodType> = {
  name: z.string().min(1).max(100).nullable(),
  connect_timeout_ms: z.number().int().positive().nullable(),
  on_injection: z.enum(["strip", "deny", "annotate"]).nullable(),
  injection_overrides: z.record(z.string().min(1), z.enum(["strip", "deny", "annotate", "accept"])).nullable(),
  namespace: z.boolean().nullable(),
  policy_reload: z.boolean().nullable(),
  max_tool_name_length: z.number().int().positive().nullable(),
  notify: z.boolean().nullable()
};

const SettingBody = z
  .object({
    path: z.string().min(1),
    value: z.unknown(),
    expectedDigest: z.string().min(1),
    acknowledged: Acknowledged.optional()
  })
  .strict();

const UpstreamBody = z
  .object({ upstream: z.unknown(), expectedDigest: z.string().min(1), acknowledged: Acknowledged.optional() })
  .strict();

const FileBody = z
  .object({ text: z.string(), expectedDigest: z.string().min(1), acknowledged: Acknowledged.optional() })
  .strict();

function readCurrent(path: string): string {
  return readFileSync(path, "utf8");
}

function gatewayFileFor(options: ApiOptions, id: string): GatewayFile {
  return readGatewayFile(expandPath(entryById(options, id).config_path));
}

function upstreamIndex(doc: Document, name: string): number {
  const seq = doc.get("upstreams", true) as { items?: unknown[] } | undefined;
  const items = seq?.items ?? [];
  return items.findIndex((item) => (item as { get?: (k: string) => unknown }).get?.("name") === name);
}

function parseUpstream(raw: unknown): Upstream {
  const parsed = UpstreamSchema.safeParse(raw);
  if (!parsed.success) {
    throw unprocessable(
      `not a valid connected server: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`
    );
  }
  return parsed.data;
}

/**
 * The upstream as it goes into YAML: the keys the person gave and nothing the
 * schema would only have defaulted, so the file does not fill up with
 * `args: []` and `env: {}`.
 */
function upstreamNode(raw: Record<string, unknown>, parsed: Upstream): Record<string, unknown> {
  const restored = parsed as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) if (restored[key] !== undefined) out[key] = restored[key];
  return out;
}

/**
 * Why the running gateway is not running what gateway.yaml says, if it is not.
 *
 * A gateway that reports live state says so itself: a refusal (a change it
 * cannot apply live) means a restart. One still on its way to applying an
 * upstream change is not a reason to restart. A gateway from before live
 * state is judged by the file's age against its start, as before.
 */
function restartPending(options: ApiOptions, id: string, server: LoadedServer, path: string): string[] {
  const rows = liveRows(storeFor(server), server.component);
  if (rows.length > 0) {
    let digest: string;
    try {
      digest = digestText(readFileSync(path, "utf8"));
    } catch {
      return [];
    }
    return [
      ...new Set(
        rows
          .filter((r) => r.config_digest !== digest && r.refusal)
          .map((r) => plainRefusal(r.refusal!))
      )
    ];
  }
  const managed = processes.view(id);
  const startedAt =
    managed.state === "running" || managed.state === "starting"
      ? managed.startedAt
      : (liveRuntime(server)?.started_at ?? null);
  if (startedAt === null) return [];
  let mtime = 0;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return [];
  }
  /*
   * Best effort for a gateway this console did not start: its announced
   * `started_at` is refreshed when it reloads its policy, so a policy reload
   * after a gateway.yaml edit hides the edit here.
   */
  return mtime > startedAt ? ["gateway.yaml changed after the running gateway started"] : [];
}

/** What a write just did to what is running. See `applyStateFor`. */
export function applyStateAfter(options: ApiOptions, id: string, result: CommitResult): ApplyState {
  const running = processes.isActive(id) || externalRuntime(options, id) !== null;
  let rows: ReturnType<typeof liveRows> = [];
  try {
    const server = loadServer(entryById(options, id));
    rows = liveRows(storeFor(server), server.component);
  } catch {
    /* a gateway that does not load reports nothing live */
  }
  return applyStateFor({
    rows,
    running,
    upstreamsOnly: sameExcept(result.before, result.after, ["upstreams"]),
    upstreamReload: result.after.upstream_reload,
    digest: result.digest
  });
}

/** Why a write needs a restart, in plain words, when a running gateway has said why. */
function restartWhyFor(options: ApiOptions, id: string): string | null {
  try {
    const server = loadServer(entryById(options, id));
    const row = liveRows(storeFor(server), server.component).find((r) => refusalNeedsRestart(r.refusal));
    return row ? plainRefusal(row.refusal!) : null;
  } catch {
    return null;
  }
}

function writeResponse(options: ApiOptions, id: string, result: CommitResult, warning: string | null) {
  const apply = applyStateAfter(options, id, result);
  const upstreamsOnly = sameExcept(result.before, result.after, ["upstreams"]);
  return {
    digest: result.digest,
    previousDigest: result.previousDigest,
    config: redactConfig(result.after),
    loosens: result.loosens,
    /*
     * True when something has to be restarted for this to take effect: a
     * running gateway that cannot apply it live, or a change to anything but
     * `upstreams`, which is only ever read at start.
     */
    restartNeeded: apply === "needs-restart" || (apply === "not-running" && !upstreamsOnly),
    /* Set when a running gateway already refused an earlier change: what to do about it. */
    restartWhy: apply === "needs-restart" ? restartWhyFor(options, id) : null,
    apply,
    running: processes.isActive(id) || externalRuntime(options, id) !== null,
    warning
  };
}

/**
 * The policy change an HTTP server needs to be reachable: its address in
 * `egress.allow`, POST in `egress.methods`, and private addresses for one on
 * this computer. Without it, a server added to a gateway that had only stdio
 * servers fails at connect with "not in egress.allow".
 *
 * `null` when nothing needs changing; `skipped` when the policy cannot be
 * written from here (inline, or `policy_writes: false`), with what to do.
 */
type EgressPlan =
  | null
  | { kind: "write"; path: string; before: string; after: string; loosens: string[] }
  | { kind: "skipped"; warning: string };

function egressPlanFor(server: LoadedServer, upstream: Upstream): EgressPlan {
  const changes = egressChangesFor(upstream);
  if (changes.length === 0) return null;
  const host = upstream.transport === "http" ? new URL(upstream.url).hostname : "";
  if (server.policyFile === null || !server.gateway.config.policy_writes) {
    const allowed = server.policy.egress.allow.includes(host) && server.policy.egress.methods.includes("POST");
    if (allowed) return null;
    return {
      kind: "skipped",
      warning:
        `this gateway's network rules could not be changed from here (${server.policyFile === null ? "its policy is inside gateway.yaml" : "it has policy_writes: false"}), ` +
        `so ${host} has to be added to egress.allow, and POST to egress.methods, by hand before this server can connect`
    };
  }
  const before = readFileSync(server.policyFile, "utf8");
  const batch = applyPolicyChanges(before, changes, server.policyFile);
  if (!batch.changed) return null;
  refuseIfOverridesOff(server.gateway.config, batch.loosens);
  return { kind: "write", path: server.policyFile, before, after: batch.text, loosens: batch.loosens };
}

/**
 * Writes the policy half first, then the gateway.yaml half through
 * `commitGatewayText`, and puts the policy back if the second write is
 * refused -- so a server is never left half-added. Every loosening of both
 * halves is gated together, before anything is written.
 */
function commitWithEgress(
  server: LoadedServer,
  plan: EgressPlan,
  file: GatewayFile,
  text: string,
  expectedDigest: string,
  acknowledged: boolean,
  intended: (before: GatewayConfig, after: GatewayConfig) => string | null
): CommitResult & { policyLoosens: string[] } {
  if (file.digest !== expectedDigest) {
    throw conflict(
      "gateway.yaml changed since it was read. Reload it and make the change again, so nothing written in " +
        "the meantime is overwritten."
    );
  }
  const write = plan?.kind === "write" ? plan : null;
  if (write) {
    const after = parseGatewayText(text);
    assertGuardsUnchanged(file.config, after);
    const loosens = [...gatewayLoosens(file.config, after), ...write.loosens];
    if (loosens.length > 0 && !acknowledged) {
      throw unprocessable(`this change lets more through and needs confirming: ${loosens.join("; ")}`, { needs: "loosens", loosens });
    }
    writeAtomically(write.path, write.after);
  }
  try {
    const result = commitGatewayText({ file, text, expectedDigest, acknowledgedLoosens: acknowledged, intended });
    return { ...result, loosens: [...result.loosens, ...(write?.loosens ?? [])], policyLoosens: write?.loosens ?? [] };
  } catch (err) {
    if (write) writeAtomically(write.path, write.before);
    throw err;
  }
}

/** Takes the ready-made rules written for a removed server out of policy.yaml, and says what happened. */
export function removeServerRules(server: LoadedServer, name: string): { removed: string[]; note: string | null } {
  const path = server.policyFile;
  if (path === null || !server.gateway.config.policy_writes) return { removed: [], note: null };
  try {
    const out = removeRulesWrittenFor(readFileSync(path, "utf8"), name);
    if (out.removed.length === 0) return { removed: [], note: null };
    if (server.gateway.config.policy_overrides === false) {
      return {
        removed: [],
        note:
          `${out.removed.length === 1 ? "1 ready-made rule" : `${out.removed.length} ready-made rules`} written for "${name}" ` +
          `were left in the policy, because this toolbox is set so the console only tightens it. They match nothing now.`
      };
    }
    writeAtomically(path, out.text);
    return {
      removed: out.removed,
      note:
        `Also removed ${out.removed.length === 1 ? "1 ready-made rule" : `${out.removed.length} ready-made rules`} written for "${name}". ` +
        `Rules you wrote yourself were kept, and the allowed addresses were left as they are, because another server may use them.`
    };
  } catch (err) {
    return {
      removed: [],
      note:
        `"${name}" was removed, but the ready-made rules written for it could not be taken out of the policy ` +
        `(${(err as Error).message}). They match nothing now; you can delete them on the Protection settings page.`
    };
  }
}

function joinWarnings(warning: string | null, plan: EgressPlan): string | null {
  const parts = [warning, plan?.kind === "skipped" ? plan.warning : null].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * The processes running this gateway that the console did not start, by pid.
 *
 * Two sources, because one is not enough. `runtime_state` holds one row per
 * gateway, so when a second AI app (or a second session of one) starts the
 * same toolbox and then exits, the row names a dead process while the first
 * one is still serving. The live-state table has a row per process, each with
 * its own heartbeat, so it still sees the first. `liveProcesses` reads both,
 * and any process it finds is enough to say "running", and to refuse to start
 * another copy beside it.
 */
function externalPids(options: ApiOptions, id: string): number[] {
  try {
    const server = loadServer(entryById(options, id));
    return [...livePids(server)].filter((pid) => processes.isForeign(pid)).sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function externalRuntime(options: ApiOptions, id: string): { pid: number; pids: number[] } | null {
  const pids = externalPids(options, id);
  return pids.length > 0 ? { pid: pids[0]!, pids } : null;
}

function settingAudit(rule: string, reason: string, args: Record<string, unknown>): AuditEntry {
  return {
    tool: "(gateway)",
    effect: null,
    decision: "allow",
    rule_id: rule,
    reason,
    outcome: "completed",
    args_redacted: { ...args, origin: "console" }
  };
}

/* ------------------------------------------------------------------ process */

const StartBody = z
  .object({
    http: z
      .object({
        port: z.number().int().min(0).max(65535).optional(),
        /*
         * Loopback only. The console is a local admin surface, and a gateway it
         * starts on a public interface would be a socket anyone on the network
         * could call tools through, started from a form.
         */
        host: z.enum(["127.0.0.1", "::1", "localhost"]).optional(),
        allowHosts: z.array(z.string().regex(/^[A-Za-z0-9.\-:[\]]{1,253}$/, "not a host name")).max(20).optional(),
        allowOrigins: z
          .array(z.string().regex(/^https?:\/\/[A-Za-z0-9.\-:[\]]+$/, "an origin is a scheme, a host and a port, with no path"))
          .max(20)
          .optional(),
        requireToken: z.boolean().optional()
      })
      .strict()
      .default({}),
    acknowledged: Acknowledged.optional()
  })
  .strict();

const LOOPBACK_NAMES = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/**
 * What a start's HTTP options open beyond the loopback default, in plain words.
 *
 * An allowed origin lets a web page in a browser call the gateway, and an
 * allowed host lets it answer to a name other than this machine's own; both
 * reach further than a gateway only local apps can call, so each needs the
 * same confirmation as any other loosening.
 */
function startLoosens(http: HttpOptions): string[] {
  const out: string[] = [];
  if (http.allowOrigins.length > 0) {
    out.push(`web pages from ${http.allowOrigins.join(", ")} may call the gateway from a browser`);
  }
  const loopback = (h: string) => LOOPBACK_NAMES.has(h) || LOOPBACK_NAMES.has(h.replace(/:\d+$/, ""));
  const hosts = http.allowHosts.filter((h) => !loopback(h.toLowerCase()));
  if (hosts.length > 0) out.push(`the gateway answers requests addressed to ${hosts.join(", ")}`);
  return out;
}

/** The refusal to start a gateway beside one something else is already running. */
function refuseIfExternal(options: ApiOptions, id: string): void {
  const external = externalRuntime(options, id);
  if (external) {
    throw conflict(
      `Your toolbox is already running, started by an AI app (${external.pids.length === 1 ? "process" : "processes"} ` +
        `${external.pids.join(", ")}). Starting another copy here would get in its way. To restart it, quit that app ` +
        `completely and open it again.`
    );
  }
}

function processDto(options: ApiOptions, id: string) {
  const view = processes.view(id);
  const external = externalRuntime(options, id);
  return {
    ...view,
    /*
     * A gateway announcing itself that this console did not start: almost
     * always one an AI app launched over stdio. It cannot be stopped or
     * restarted from here, so the page says which app to restart instead.
     */
    externallyRunning: external !== null,
    externalPid: external?.pid ?? null,
    /* Every process running it: two apps (or two sessions of one) each run their own copy. */
    externalPids: external?.pids ?? [],
    externalHint: external
      ? external.pids.length === 1
        ? `Your toolbox is running, started by an AI app (process ${external.pid}). To restart it, quit that app ` +
          `completely and open it again.`
        : `Your toolbox is running in ${external.pids.length} AI apps or sessions (processes ${external.pids.join(", ")}). ` +
          `To restart it, quit each of them completely and open them again.`
      : null
  };
}

/* ------------------------------------------------------------------- routes */

export function runtimeRoutes(options: ApiOptions): Route[] {
  return [
    /* changed tools */

    route("GET", "/api/v1/servers/:id/tool-changes", (ctx) => {
      const server = serverById(options, ctx.params["id"]!);
      const live = livePids(server);
      const store = storeFor(server);
      const rows = store.toolChanges(server.component);
      return {
        live: live.size > 0,
        onToolChange: server.policy.on_tool_change,
        /*
         * Rows from a process that is no longer announcing itself are still
         * shown, marked by `live: false`, because under `deny` they describe
         * pins that are still waiting. They cannot be accepted until a gateway
         * re-checks them.
         */
        changed: rows.filter((r) => live.size === 0 || live.has(r.pid)).map(changeDto),
        pins: store.listPins(server.component)
      };
    }),

    route("POST", "/api/v1/servers/:id/tool-changes/:tool/accept", (ctx) => {
      // Strict and empty: nothing about what is accepted is the client's to say.
      parseBody(z.object({}).strict(), ctx.body);
      const server = serverById(options, ctx.params["id"]!);
      const name = ctx.params["tool"]!;
      const row = actionableChanges(server).find((r) => r.tool === name);
      if (!row) throw unprocessable(`the running gateway has not reported a change to "${name}", so there is nothing to accept`);
      acceptChange(server, row, ctx.actor);
      return { accepted: [name], restartNeeded: row.withheld };
    }),

    route("POST", "/api/v1/servers/:id/tool-changes/accept-all", (ctx) => {
      parseBody(z.object({}).strict(), ctx.body);
      const server = serverById(options, ctx.params["id"]!);
      const rows = actionableChanges(server);
      if (rows.length === 0) throw unprocessable("the running gateway has not reported any changed tools");
      for (const row of rows) acceptChange(server, row, ctx.actor);
      return { accepted: rows.map((r) => r.tool), restartNeeded: rows.some((r) => r.withheld) };
    }),

    /* gateway.yaml */

    route("GET", "/api/v1/servers/:id/gateway", (ctx) => {
      const id = ctx.params["id"]!;
      const loose = readGatewayFileOrBroken(expandPath(entryById(options, id).config_path));
      if (isBroken(loose)) {
        /*
         * A file the gateway cannot load is still shown, so it can be repaired
         * from here: `broken` says what is wrong, and the raw editor's save
         * takes the repair path (`repairGatewayText`).
         */
        return {
          path: loose.path,
          text: loose.text,
          config: null,
          digest: loose.digest,
          broken: loose.error,
          policyInline: false,
          restartNeededFor: [],
          settings: Object.keys(SETTINGS),
          guarded: {},
          keptSecret: KEPT_SECRET
        };
      }
      const server = serverById(options, id);
      const file = gatewayFileFor(options, id);
      return {
        broken: null,
        path: file.path,
        text: redactText(file.text),
        config: redactConfig(file.config),
        digest: file.digest,
        policyInline: typeof file.config.policy !== "string",
        restartNeededFor: restartPending(options, id, server, file.path),
        settings: Object.keys(SETTINGS),
        /* Shown read-only, with why. */
        guarded: Object.fromEntries(GUARDED_SETTINGS.map((k) => [k, file.config[k]])),
        keptSecret: KEPT_SECRET
      };
    }),

    route("PUT", "/api/v1/servers/:id/gateway/setting", (ctx) => {
      const id = ctx.params["id"]!;
      const body = parseBody(SettingBody, ctx.body);
      if ((GUARDED_SETTINGS as readonly string[]).includes(body.path)) {
        throw new HttpError(
          403,
          "forbidden",
          `${body.path} cannot be changed from the console. It decides whether the console may change policy ` +
            `at all, so a console that could change it would be giving itself permission. Edit gateway.yaml directly.`
        );
      }
      const schema = SETTINGS[body.path];
      if (!schema) {
        throw unprocessable(
          `"${body.path}" is not a setting this page writes. It writes ${Object.keys(SETTINGS).join(", ")}; ` +
            `connected servers have their own form and the policy is edited on the Protection settings page.`
        );
      }
      if (body.value === undefined) throw unprocessable("value is required (null removes the setting)");
      const value = parseBody(schema, body.value) as unknown;

      const server = serverById(options, id);
      const file = gatewayFileFor(options, id);
      const doc = parseDocument(file.text);
      if (value === null) doc.delete(body.path);
      else doc.set(body.path, doc.createNode(value));

      const result = commitGatewayText({
        file,
        text: doc.toString(),
        expectedDigest: body.expectedDigest,
        acknowledgedLoosens: body.acknowledged?.loosens === true,
        intended: (before, after) =>
          sameExcept(before, after, [body.path]) ? null : `the edit to ${body.path} would have changed something else too`
      });
      const before = (result.before as Record<string, unknown>)[body.path];
      const after = (result.after as Record<string, unknown>)[body.path];
      const warning = auditAfter(
        server,
        ctx.actor,
        settingAudit(
          "gateway.setting",
          `${body.path} set to ${JSON.stringify(after)} in ${file.path} via the console by ${ctx.actor}` +
            (result.loosens.length > 0 ? `, confirmed as loosening: ${result.loosens.join("; ")}` : ""),
          {
            path: body.path,
            before: before ?? null,
            after: after ?? null,
            loosens: result.loosens,
            digest_before: result.previousDigest,
            digest_after: result.digest
          }
        ),
        `${body.path} was written`
      );
      return writeResponse(options, id, result, warning);
    }),

    route("POST", "/api/v1/servers/:id/gateway/upstreams", (ctx) => {
      const id = ctx.params["id"]!;
      const body = parseBody(UpstreamBody, ctx.body);
      const server = serverById(options, id);
      const file = gatewayFileFor(options, id);
      const raw = (body.upstream ?? {}) as Record<string, unknown>;
      const upstream = restoreSecretsInUpstream(parseUpstream(raw), undefined);
      if (file.config.upstreams.some((u) => u.name === upstream.name)) {
        throw conflict(`a connected server called "${upstream.name}" already exists`);
      }

      const doc = parseDocument(file.text);
      doc.addIn(["upstreams"], doc.createNode(upstreamNode(raw, upstream)));
      const plan = egressPlanFor(server, upstream);
      const result = commitWithEgress(
        server,
        plan,
        file,
        doc.toString(),
        body.expectedDigest,
        body.acknowledged?.loosens === true,
        (before, after) =>
          sameExcept(before, after, ["upstreams"]) &&
          after.upstreams.length === before.upstreams.length + 1 &&
          before.upstreams.every((u, i) => JSON.stringify(u) === JSON.stringify(after.upstreams[i]))
            ? null
            : "adding a server would have changed something else too"
      );
      const warning = auditAfter(
        server,
        ctx.actor,
        settingAudit(
          "gateway.upstream.add",
          `connected server "${upstream.name}" added to ${file.path} by ${ctx.actor}` +
            (result.policyLoosens.length > 0 ? `; network rules changed: ${result.policyLoosens.join("; ")}` : ""),
          {
            upstream: redactUpstream(upstream),
            loosens: result.loosens,
            policy_changed: plan?.kind === "write",
            digest_before: result.previousDigest,
            digest_after: result.digest
          }
        ),
        `"${upstream.name}" was added`
      );
      return writeResponse(options, id, result, joinWarnings(warning, plan));
    }),

    route("PUT", "/api/v1/servers/:id/gateway/upstreams/:name", (ctx) => {
      const id = ctx.params["id"]!;
      const name = ctx.params["name"]!;
      const body = parseBody(UpstreamBody, ctx.body);
      const server = serverById(options, id);
      const file = gatewayFileFor(options, id);
      const current = file.config.upstreams.find((u) => u.name === name);
      if (!current) throw notFound(`no connected server called "${name}"`);

      const raw = { name, ...((body.upstream ?? {}) as Record<string, unknown>) };
      if (raw.name !== name) {
        /*
         * A rename is refused rather than performed. Under `namespace` every
         * tool name carries the server's name, so a rename silently strands
         * each switch, rule and pin stored under the old ones.
         */
        throw unprocessable(`a connected server cannot be renamed here; remove "${name}" and add the new one`);
      }
      const upstream = restoreSecretsInUpstream(parseUpstream(raw), current);

      const doc = parseDocument(file.text);
      const index = upstreamIndex(doc, name);
      if (index < 0) throw notFound(`no connected server called "${name}"`);
      const old = doc.getIn(["upstreams", index], true) as { commentBefore?: string | null; comment?: string | null };
      const node = doc.createNode(upstreamNode(raw, upstream)) as { commentBefore?: string | null; comment?: string | null };
      // The item is replaced whole; the comment above it is kept.
      node.commentBefore = old?.commentBefore ?? null;
      node.comment = old?.comment ?? null;
      doc.setIn(["upstreams", index], node);

      const plan = egressPlanFor(server, upstream);
      const result = commitWithEgress(
        server,
        plan,
        file,
        doc.toString(),
        body.expectedDigest,
        body.acknowledged?.loosens === true,
        (before, after) =>
          sameExcept(before, after, ["upstreams"]) &&
          after.upstreams.length === before.upstreams.length &&
          before.upstreams.every(
            (u, i) => u.name === after.upstreams[i]!.name && (u.name === name || JSON.stringify(u) === JSON.stringify(after.upstreams[i]))
          )
            ? null
            : `updating "${name}" would have changed something else too`
      );
      const warning = auditAfter(
        server,
        ctx.actor,
        settingAudit(
          "gateway.upstream.update",
          `connected server "${name}" updated in ${file.path} by ${ctx.actor}` +
            (result.policyLoosens.length > 0 ? `; network rules changed: ${result.policyLoosens.join("; ")}` : ""),
          {
            before: redactUpstream(current),
            after: redactUpstream(upstream),
            loosens: result.loosens,
            policy_changed: plan?.kind === "write",
            digest_before: result.previousDigest,
            digest_after: result.digest
          }
        ),
        `"${name}" was updated`
      );
      return writeResponse(options, id, result, joinWarnings(warning, plan));
    }),

    route("DELETE", "/api/v1/servers/:id/gateway/upstreams/:name", (ctx) => {
      const id = ctx.params["id"]!;
      const name = ctx.params["name"]!;
      const expectedDigest = ctx.query.get("expectedDigest") ?? "";
      if (!expectedDigest) throw unprocessable("expectedDigest is required");
      const server = serverById(options, id);
      const file = gatewayFileFor(options, id);
      const current = file.config.upstreams.find((u) => u.name === name);
      if (!current) throw notFound(`no connected server called "${name}"`);
      if (file.config.upstreams.length === 1) {
        throw unprocessable(
          `"${name}" is this gateway's only connected server, and a gateway needs at least one. Add another first, ` +
            `or remove the gateway from the console.`
        );
      }

      const doc = parseDocument(file.text);
      const index = upstreamIndex(doc, name);
      if (index < 0) throw notFound(`no connected server called "${name}"`);
      doc.deleteIn(["upstreams", index]);
      const result = commitGatewayText({
        file,
        text: doc.toString(),
        expectedDigest,
        acknowledgedLoosens: false,
        intended: (before, after) =>
          sameExcept(before, after, ["upstreams"]) &&
          JSON.stringify(before.upstreams.filter((u) => u.name !== name)) === JSON.stringify(after.upstreams)
            ? null
            : `removing "${name}" would have changed something else too`
      });
      /*
       * Then the rules written for it, after the server is gone -- never
       * before, so a refused gateway.yaml cannot leave a server running
       * without its rules. A failure here leaves rules that match nothing,
       * which is said, not undone.
       */
      const cleanup = removeServerRules(server, name);
      const warning = auditAfter(
        server,
        ctx.actor,
        settingAudit("gateway.upstream.remove", `connected server "${name}" removed from ${file.path} by ${ctx.actor}`, {
          /* What was removed, so the log can restore it -- less its credentials. */
          previous: redactUpstream(current),
          rules_removed: cleanup.removed,
          digest_before: result.previousDigest,
          digest_after: result.digest
        }),
        `"${name}" was removed`
      );
      const note = [cleanup.note, warning].filter((p): p is string => p !== null).join(" ");
      return { ...writeResponse(options, id, result, note === "" ? null : note), removedRules: cleanup.removed };
    }),

    /**
     * What a raw edit would do, before it is saved: whether it is valid, what
     * it changes line by line, and what it loosens. Writes nothing.
     */
    route("POST", "/api/v1/servers/:id/gateway/file/preview", (ctx) => {
      const id = ctx.params["id"]!;
      const body = parseBody(z.object({ text: z.string() }).strict(), ctx.body);
      const loose = readGatewayFileOrBroken(expandPath(entryById(options, id).config_path));
      if (isBroken(loose)) {
        const diff = lineDiff(loose.text ?? "", body.text);
        try {
          parseGatewayText(loose.text === null ? body.text : restoreSecretsInText(body.text, readCurrent(loose.path)));
          return { valid: true, error: null, diff, loosens: ["repairing a gateway.yaml that could not be loaded"], digest: loose.digest };
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          return { valid: false, error: err.message, diff, loosens: [], digest: loose.digest };
        }
      }
      const file = gatewayFileFor(options, id);
      const diff = lineDiff(redactText(file.text), body.text);
      try {
        const after = parseGatewayText(restoreSecretsInText(body.text, file.text));
        assertGuardsUnchanged(file.config, after);
        return { valid: true, error: null, diff, loosens: gatewayLoosens(file.config, after), digest: file.digest };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        return { valid: false, error: err.message, diff, loosens: [], digest: file.digest };
      }
    }),

    route("PUT", "/api/v1/servers/:id/gateway/file", (ctx) => {
      const id = ctx.params["id"]!;
      const body = parseBody(FileBody, ctx.body);
      const loose = readGatewayFileOrBroken(expandPath(entryById(options, id).config_path));
      if (isBroken(loose)) {
        const repaired = repairGatewayText({
          file: loose,
          text: restoreSecretsInText(body.text, readCurrent(loose.path)),
          expectedDigest: body.expectedDigest,
          acknowledgedLoosens: body.acknowledged?.loosens === true
        });
        // The file loads now, so the record goes to the log it names.
        const warning = auditAfter(
          serverById(options, id),
          ctx.actor,
          settingAudit(
            "gateway.file-edit",
            `${loose.path} repaired via the console by ${ctx.actor} (it could not be loaded: ${loose.error})`,
            { repaired: true, digest_before: repaired.previousDigest, digest_after: repaired.digest }
          ),
          "gateway.yaml was repaired"
        );
        return writeResponse(
          options,
          id,
          { before: repaired.after, after: repaired.after, previousDigest: repaired.previousDigest, digest: repaired.digest, loosens: ["repairing a gateway.yaml that could not be loaded"] },
          warning
        );
      }
      const server = serverById(options, id);
      const file = gatewayFileFor(options, id);
      const text = restoreSecretsInText(body.text, file.text);
      const result = commitGatewayText({
        file,
        text,
        expectedDigest: body.expectedDigest,
        acknowledgedLoosens: body.acknowledged?.loosens === true
      });
      const changedKeys = Object.keys({ ...result.before, ...result.after }).filter(
        (k) =>
          JSON.stringify((result.before as Record<string, unknown>)[k]) !==
          JSON.stringify((result.after as Record<string, unknown>)[k])
      );
      const warning = auditAfter(
        server,
        ctx.actor,
        settingAudit(
          "gateway.file-edit",
          `${file.path} edited directly via the console by ${ctx.actor}` +
            (changedKeys.length > 0 ? ` (changed: ${changedKeys.join(", ")})` : " (no setting changed)") +
            (result.loosens.length > 0 ? `, confirmed as loosening: ${result.loosens.join("; ")}` : ""),
          {
            changed: changedKeys,
            loosens: result.loosens,
            digest_before: result.previousDigest,
            digest_after: result.digest
          }
        ),
        "gateway.yaml was written"
      );
      return writeResponse(options, id, result, warning);
    }),

    /* managed process */

    route("GET", "/api/v1/servers/:id/process", (ctx) => {
      entryById(options, ctx.params["id"]!);
      return processDto(options, ctx.params["id"]!);
    }),

    route("POST", "/api/v1/servers/:id/process/start", async (ctx) => {
      const id = ctx.params["id"]!;
      const body = parseBody(StartBody, ctx.body);
      const server = serverById(options, id);
      if (processes.isActive(id)) throw conflict("this console is already running this gateway");
      refuseIfExternal(options, id);
      const http: HttpOptions = {
        port: body.http.port ?? 7878,
        host: body.http.host ?? "127.0.0.1",
        allowHosts: body.http.allowHosts ?? [],
        allowOrigins: body.http.allowOrigins ?? [],
        requireToken: body.http.requireToken ?? false
      };
      if (http.allowOrigins.length > 0 && !http.requireToken) {
        throw unprocessable(
          "a gateway that web pages may call must ask for a bearer token too, or any page on an allowed site " +
            "could call its tools. Turn on the token, or remove the allowed origins."
        );
      }
      const loosens = startLoosens(http);
      if (loosens.length > 0 && body.acknowledged?.loosens !== true) {
        throw unprocessable(`this start lets more reach the gateway and needs confirming: ${loosens.join("; ")}`, {
          needs: "loosens",
          loosens
        });
      }
      return startAndAudit(options, id, server, http, ctx.actor, false);
    }),

    route("POST", "/api/v1/servers/:id/process/stop", async (ctx) => {
      parseBody(z.object({}).strict(), ctx.body);
      const id = ctx.params["id"]!;
      const server = serverById(options, id);
      if (!processes.isActive(id)) return { ...processDto(options, id), changed: false };
      const before = processes.view(id);
      await processes.stop(id);
      const warning = auditAfter(
        server,
        ctx.actor,
        settingAudit("gateway.process.stop", `gateway process ${before.pid} stopped from the console by ${ctx.actor}`, {
          pid: before.pid,
          started_at: before.startedAt
        }),
        "the gateway was stopped"
      );
      return { ...processDto(options, id), changed: true, warning };
    }),

    route("POST", "/api/v1/servers/:id/process/restart", async (ctx) => {
      parseBody(z.object({}).strict(), ctx.body);
      const id = ctx.params["id"]!;
      const server = serverById(options, id);
      const before = processes.view(id);
      if (!before.managed || before.http === null) {
        throw unprocessable("this console has not started this gateway, so there is nothing to restart. Start it instead.");
      }
      const previous = processes.optionsFor(id)!;
      // A live gateway on this config that is not ours -- usually an AI app's -- would get a second copy beside it.
      refuseIfExternal(options, id);
      if (processes.isActive(id)) {
        await processes.stop(id);
        auditAfter(
          server,
          ctx.actor,
          settingAudit("gateway.process.stop", `gateway process ${before.pid} stopped for a restart by ${ctx.actor}`, {
            pid: before.pid,
            restart: true
          }),
          "the gateway was stopped"
        );
      }
      return startAndAudit(options, id, server, previous, ctx.actor, true);
    })
  ];
}

async function startAndAudit(
  options: ApiOptions,
  id: string,
  server: LoadedServer,
  http: HttpOptions,
  actor: string,
  restart: boolean
) {
  const { view, token } = await processes.start(id, server.policyPath, http, restart);
  const ok = view.state === "running" || view.state === "starting";
  const warning = auditAfter(
    server,
    actor,
    {
      ...settingAudit(
        "gateway.process.start",
        ok
          ? `gateway ${restart ? "restarted" : "started"} from the console by ${actor} as process ${view.pid}, on ` +
              `${view.http?.url ?? `${http.host}:${http.port}`}` +
              (http.requireToken ? ", requiring a bearer token" : ", with no bearer token (loopback only)")
          : `the console tried to start the gateway for ${actor} and it exited (code ${view.exitCode})`,
        {
          pid: view.pid,
          host: http.host,
          port: view.http?.port ?? http.port,
          allow_hosts: http.allowHosts,
          allow_origins: http.allowOrigins,
          token_required: http.requireToken,
          restart
        }
      ),
      outcome: ok ? "completed" : "error"
    },
    "the gateway was started"
  );
  if (!ok) {
    throw unprocessable(
      `the gateway exited while starting${view.exitCode !== null ? ` (exit code ${view.exitCode})` : ""}. ` +
        `Its last lines: ${view.log.slice(-5).join(" | ") || "(none)"}`,
      { process: processDto(options, id) }
    );
  }
  /*
   * The token is in this response and nowhere else: not in the log, not in
   * the audit record, not in `GET /process`. The page shows it once for the
   * user to paste into their AI app.
   */
  return { ...processDto(options, id), token, warning };
}
