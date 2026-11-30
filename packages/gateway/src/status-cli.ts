import { existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  ApprovalStore,
  NO_TENANT,
  expandPath,
  policyDigest,
  queryAuditLog,
  TOOL_CHANGED_RULE,
  type AuditRecord
} from "hmcp-core";
import { loadGatewayConfig } from "./config.js";
import { resolveProcessTenant } from "./gateway.js";

/**
 * `hmcp-gateway status`: is it on, and what is it doing?
 *
 * Reads the config, the policy and whatever a running gateway has published
 * to the shared store. It starts nothing and connects to no upstream, so it
 * answers at once, works while the gateway is busy, and creates no files --
 * a status command that left a database behind would itself change the
 * answer to "has this ever run".
 */

export interface StatusCommandOptions {
  readonly config: string;
  readonly json?: boolean | undefined;
  readonly write?: (line: string) => void;
  /** Overridable for tests. */
  readonly now?: number;
}

export interface GatewayStatus {
  readonly name: string;
  readonly config: string;
  readonly enforcement: "enforce" | "observe";
  readonly posture: string;
  readonly onUnclassified: string;
  readonly upstreams: readonly string[];
  readonly running: boolean;
  readonly pid: number | null;
  readonly startedAt: number | null;
  readonly lastSeen: number | null;
  /** Whether the running process has loaded the policy that is on disk now. Null when nothing is running. */
  readonly policyCurrent: boolean | null;
  /** Null when no gateway has published a tool list. */
  readonly tools: {
    readonly served: number;
    readonly unclassified: number;
    readonly withheld: number;
    readonly switchedOff: number;
  } | null;
  readonly waiting: number;
  readonly activeGrants: number;
  readonly lastCall: Pick<AuditRecord, "ts" | "tool" | "decision" | "outcome" | "observe"> | null;
  readonly last24h: { readonly calls: number; readonly allow: number; readonly approve: number; readonly deny: number };
  /**
   * Tools that advertised something different from what was pinned, as
   * recorded. From the log, so this says what has happened rather than what
   * is true this second.
   */
  readonly contractChanges: readonly { readonly tool: string; readonly ts: string; readonly denied: boolean }[];
  readonly auditPath: string;
  readonly storePath: string;
}

