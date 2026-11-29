import { queryAuditLog, type AuditRecord, type DecisionKind } from "hmcp-core";
import { GUARD_LOOKALIKE_RULE, GUARD_OUTCOME_RULE } from "hmcp-gateway";

import type { LoadedServer } from "./server.js";
import { scopedFor, storeFor } from "./server.js";

/**
 * Aggregates for the console's overview, read out of the audit log.
 *
 * Every number here is a count over a *bounded* read of an append-only file,
 * and that bound is the whole problem. `queryAuditLog` caps one call at 1000
 * records, so an aggregate has to page backwards itself, and a log longer than
 * the budget means the answer describes a suffix of history rather than all of
 * it. A chart that cannot say which of the two it is drawn from is worse than
 * no chart: it reads as a total and is a sample.
 *
 * So the bound is part of the payload. `complete` says whether the window was
 * read to its end, `scanned` and `records` say what it cost and covered, and
 * `oldest`/`newest` say which stretch of time the counts actually describe. The
 * UI is expected to render that, not to drop it.
 */

/** How many records one metrics request will read before it stops. */
const RECORD_BUDGET = 5000;

/** One `queryAuditLog` call's own hard cap, mirrored here so paging matches it. */
const PAGE = 1000;

export type Window = "1h" | "24h" | "7d" | "30d" | "all";

const WINDOW_MS: Record<Exclude<Window, "all">, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 604_800_000,
  "30d": 2_592_000_000
};

export function isWindow(value: string): value is Window {
  return value === "all" || value in WINDOW_MS;
}

export interface Bucket {
  /** Start of the bucket, epoch ms. */
  readonly at: number;
  readonly allow: number;
  readonly approve: number;
  readonly deny: number;
}

export interface ToolCount {
  readonly tool: string;
  readonly count: number;
}

export interface Coverage {
  /** Records actually read and counted. */
  readonly records: number;
  /** Lines the backward scan touched, which is what the read cost. */
  readonly scanned: number;
  /** Lines that could not be parsed. Counted, never thrown on. */
  readonly malformed: number;
  /**
   * True when the read reached the start of the window — so the counts are the
   * window, and not merely its most recent `RECORD_BUDGET` records.
   */
  readonly complete: boolean;
  readonly budget: number;
  /** Epoch ms of the oldest and newest record counted, or null at an empty log. */
  readonly oldest: number | null;
  readonly newest: number | null;
}

/** The rule id the gateway records a call to a tool it doesn't have under. */
const UNKNOWN_TOOL_RULE = "gateway.unknown-tool";

export interface Metrics {
  readonly window: Window;
  readonly bucketMs: number;
  readonly buckets: readonly Bucket[];
  readonly decisions: Readonly<Record<DecisionKind, number>>;
  /** Calls asking for a tool the toolbox doesn't have. Not in `decisions`: no rule refused them. */
  readonly unknownTool: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly effects: Readonly<Record<string, number>>;
  /** Most-refused tools first. Refusals only — the question a reviewer asks. */
  readonly refusedTools: readonly ToolCount[];
  readonly busiestTools: readonly ToolCount[];
  /** Milliseconds; null where too few records carried a duration to say. */
  readonly duration: { readonly p50: number; readonly p95: number; readonly samples: number } | null;
  /** Ages in ms of what is waiting for a human right now, oldest first. */
  readonly queue: readonly { readonly id: string; readonly tool: string; readonly ageMs: number; readonly expiresAt: number }[];
  readonly coverage: Coverage;
  readonly auditPath: string;
  /** False when `audit.enabled` is off, in which case every count above is a zero that means nothing. */
  readonly auditing: boolean;
}

