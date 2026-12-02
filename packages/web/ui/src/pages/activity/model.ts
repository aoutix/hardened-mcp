import type { AuditRecord } from "../../api";
import type { IconName } from "../../kit";
import { VERDICT_KIND, ruleTitle } from "../../copy";
import { serverName } from "../../lib/server-name";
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
  "connect.refresh": { title: "AI app updated to use your current toolbox", icon: "plug" },
  "connect.revert": { title: "AI app connection undone", icon: "plug" },
  "connect.import": { title: "Servers brought in from an AI app", icon: "plug" },
  "connect.import.undo": { title: "Servers given back to an AI app", icon: "plug" },
  "connect.app": { title: "AI app connected in one click", icon: "plug" },
  "connect.app.undo": { title: "One-click connection undone", icon: "plug" },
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

/*
 * What an app calls itself when it connects (`clientInfo.name`), for the names
 * known to belong to an app. Anything else is shown as the app sent it. A Map,
 * not an object, so a name like "constructor" is not looked up on a prototype.
 *
 * `claude-ai` is "Claude", not "Claude Desktop": Claude on the web and on a
 * phone may connect under the same name. `claude-code` is also what claude.ai's
 * custom connectors report when they call a gateway (seen in a live test,
 * December 2026), so it names both.
 */
const KNOWN_APPS: ReadonlyMap<string, string> = new Map([
  ["claude-ai", "Claude"],
  ["claude-code", "Claude Code or a claude.ai connector"]
]);

/**
 * The app that made a call, by the name it gave itself, or null when the
 * record has none (older records, and records that are not about a call).
 * Unchecked: any program can send any name, so this is only ever shown.
 */
export function appLabel(client: AuditRecord["client"]): string | null {
  if (!client || typeof client.name !== "string" || client.name === "") return null;
  return KNOWN_APPS.get(client.name) ?? client.name;
}

/**
 * Who made a call, for the "who" line: always "Your AI app", with the app's
 * own claim after it in brackets. The claim never stands alone, so an app
 * that calls itself "You" or "The toolbox" cannot pass for the person or the
 * console. A known name reads as it is; anything else is quoted as sent.
 */
