import type { AuditRecord } from "../../api";
import type { IconName } from "../../kit";
import { VERDICT_KIND, ruleTitle } from "../../copy";
import type { Nav } from "../../router";

/**
 * The activity page's filter state and the words for each kind of log entry.
 *
 * The filter keys are the old audit page's query parameters, unchanged, so a
 * link someone pasted into an incident channel last month still opens the
 * same view. `range` is the only new one: the presets are relative to "now",
 * which a fixed `since` cannot express.
 */
export type Range = "" | "1h" | "24h" | "7d" | "custom";

export interface Filters {
  decision: string;
  outcome: string;
  tool: string;
  actor: string;
  component: string;
  range: Range;
  /** `datetime-local` values: local wall-clock, no zone. Converted on send. */
  since: string;
  until: string;
  noteworthy: boolean;
  allTenants: boolean;
}

export const EMPTY: Filters = {
  decision: "",
  outcome: "",
  tool: "",
  actor: "",
  component: "",
  range: "",
  since: "",
  until: "",
  noteworthy: false,
  allTenants: false
};

const RANGE_MS: Record<"1h" | "24h" | "7d", number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000 };

export function readFilters(nav: Nav): Filters {
  const q = nav.query;
  const since = q.get("since") ?? "";
  const until = q.get("until") ?? "";
  const range = q.get("range");
  return {
    decision: q.get("decision") ?? "",
    outcome: q.get("outcome") ?? "",
    tool: q.get("tool") ?? "",
    actor: q.get("actor") ?? "",
    component: q.get("component") ?? "",
    // An old link carries since/until without a range; that is a custom window.
    range: range === "1h" || range === "24h" || range === "7d" ? range : since || until ? "custom" : "",
    since,
    until,
    noteworthy: q.get("noteworthy") === "1",
    allTenants: q.get("allTenants") === "1"
  };
}

/** The filters as query-string changes (null removes a key). */
export function filterQuery(f: Filters): Record<string, string | null> {
  const custom = f.range === "custom";
  return {
    decision: f.decision,
    outcome: f.outcome,
    tool: f.tool,
    actor: f.actor,
    component: f.component,
    range: f.range === "custom" ? null : f.range,
    since: custom ? f.since : null,
    until: custom ? f.until : null,
    noteworthy: f.noteworthy ? "1" : null,
    allTenants: f.allTenants ? "1" : null
  };
}

export const isFiltered = (f: Filters) =>
  !!(f.decision || f.outcome || f.tool || f.actor || f.component || f.range || f.noteworthy || f.allTenants);

/**
 * A `datetime-local` value as ISO 8601.
 *
 * The control hands back local wall-clock with no zone, and the server compares
 * against the records' own ISO timestamps. Sending the raw value would shift
 * the window by the reader's offset, so it is resolved here, in the zone the
 * reader typed it in.
 */