const ago = (then: number, now: number): string => {
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

/**
 * A record of a tool call, as opposed to one of the gateway's own: a startup
 * injection finding, a withheld name, a policy reload. Only a call passes
 * through the enforcement pipeline, which is the one place a duration is set.
 */
const isCall = (r: AuditRecord): boolean => r.duration_ms !== null;

export function gatewayStatus(configPath: string, now = Date.now()): GatewayStatus {
  const full = expandPath(configPath);
  const base = dirname(full);
  const { config, policy } = loadGatewayConfig(full);
  const component = `gateway:${config.name}`;
  const storePath = expandPath(policy.approvals.store_path, base);
  const auditPath = expandPath(policy.audit.path, base);

  let running = false;
  let pid: number | null = null;
  let startedAt: number | null = null;
  let lastSeen: number | null = null;
  let policyCurrent: boolean | null = null;
  let tools: GatewayStatus["tools"] = null;
  let waiting = 0;
  let activeGrants = 0;
  /** From the store: tools whose advertised contract still differs from their pin, as `pin list` sees it. */
  let stillChanged: { tool: string; ts: string; denied: boolean }[] | null = null;

  if (existsSync(storePath)) {
    const store = new ApprovalStore(storePath);
    try {
      /*
       * Running is decided by `liveProcesses`, the judgement the console's
       * live view uses, not by the one `runtime_state` row: that row is the
       * last writer's and outlives it for a few seconds, so on its own it
       * reported a gateway that had just exited as running. The row is still
       * where the start time and policy digest live, so it is quoted when its
       * process is one of the running ones; when only a twin process is
       * running, its pid is reported and what it loaded is left unknown.
       */
      const state = store.runtimeState(component);
      const live = store.liveProcesses(component, now);
      running = live.length > 0;
      if (state && live.some((p) => p.pid === state.pid)) {
        pid = state.pid;
        startedAt = state.started_at;
        lastSeen = state.last_seen;
        policyCurrent = state.policy_digest === policyDigest(policy);
      } else if (running) {
        pid = live[0]!.pid;
        lastSeen = live[0]!.lastSeen;
      } else if (state) {
        pid = state.pid;
        lastSeen = state.last_seen;
        startedAt = state.started_at;
      }
      /*
       * A hosted gateway has one queue per tenant and no tenant of its own, so
       * the honest count there is across all of them; a single-tenant one is
       * read in exactly the scope the running gateway uses.
       */
      const perRequest = policy.tenant?.source.kind === "jwt-verified";
      const tenant = perRequest ? NO_TENANT : (resolveProcessTenant(policy) ?? NO_TENANT);
      const scoped = store.scoped({ component, tenant });
      waiting = perRequest
        ? store.listPendingAll(1000).filter((r) => r.component === component).length
        : scoped.listPending(1000).length;
      activeGrants = scoped.listGrants({ activeOnly: true }).length;

      const pins = new Map(store.listPins(component).map((p) => [p.tool, p.digest]));
      stillChanged = store
        .toolChanges(component)
        .filter((c) => pins.get(c.tool) !== c.digest)
        .map((c) => ({ tool: c.tool, ts: new Date(c.detectedAt).toISOString(), denied: c.withheld }));

      const inventory = store.inventory(component);
      if (inventory.length > 0) {
        tools = {
          served: inventory.filter((t) => !t.hidden).length,
          unclassified: inventory.filter((t) => !t.hidden && t.effect === null).length,
          withheld: inventory.filter((t) => t.hidden).length,
          switchedOff: scoped.listDisabledTools().length
        };
      }
    } finally {
      store.close();
    }
  }

  const recent = queryAuditLog(auditPath, {
    component: [component],
    since: new Date(now - 86_400_000).toISOString(),
    limit: 1000
  }).records.filter(isCall);
  const last = queryAuditLog(auditPath, { component: [component], limit: 50 }).records.find(isCall);
  /*
   * Contract changes come from the log rather than from asking the upstreams,
   * because this command connects to nothing: starting every server to print
   * a status line is the wrong trade, and the finding was already recorded
   * when the gateway saw it. `hmcp-gateway pin list` is the live answer.
   */
  const changes = queryAuditLog(auditPath, { component: [component], limit: 2000 }).records.filter(
    (r) => r.rule_id === TOOL_CHANGED_RULE
  );

  return {
    name: config.name,
    config: full,
    enforcement: policy.enforcement,
    posture: policy.defaults.mode,
    onUnclassified: policy.defaults.on_unclassified,
    upstreams: config.upstreams.map((u) => u.name),
    running,
    pid,
    startedAt,
    lastSeen,
    policyCurrent,
    tools,
    waiting,
    activeGrants,
    lastCall: last
      ? {
          ts: last.ts,
          tool: last.tool,
          decision: last.decision,
          outcome: last.outcome,
          ...(last.observe ? { observe: true as const } : {})
        }
      : null,
    /*
     * What `pin list` and `pin accept` act on: a change that has been accepted,
     * or that the gateway itself moved the pin past, is not reported as still
     * changed. The log is the fallback when there is no store to read.
     */
    contractChanges: stillChanged ?? changes.map((r) => ({ tool: r.tool, ts: r.ts, denied: r.decision === "deny" })),
    last24h: {
      calls: recent.length,
      allow: recent.filter((r) => r.decision === "allow").length,
      approve: recent.filter((r) => r.decision === "approve").length,
      deny: recent.filter((r) => r.decision === "deny").length
    },
    auditPath,
    storePath
  };
}

export async function runStatusCommand(options: StatusCommandOptions): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? Date.now();
  const s = gatewayStatus(options.config, now);

  if (options.json) {
    write(JSON.stringify(s, null, 2));
    return;
  }

  const row = (label: string, value: string) => write(`${label.padEnd(12)}${value}`);
  const observing = s.enforcement === "observe";

  row("gateway", `${s.name}  (${s.config})`);
  // The mode comes first and in capitals when it is the one that protects
  // nothing: every line after it describes a policy, and reads as protection.
  row(
    "mode",
    observing
      ? "OBSERVE -- the policy is NOT ENFORCED. Every call runs and is only recorded."
      : "enforce -- the policy is applied to every call"
  );
  row("posture", `${s.posture} (unclassified tools: ${s.onUnclassified})${observing ? "  [not applied]" : ""}`);
  row(
    "process",
    s.running
      ? `running, pid ${s.pid}` + (s.startedAt !== null ? `, started ${ago(s.startedAt, now)}` : "")
      : s.lastSeen !== null
        ? `not running (last seen ${ago(s.lastSeen, now)})`
        : "not running (no gateway has started from this config yet)"
  );
  if (s.policyCurrent === false) {
    row("policy", "the file on disk differs from what the running gateway loaded; it reloads within a second, or needs a restart if the change was to audit, tenant or approvals.store_path");
  }
  row("upstreams", s.upstreams.join(", "));
  row(
    "tools",
    s.tools
      ? `${s.tools.served} served` +
          (s.tools.unclassified ? `, ${s.tools.unclassified} unclassified` : "") +
          (s.tools.withheld ? `, ${s.tools.withheld} withheld` : "") +
          `, ${s.tools.switchedOff} switched off` +
          (s.running ? "" : "  (as last published; nothing is running to confirm it)")
      : "unknown: no gateway has published a tool list yet"
  );
  row(
    "waiting",
    s.waiting === 0
      ? "nothing is waiting for approval"
      : `${s.waiting} call${s.waiting === 1 ? "" : "s"} waiting for approval -- review with: hmcp pending`
  );
  if (s.contractChanges.length > 0) {
    const names = [...new Set(s.contractChanges.map((c) => c.tool))];
    row(
      "changed",
      `${names.length} tool(s) have advertised something different from what was pinned ` +
        `(${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""})` +
        (s.contractChanges.some((c) => c.denied) ? " -- withheld until accepted" : "") +
        `; hmcp-gateway pin list`
    );
  }
  if (s.activeGrants > 0) row("grants", `${s.activeGrants} standing grant${s.activeGrants === 1 ? "" : "s"} active`);
  row(
    "last call",
    s.lastCall
      ? `${s.lastCall.ts}  ${s.lastCall.tool}  ` +
          (s.lastCall.observe ? `ran (would ${s.lastCall.decision})` : `${s.lastCall.decision} / ${s.lastCall.outcome}`)
      : "none recorded"
  );
  const d = s.last24h;
  row(
    "last 24h",
    d.calls === 0
      ? "no calls"
      : observing
        ? `${d.calls} calls, all ran: ${d.allow} would run, ${d.approve} would wait for a human, ${d.deny} would be refused`
        : `${d.calls} calls: ${d.allow} allowed, ${d.approve} held for a human, ${d.deny} refused`
  );
  row("audit log", s.auditPath);
  if (observing) {
    write("");
    write("See what enforcing would change:  hmcp-gateway suggest");
  }
}
