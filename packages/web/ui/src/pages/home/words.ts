import type { ArgBound, AuditRecord, PolicyRule } from "../../api";
import { ApiError } from "../../api";
import { DECISION, OUTCOME, type Tone } from "../../copy";
import { eventOf, refusedByYou } from "../activity/model";

/*
 * Plain wording shared by Home and Suggestions: what a log record says
 * happened, what a suggested rule would do, and backend messages with the
 * command-line advice taken out.
 */

/**
 * Backend refusals were written for a terminal first, so a few still say
 * "run `hmcp-gateway …`" or name a `--flag`. The console has a button for each
 * of those, so the sentence that points at a terminal is dropped rather than
 * shown to someone who has no terminal open.
 */
export function plainMessage(message: string): string {
  const sentences = message.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !/\b(hmcp-gateway|hmcp-web|npx)\b|\bhmcp [a-z]|(^|\s)--[a-z]/.test(s));
  return (kept.length > 0 ? kept : sentences).join(" ").replace(/!/g, ".");
}

/** The wording every page uses for a stale write. */
export const STALE = "This changed since you opened it. Reload and try again.";

export function isStale(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409;
}

/** Log events that are not tool calls, in the words a person would say them. */
const EVENT: Record<string, string> = {
  "exposure.disable": "Turned off",
  "exposure.enable": "Turned back on",
  "approval.decide": "Answered a waiting call for",
  "standing_grant.create": "Pre-approved",
  "standing_grant.use": "Used a pre-approval for",
  "standing_grant.revoke": "Cancelled a pre-approval for",
  "policy.reload": "Reloaded protection settings",
  "policy.reload-refused": "Refused new protection settings",
  "policy.reclassify": "Labelled",
  "policy.tool-rule.set": "Set a rule for",
  "policy.tool-rule.update": "Changed the rule for",
  "policy.tool-rule.clear": "Removed the rule for",
  "policy.tool-rule.refused": "Was refused a rule change for",
  "policy.unclassified-posture": "Changed what happens to unlabelled tools",
  HMCP005: "Found hidden instructions in",
  HMCP011: "Noticed a change to",
  HMCP012: "Withheld a result from"
};

/**
 * One log record as "who did what": a verb, the tool, and how it ended.
 *
 * A call has a duration; the gateway's own events (a reload, a rule written
 * here) do not, and reading those as calls would say a tool "ran" when a
 * person changed a setting.
 */
/** Not a tool call: a change made in the console, or the toolbox's own bookkeeping. */
export function isSettingRecord(r: Pick<AuditRecord, "tool" | "component">): boolean {
  return r.component === "hmcp-web" || /^\(.*\)$/.test(r.tool ?? "");
}

/** What the console's own records were about, by the placeholder they carry for a tool. */
const SETTING_VERB: Record<string, string> = {
  "(policy)": "Changed the protection settings",
  "(gateway)": "Changed the toolbox's setup",
  "(connect)": "Changed which AI apps use the toolbox"
};

export function describeRecord(r: AuditRecord): { verb: string; tool: string | null; outcome: { label: string; tone: Tone } } {
  // Nothing to run: not something protection blocked, in watch-only mode or out of it (UT5 round 4).
  if (r.rule_id === "gateway.unknown-tool") {
    return { verb: "Asked for a tool that doesn't exist:", tool: r.tool || null, outcome: { label: "No such tool", tone: "warn" } };
  }
  const event = EVENT[r.rule_id];
  /*
   * A setting changed in the console is recorded with a decision (whether it
   * loosened or tightened things) but it is not a call that was allowed or
   * blocked. Turning protection on used to read "Was blocked from (policy)".
   */
  if (isSettingRecord(r) && !(event && r.duration_ms === null)) {
    const placeholder = /^\(.*\)$/.test(r.tool ?? "");
    // The Activity page's name for the event ("Added memory", "Connected Claude Desktop"), unless it only knows it generically.
    const ev = eventOf(r);
    return {
      verb: ev && ev.title !== "Setting changed" ? ev.title : (SETTING_VERB[r.tool ?? ""] ?? "Changed a setting"),
      tool: placeholder ? null : r.tool || null,
      outcome: { label: "Setting changed", tone: "neutral" }
    };
  }
  if (r.duration_ms === null && event) {
    // The gateway's own findings are warnings; everything else here is a person changing a setting.
    const finding = /^HMCP\d+$/.test(r.rule_id);
    const outcome: { label: string; tone: Tone } = finding
      ? { label: "Flagged", tone: "warn" }
      : r.rule_id === "approval.decide"
        ? r.decision === "deny"
          ? { label: "Refused", tone: "bad" }
          : { label: "Approved", tone: "ok" }
        : r.rule_id.startsWith("standing_grant.")
          ? { label: "Pre-approval", tone: "neutral" }
          : { label: "Setting changed", tone: "neutral" };
    return { verb: event, tool: /^\(.*\)$/.test(r.tool ?? "") ? null : r.tool || null, outcome };
  }
  if (r.observe) {
    const would = r.decision === "allow" ? "Ran" : r.decision === "approve" ? "Ran, would have asked about" : "Ran, would have blocked";
    return { verb: would, tool: r.tool || null, outcome: { label: "Watch-only", tone: r.decision === "allow" ? "ok" : "warn" } };
  }
  if (refusedByYou(r)) return { verb: "You said no to", tool: r.tool || null, outcome: { label: "You said no", tone: "bad" } };
  const verb =
    r.outcome === "pending-approval"
      ? "Is waiting for you on"
      : r.outcome === "error"
        ? "Tried"
        : r.decision === "deny" || r.outcome === "denied"
          ? "Was blocked from"
          : r.decision === "approve"
            ? "Ran after asking"
            : "Ran";
  const known = (OUTCOME as Record<string, { label: string; tone: Tone }>)[r.outcome];
  return { verb, tool: r.tool || null, outcome: known ?? { label: r.outcome, tone: "neutral" } };
}