export function toIso(local: string): string | null {
  if (!local) return null;
  const t = Date.parse(local);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * The query the server gets. `now` is passed in rather than read here, so a
 * preset window is fixed when it is chosen: recomputing it every render would
 * change the request every render and refetch forever.
 */
export function apiParams(f: Filters, tenant: string | null, now: number): Record<string, string> {
  const p: Record<string, string> = { limit: "50" };
  if (f.decision) p["decision"] = f.decision;
  if (f.outcome) p["outcome"] = f.outcome;
  if (f.tool.trim()) p["tool"] = f.tool.trim();
  if (f.actor.trim()) p["actor"] = f.actor.trim();
  if (f.component.trim()) p["component"] = f.component.trim();
  if (f.range === "1h" || f.range === "24h" || f.range === "7d") p["since"] = new Date(now - RANGE_MS[f.range]).toISOString();
  if (f.range === "custom") {
    const since = toIso(f.since);
    const until = toIso(f.until);
    if (since) p["since"] = since;
    if (until) p["until"] = until;
  }
  if (f.noteworthy) p["noteworthy"] = "1";
  // An empty tenant is meaningful to the server (records carrying none), so
  // the key is sent only when the console is actually scoped to one.
  if (!f.allTenants && tenant !== null) p["tenant"] = tenant;
  return p;
}

/* ------------------------------------------------------------- entry kinds */

/**
 * Entries that are not a tool call: a change made in the console, a decision
 * on an approval, a tool that changed. Keyed by the `rule_id` the writer used.
 */
const EVENTS: Record<string, { title: string; icon: IconName }> = {
  "exposure.disable": { title: "Tool turned off", icon: "power" },
  "exposure.enable": { title: "Tool turned back on", icon: "power" },
  "admin.denied": { title: "Change refused: no permission", icon: "lock" },
  "approval.decide": { title: "Answered a waiting call", icon: "check" },
  "standing_grant.create": { title: "Pre-approval created", icon: "key" },
  "standing_grant.use": { title: "Pre-approval used", icon: "key" },
  "standing_grant.revoke": { title: "Pre-approval revoked", icon: "key" },
  "policy.reload": { title: "Protection settings reloaded", icon: "refresh" },
  "policy.reload-refused": { title: "Protection settings change refused", icon: "warning" },
  "policy.reclassify": { title: "Tool relabelled", icon: "edit" },
  "policy.tool-rule.set": { title: "Tool rule set", icon: "sliders" },
  "policy.tool-rule.update": { title: "Tool rule changed", icon: "sliders" },
  "policy.tool-rule.clear": { title: "Tool rule removed", icon: "sliders" },
  "policy.tool-rule.refused": { title: "Tool rule refused", icon: "warning" },
  "policy.unclassified-posture": { title: "Unlabelled-tool setting changed", icon: "sliders" },
  "policy.setting": { title: "Protection setting changed", icon: "sliders" },
  "policy.rule.set": { title: "Rule changed", icon: "sliders" },
  "policy.rule.add": { title: "Rule added", icon: "sliders" },
  "policy.rule.delete": { title: "Rule removed", icon: "sliders" },
  "policy.rule.order": { title: "Rules reordered", icon: "sliders" },
  "policy.file-edit": { title: "Protection settings file edited", icon: "file" },
  "pin.accept": { title: "Tool change accepted", icon: "check" },
  HMCP005: { title: "Hidden instructions found", icon: "warning" },
  HMCP011: { title: "Tool changed", icon: "warning" },
  HMCP012: { title: "Result withheld", icon: "eye-off" },
  "gateway.unusable-tool-name": { title: "Tool name could not be used", icon: "warning" },
  "relay.resource": { title: "File or resource read", icon: "file" },
  "relay.prompt": { title: "Prompt template fetched", icon: "file" },
  "connect.apply": { title: "AI app connected", icon: "plug" },
  "connect.attach": { title: "AI app connected", icon: "plug" },
  "connect.revert": { title: "AI app connection undone", icon: "plug" },
  "connect.create": { title: "Toolbox created", icon: "server" },
  "gateway.setting": { title: "Toolbox setting changed", icon: "settings" },
  "gateway.file-edit": { title: "Toolbox settings file edited", icon: "file" },
  "gateway.secrets.move": { title: "Keys moved to your locked keys", icon: "key" },
  "gateway.install.policy": { title: "Ready-made rules added", icon: "sliders" },
  "gateway.upstream.add": { title: "Server added", icon: "server" },
  "gateway.upstream.update": { title: "Server changed", icon: "server" },
  "gateway.upstream.remove": { title: "Server removed", icon: "server" },
  "gateway.process.start": { title: "Toolbox started", icon: "play" },
  "gateway.process.stop": { title: "Toolbox stopped", icon: "stop" }
};

/** The app a connect record names, from the scope it recorded. */
function appOfScope(scope: unknown): string | null {
  if (typeof scope !== "string") return null;
  if (scope === "project" || scope === "local" || scope === "user") return "Claude Code";
  if (scope === "claude-desktop") return "Claude Desktop";
  if (scope.startsWith("cursor")) return "Cursor";
  if (scope.startsWith("vscode")) return "VS Code";
  if (scope.startsWith("windsurf")) return "Windsurf";
  if (scope === "copilot-cli") return "GitHub Copilot CLI";
  if (scope.startsWith("antigravity")) return "Antigravity CLI";
  if (scope.startsWith("devin")) return "Devin Desktop";
  if (scope.startsWith("junie")) return "Junie";
  if (scope.startsWith("roo")) return "Roo Code";
  if (scope === "codex") return "Codex and the ChatGPT desktop app";
  if (scope.startsWith("codex")) return "Codex";
  return null;
}

/** A server's name from what a record kept of it. */
function upstreamOf(args: Record<string, unknown>): string | null {
  const u = args["upstream"];
  if (typeof u === "string") return u;
  if (u && typeof u === "object" && typeof (u as { name?: unknown }).name === "string") return (u as { name: string }).name;
  return typeof args["name"] === "string" ? (args["name"] as string) : null;
}

/**
 * The plain title of a non-call entry, or null for a tool call. Where the
 * record says which app or server it was about, the title names it:
 * "Connected Claude Desktop", "Added filesystem", "Added 16 ready-made rules".
 */
export function eventOf(r: AuditRecord): { title: string; icon: IconName } | null {
  const known = EVENTS[r.rule_id];
  const args = (r.args_redacted ?? {}) as Record<string, unknown>;
  if (known) {
    const app = appOfScope(args["scope"]);
    const server = typeof args["display_name"] === "string" && args["display_name"] ? (args["display_name"] as string) : upstreamOf(args);
    if ((r.rule_id === "connect.apply" || r.rule_id === "connect.attach") && app) return { ...known, title: `Connected ${app}` };
    if (r.rule_id === "connect.revert" && app) return { ...known, title: `Undid the connection to ${app}` };
    if (r.rule_id === "gateway.upstream.add" && server) return { ...known, title: `Added ${server}` };
    if (r.rule_id === "gateway.upstream.update" && server) return { ...known, title: `Changed ${server}` };
    if (r.rule_id === "gateway.upstream.remove" && server) return { ...known, title: `Removed ${server}` };
    if (r.rule_id === "gateway.install.policy") {
      const rules = args["rules"];
      const n = Array.isArray(rules) ? rules.length : typeof args["count"] === "number" ? (args["count"] as number) : null;
      if (n !== null) return { ...known, title: `Added ${n} ready-made ${n === 1 ? "rule" : "rules"}` };
    }
    return known;
  }
  // Anything else the toolbox or the console wrote about its own setup: never a tool call.
  if (r.rule_id.startsWith("gateway.") && r.rule_id !== "gateway.unknown-tool") return { title: "Toolbox setup changed", icon: "settings" };
  if (r.rule_id.startsWith("connect.")) return { title: "AI app connection changed", icon: "plug" };
  if (r.rule_id.startsWith("policy.")) return { title: "Protection settings changed", icon: "sliders" };
  if (r.tool === "(connect)" || r.tool === "(gateway)" || r.tool === "(policy)") return { title: "Setting changed", icon: "settings" };
  return null;
}

/** What decided a call, in plain words: a step of the decision order, or a rule. */
export function decidedBy(ruleId: string): string {
  if (VERDICT_KIND[ruleId]) return VERDICT_KIND[ruleId]!;
  // A server's ready-made rules weren't set by the person (UT1 #25: "A rule you set" when she set none).
  if (ruleId.startsWith("pack-")) return "A ready-made rule for this server";
  const title = ruleTitle(ruleId);
  return title !== ruleId ? title : VERDICT_KIND["rule"]!;
}

/**
 * A call the person answered "no" to, or the AI's retry of one within the
 * minutes that answer is remembered. Policy asked, the person refused: not a
 * rule's block, and not counted with them (UT1 N4, UT3).
 */
export function refusedByYou(r: Pick<AuditRecord, "decision" | "outcome" | "observe">): boolean {
  return !r.observe && r.decision === "approve" && r.outcome === "denied";
}

/** What decided a call, in words, for its row: the person, or the rule. */
export function decidedByRecord(r: AuditRecord): string {
  return refusedByYou(r) ? "You said no" : decidedBy(r.rule_id);
}

/** The verb for a call, from what happened to it. */
export function callVerb(r: AuditRecord): string {
  if (r.rule_id === "gateway.unknown-tool") return "Asked for a tool that doesn't exist:";
  if (r.observe) return "Ran";
  if (r.outcome === "error") return "Failed";
  if (r.outcome === "pending-approval") return "Waiting on";
  if (refusedByYou(r)) return "You said no to";
  if (r.decision === "deny" || r.outcome === "denied") return "Blocked";
  if (r.decision === "approve") return r.grant_id ? "Pre-approved" : "Approved";
  return "Ran";
}

/** The watch-only note, or null when the call ran because it was allowed anyway. */
export function watchOnlyNote(r: AuditRecord): string | null {
  if (!r.observe || r.decision === "allow") return null;
  return r.decision === "deny"
    ? "Would have been blocked — ran because watch-only mode is on"
    : "Would have asked you first — ran because watch-only mode is on";
}

/* ----------------------------------------------------------------- exports */

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/* A spreadsheet gets counting columns, not the hashes: the chain only means
   something in the JSONL, where each record is the exact line that was written. */
const CSV_COLUMNS: readonly (keyof AuditRecord)[] = [
  "ts",
  "seq",
  "decision",
  "outcome",
  "tool",
  "effect",
  "actor",
  "component",
  "tenant",
  "rule_id",
  "reason",
  "duration_ms",
  "error",
  "approval_id",
  "grant_id",
  "observe"
];

export function toJsonl(records: AuditRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

export function toCsv(records: AuditRecord[]): string {
  return [CSV_COLUMNS.join(","), ...records.map((r) => CSV_COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}

/** Hand the browser a file to save. */
export function saveFile(name: string, mime: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Copy text, reporting whether the browser allowed it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