export function appWho(client: AuditRecord["client"]): string {
  const label = appLabel(client);
  if (!label || !client) return "Your AI app";
  if (KNOWN_APPS.has(client.name)) return `Your AI app (calls itself ${label})`;
  // Quotes, brackets and the row's "·" separator are the row's own punctuation: a
  // name carrying them could close the quote and add parts that look like the row's.
  const quoted = label.replace(/["“”]/g, "'").replace(/[()·•]/g, " ").replace(/\s+/g, " ").trim();
  return `Your AI app (calls itself "${quoted}")`;
}

/** "Claude — claude-ai 0.12.3": the friendly name, then exactly what the app sent. */
export function appAsReported(client: AuditRecord["client"]): string | null {
  const label = appLabel(client);
  if (!label || !client) return null;
  const sent = client.version ? `${client.name} ${client.version}` : client.name;
  return label === client.name ? sent : `${label} — ${sent}`;
}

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

/** "1 server", "2 servers". */
const servers = (n: number) => `${n} ${n === 1 ? "server" : "servers"}`;

/**
 * The servers a `connect.import` record says came in, by name: the name the
 * app knew it by for an extension ("Figma", kept in the record), and
 * `nameOf`'s name for the rest.
 */
function importedNames(args: Record<string, unknown>, nameOf: (id: string) => string): string[] {
  const list = Array.isArray(args["imported"]) ? (args["imported"] as unknown[]) : [];
  return list.flatMap((i) => {
    const item = (i ?? {}) as { name?: unknown; upstream?: unknown; source?: unknown };
    if (item.source === "extension" && typeof item.name === "string" && item.name) return [item.name];
    if (typeof item.upstream === "string" && item.upstream) return [nameOf(item.upstream)];
    return typeof item.name === "string" && item.name ? [item.name] : [];
  });
}

/** "Brought Figma into your toolbox", or "Brought 3 servers into your toolbox: A, B, C", at most three named. */
function broughtTitle(names: readonly string[]): string {
  if (names.length === 1) return `Brought ${names[0]} into your toolbox`;
  const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
  return `Brought ${servers(names.length)} into your toolbox: ${shown}`;
}

/**
 * The plain title of a non-call entry, or null for a tool call. Where the
 * record says which app or server it was about, the title names it:
 * "Connected Claude Desktop to Main", "Brought Figma into your toolbox",
 * "Added Files on this computer", "Added 16 ready-made rules".
 * A server the record names only by id gets `nameOf`'s name for it ("Removed GitHub").
 * A toolbox is named by `toolboxOf`, which names only the toolbox whose log this is.
 */
export function eventOf(
  r: AuditRecord,
  nameOf: (id: string) => string = (id) => serverName(id),
  toolboxOf: (registryId: string) => string | null = () => null
): { title: string; icon: IconName } | null {
  const known = EVENTS[r.rule_id];
  const args = (r.args_redacted ?? {}) as Record<string, unknown>;
  if (known) {
    const app = appOfScope(args["scope"]);
    const id = upstreamOf(args);
    const server = typeof args["display_name"] === "string" && args["display_name"] ? (args["display_name"] as string) : id && nameOf(id);
    const toolbox = typeof args["registry_id"] === "string" ? toolboxOf(args["registry_id"]) : null;
    if ((r.rule_id === "connect.apply" || r.rule_id === "connect.attach") && app) {
      return { ...known, title: `Connected ${app}${toolbox ? ` to ${toolbox}` : ""}` };
    }
    if (r.rule_id === "connect.revert" && app) return { ...known, title: `Undid the connection to ${app}` };
    if (r.rule_id === "connect.refresh" && app) {
      const to = typeof args["to"] === "string" && args["to"] ? (args["to"] as string) : null;
      return { ...known, title: to ? `Updated ${app} to use ${to}` : `Updated ${app} to use your current toolbox` };
    }
    if (r.rule_id === "connect.app" && app) {
      // Records from before `connected_here` say neither, so neither is claimed.
      if (args["connected_here"] === true) return { ...known, title: `Connected ${app} in one click` };
      if (args["connected_here"] === false) return { ...known, title: `Connected ${app} again in one click (it was already connected)` };
      return { ...known, title: `Used one click on ${app}` };
    }
    if (r.rule_id === "connect.app.undo" && app) return { ...known, title: `Undid connecting ${app} in one click` };
    if (r.rule_id === "connect.import") {
      const names = importedNames(args, nameOf);
      if (names.length > 0) return { ...known, title: broughtTitle(names) };
      const out = Array.isArray(args["taken_out"]) ? args["taken_out"].length : 0;
      if (out > 0 && app) return { ...known, title: `Took ${servers(out)} your toolbox already had out of ${app}` };
    }
    if (r.rule_id === "connect.import.undo") {
      const restored = Array.isArray(args["restored"]) ? args["restored"].length : 0;
      const removed = Array.isArray(args["removed"]) ? args["removed"].length : 0;
      if (restored > 0 && app) return { ...known, title: `Put ${servers(restored)} back in ${app}` };
      if (restored === 0 && removed > 0) return { ...known, title: `Took ${servers(removed)} out of your toolbox` };
    }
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

/**
 * What decided a call, for the grey line under it, after the time and who
 * asked. A call no rule matched was decided by the toolbox's setting for how
 * careful to be; its name alone ("· How careful the toolbox is") read like a
 * second heading, so the line says what it did.
 */
export function decidedByLine(r: AuditRecord): string {
  if (!refusedByYou(r) && r.rule_id === "defaults.mode") return "decided by how careful the toolbox is";
  return decidedByRecord(r);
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
  "client",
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