/** A person-readable name for the actor; session ids and blanks read as the app. */
export function actorName(actor: string | null | undefined, component?: string | null): string {
  // The console records the login name; on this computer that is the person reading.
  if (component === "hmcp-web") return "You, in the console";
  if (!actor) return "Your AI app";
  if (actor === "console") return "Someone in the console";
  if (actor === "gateway") return "The toolbox";
  // What a toolbox records for its app's calls; Activity says it the same way.
  if (actor === "agent") return "Your AI app";
  return actor;
}

/* ------------------------------------------------------------ suggested rules */

/** Pattern characters in a rule's match. Without them the match is one tool. */
export const isGlob = (match: string) => /[*?{},[\]]/.test(match);

export function describeBound(c: ArgBound): string {
  const parts: string[] = [];
  if (c.min !== undefined) parts.push(`at least ${c.min}`);
  if (c.max !== undefined) parts.push(`at most ${c.max}`);
  if (c.maxLength !== undefined) parts.push(`at most ${c.maxLength} characters`);
  if (c.maxItems !== undefined) parts.push(`at most ${c.maxItems} items`);
  if (c.enum) parts.push(c.enum.length === 1 ? `always ${String(c.enum[0])}` : `one of ${c.enum.map(String).join(", ")}`);
  if (parts.length === 0) parts.push("any value");
  if (c.optional) parts.push("or left out");
  return parts.join(", ");
}

/** "Let fs.read_file run freely, while …" as plain parts, so the tool name can be set in mono. */
export function ruleSentence(rule: PolicyRule): { lead: string; subject: string; rest: string } {
  const lead = rule.decision === "allow" ? "Let" : rule.decision === "approve" ? "Ask you before" : "Block";
  const subject = rule.match;
  const verb = rule.decision === "allow" ? " run without asking" : rule.decision === "approve" ? " runs" : "";
  const bounded = rule.args && Object.keys(rule.args).length > 0;
  let rest = verb;
  if (bounded && rule.decision !== "deny") {
    rest += ", as long as its inputs stay like the ones seen";
    rest += rule.on_violation === "approve" ? ". Anything else asks you first" : ". Anything else is blocked";
  }
  if (rule.unknown_args === "deny") rest += ". An input it was never seen with is blocked";
  else if (rule.unknown_args === "approve") rest += ". An input it was never seen with asks you first";
  return { lead, subject, rest: `${rest}.` };
}

/** Tone and plain label of a decision word, for the before/after pills. */
export function decisionMeta(d: string): { label: string; tone: Tone } {
  return (DECISION as Record<string, { label: string; tone: Tone }>)[d] ?? { label: d, tone: "neutral" };
}

/*
 * The rule as it would read in the protection settings file. A small writer
 * for the one shape suggestions take (scalars, and a map of bounds), so the
 * YAML can be shown before anything is previewed against the server.
 */
const scalar = (v: unknown): string =>
  typeof v === "string" ? (/^[A-Za-z0-9_./-]+$/.test(v) && !/^(true|false|null|yes|no|on|off)$/i.test(v) ? v : JSON.stringify(v)) : String(v);

export function ruleYaml(rule: PolicyRule): string {
  const lines = [`- id: ${scalar(rule.id)}`, `  match: ${scalar(rule.match)}`];
  if (rule.effect) lines.push(`  effect: ${rule.effect}`);
  lines.push(`  decision: ${rule.decision}`);
  if (rule.on_violation) lines.push(`  on_violation: ${rule.on_violation}`);
  if (rule.unknown_args) lines.push(`  unknown_args: ${rule.unknown_args}`);
  if (rule.args && Object.keys(rule.args).length > 0) {
    lines.push("  args:");
    for (const [name, bound] of Object.entries(rule.args)) {
      const entries = Object.entries(bound).filter(([, v]) => v !== undefined);
      if (entries.length === 0) {
        lines.push(`    ${scalar(name)}: {}`);
        continue;
      }
      lines.push(`    ${scalar(name)}:`);
      for (const [k, v] of entries) lines.push(`      ${k}: ${Array.isArray(v) ? `[${v.map(scalar).join(", ")}]` : scalar(v)}`);
    }
  }
  if (rule.reason) lines.push(`  reason: ${JSON.stringify(rule.reason)}`);
  return lines.join("\n");
}

/* ------------------------------------------------------------ recent failures */

/**
 * Tool calls that failed lately, by server: "memory" → 3. A server can start
 * and list its tools and still fail every call (a notebook path that cannot
 * be written, a key the service refuses), and "All 3 servers working" said
 * nothing about that.
 */
export function failuresByServer(records: readonly AuditRecord[]): { server: string; count: number; error: string | null }[] {
  const by = new Map<string, { count: number; error: string | null }>();
  for (const r of records) {
    if (r.outcome !== "error" || isSettingRecord(r) || !r.tool) continue;
    // A Claude Code command that failed (a test run, a missing file) is Claude Code's, not a failing server.
    if (r.rule_id === "guard.outcome") continue;
    const cut = r.tool.indexOf("__");
    const server = cut > 0 ? r.tool.slice(0, cut) : r.tool;
    const row = by.get(server) ?? { count: 0, error: null };
    row.count++;
    row.error ??= r.error;
    by.set(server, row);
  }
  return [...by.entries()].map(([server, v]) => ({ server, ...v })).sort((a, b) => b.count - a.count);
}