/** One bucket per ~40 across the window, rounded to something a person reads. */
function bucketFor(window: Window, spanMs: number): number {
  if (window === "1h") return 60_000 * 2;
  if (window === "24h") return 3_600_000;
  if (window === "7d") return 3_600_000 * 6;
  if (window === "30d") return 86_400_000;
  const target = Math.max(spanMs / 40, 60_000);
  const steps = [60_000, 300_000, 3_600_000, 21_600_000, 86_400_000, 604_800_000];
  return steps.find((s) => s >= target) ?? 604_800_000;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function topN(counts: Map<string, number>, n: number): ToolCount[] {
  return [...counts.entries()]
    .sort((a, b) => (b[1] === a[1] ? a[0].localeCompare(b[0]) : b[1] - a[1]))
    .slice(0, n)
    .map(([tool, count]) => ({ tool, count }));
}

/**
 * Reads backwards from the end of the log until the window is covered or the
 * budget is spent, whichever comes first.
 *
 * Paging rather than one big call because `queryAuditLog` caps a single read at
 * 1000 records; asking for more silently gets 1000 and would make `complete`
 * a lie.
 */
function collect(
  path: string,
  tenant: string | null,
  since: string | undefined,
  exclude: readonly string[]
): { records: AuditRecord[]; scanned: number; malformed: number; complete: boolean } {
  const records: AuditRecord[] = [];
  let scanned = 0;
  let malformed = 0;
  let cursor: number | undefined;
  let complete = false;

  while (records.length < RECORD_BUDGET) {
    const page = queryAuditLog(path, {
      limit: Math.min(PAGE, RECORD_BUDGET - records.length),
      ...(cursor !== undefined ? { beforeSeq: cursor } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(exclude.length > 0 ? { excludeComponent: exclude } : {}),
      // A null tenant means "every tenant" — the cross-tenant overview a
      // single-tenant deployment wants. A named one, including the empty
      // string, is one customer's rows and nobody else's.
      ...(tenant !== null ? { tenant: [tenant] } : {})
    });
    records.push(...page.records);
    scanned += page.scanned;
    malformed += page.malformed;
    if (page.nextCursor === null) {
      complete = true;
      break;
    }
    cursor = page.nextCursor;
  }

  return { records, scanned, malformed, complete };
}

export function buildMetrics(
  server: LoadedServer,
  tenant: string | null,
  window: Window,
  /** Other toolboxes writing to the same log: their calls are not this one's (UT5 round 4). */
  otherComponents: readonly string[] = []
): Metrics {
  const now = Date.now();
  const since = window === "all" ? undefined : new Date(now - WINDOW_MS[window]).toISOString();
  const auditing = server.policy.audit.enabled;

  const read = collect(server.auditPath, tenant, since, otherComponents);

  const decisions: Record<DecisionKind, number> = { allow: 0, approve: 0, deny: 0 };
  const outcomes: Record<string, number> = {};
  const effects: Record<string, number> = {};
  const refused = new Map<string, number>();
  const busiest = new Map<string, number>();
  const durations: number[] = [];
  let unknownTool = 0;
  const bucketed = new Map<number, { allow: number; approve: number; deny: number }>();

  let oldest: number | null = null;
  let newest: number | null = null;

  const spanMs = window === "all" ? now - (Date.parse(read.records.at(-1)?.ts ?? "") || now) : WINDOW_MS[window];
  const bucketMs = bucketFor(window, spanMs);

  for (const record of read.records) {
    // Only what an AI app asked for. The console writes its own actions to the
    // same log -- turning protection on, adding a server -- under component
    // "hmcp-web" or a "(policy)"/"(gateway)" tool, and counting those made
    // Home say "Allowed 7, Blocked 1" before any AI had run.
    if (record.component === "hmcp-web" || /^\(.*\)$/.test(record.tool ?? "")) continue;
    const at = Date.parse(record.ts);
    if (!Number.isFinite(at)) continue;
    if (oldest === null || at < oldest) oldest = at;
    if (newest === null || at > newest) newest = at;

    /*
     * A call to a tool the toolbox doesn't have was refused because there is
     * nothing to run, not by a rule: counted on its own, so "Blocked" (and,
     * in watch-only mode, "would have been blocked") means what protection
     * did (UT5 round 4).
     */
    if (record.rule_id === UNKNOWN_TOOL_RULE) {
      unknownTool++;
      continue;
    }

    /*
     * A call the Claude Code guard checked is written twice: the decision
     * before it ran (outcome "relayed") and what became of it after ("guard.
     * outcome"). Counted once: the decision, effect, tool and time from the
     * first, and how it ended from the second. A name the guard declined to
     * treat as the toolbox's own is a note beside the call, not a call.
     */
    if (record.rule_id === GUARD_LOOKALIKE_RULE) continue;
    if (record.rule_id === GUARD_OUTCOME_RULE) {
      outcomes[record.outcome] = (outcomes[record.outcome] ?? 0) + 1;
      continue;
    }
    const decision = record.decision;
    if (decision === "allow" || decision === "approve" || decision === "deny") decisions[decision]++;

    if (record.outcome !== "relayed") outcomes[record.outcome] = (outcomes[record.outcome] ?? 0) + 1;
    // An unclassified call is its own fact, not a missing one — the whole
    // reason `on_unclassified: deny` exists — so it is counted under its own
    // key rather than dropped.
    effects[record.effect ?? "unclassified"] = (effects[record.effect ?? "unclassified"] ?? 0) + 1;

    if (record.tool) {
      busiest.set(record.tool, (busiest.get(record.tool) ?? 0) + 1);
      if (decision === "deny") refused.set(record.tool, (refused.get(record.tool) ?? 0) + 1);
    }

    if (typeof record.duration_ms === "number" && Number.isFinite(record.duration_ms)) {
      durations.push(record.duration_ms);
    }

    const slot = Math.floor(at / bucketMs) * bucketMs;
    const cell = bucketed.get(slot) ?? { allow: 0, approve: 0, deny: 0 };
    if (decision === "allow" || decision === "approve" || decision === "deny") cell[decision]++;
    bucketed.set(slot, cell);
  }

  durations.sort((a, b) => a - b);

  // `null` tenant means every tenant, so the queue has to come from the
  // unscoped list — a scoped read with the empty tenant would silently show
  // one tenant's queue under a heading that claims to cover all of them.
  const pending =
    tenant === null ? storeFor(server).listPendingAll(50) : scopedFor(server, tenant).listPending(50);
  const queue = pending
    .map((row) => ({ id: row.id, tool: row.tool, ageMs: now - row.created_at, expiresAt: row.expires_at }))
    .sort((a, b) => b.ageMs - a.ageMs);

  return {
    window,
    bucketMs,
    buckets: [...bucketed.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([at, cell]) => ({ at, ...cell })),
    decisions,
    unknownTool,
    outcomes,
    effects,
    refusedTools: topN(refused, 8),
    busiestTools: topN(busiest, 8),
    // Fewer than five samples is not a percentile, it is two numbers with a
    // label on them. Null so the UI shows nothing rather than something false.
    duration:
      durations.length >= 5
        ? { p50: percentile(durations, 50), p95: percentile(durations, 95), samples: durations.length }
        : null,
    queue,
    coverage: {
      records: read.records.length,
      scanned: read.scanned,
      malformed: read.malformed,
      complete: read.complete,
      budget: RECORD_BUDGET,
      oldest,
      newest
    },
    auditPath: server.auditPath,
    auditing
  };
}
