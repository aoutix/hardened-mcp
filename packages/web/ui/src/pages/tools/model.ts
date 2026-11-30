import type { ArgBound, BoundsView, ToolProtection } from "../../api";
import { ApiError } from "../../api";
import { STANCE } from "../../copy";

/**
 * The one bucket a tool sits in on the summary row.
 *
 * Exactly one per tool, so the counts add up to the tool total. "Turned off"
 * wins over everything because the gateway checks the switch before anything
 * else; "not labelled" wins over the verdict because the verdict of an
 * unlabelled tool is a posture, not a decision anyone made about it.
 * "Changed" is not a bucket: it overlaps all of them, so it is a flag.
 */
export type Bucket = "allow" | "approve" | "deny" | "unlabelled" | "off";
export type VerdictFilter = Bucket | "changed";

export const FILTERS: readonly VerdictFilter[] = ["allow", "approve", "deny", "unlabelled", "off", "changed"];

export const FILTER_LABEL: Record<VerdictFilter, string> = {
  allow: "Runs freely",
  approve: "Asks you first",
  deny: "Blocked",
  unlabelled: "Not labelled",
  off: "Turned off",
  changed: "Changed"
};

export function isFilter(v: string | null): v is VerdictFilter {
  return v !== null && (FILTERS as readonly string[]).includes(v);
}

export function bucketOf(tool: ToolProtection): Bucket {
  if (tool.exposure.disabled) return "off";
  if (tool.effect === null && !tool.reclassifiedTo) return "unlabelled";
  return tool.verdict.kind;
}

/**
 * The effect a tool has now. A rule may relabel a tool, and after that the
 * rule's effect is the one the gateway decides with, so the icon, the filter
 * and the rule dialog all read this rather than the effect it arrived with.
 */
export function effectOf(tool: ToolProtection): "read" | "write" | "destructive" | null {
  const e = tool.reclassifiedTo ?? tool.effect;
  return e === "read" || e === "write" || e === "destructive" ? e : null;
}

/** Whether a pre-approval actually reaches this tool. */
export function preApproved(tool: ToolProtection): boolean {
  return tool.standingGrants.some((g) => g.covers);
}

/**
 * The verdict as one sentence, for the top of the drawer.
 *
 * The verdict is computed without any particular call in mind, so for a tool
 * with input limits "runs freely" alone would overstate it; the sentence says
 * what happens to a call outside them.
 */
export function verdictSentence(tool: ToolProtection): string {
  if (tool.exposure.disabled) return "Turned off. Your AI can't see it, and every call to it is blocked.";
  if (tool.hiddenByPolicy) return "Hidden from your AI, because its description carried hidden instructions.";
  const unlabelled = tool.effect === null && !tool.reclassifiedTo;
  if (tool.unreachable) return "Asks you first, but approvals are switched off, so it can never run.";
  if (unlabelled) {
    return tool.verdict.kind === "approve"
      ? "Asks you first, because nobody has said what it does yet."
      : "Blocked, because nobody has said what it does yet.";
  }
  if (tool.verdict.kind === "deny") return "Blocked. Your AI can see it, but every call to it is refused.";
  const b = tool.bounds;
  // The verdict skips limits, so it can say "runs freely" of a tool no call can get through.
  const caught = requiredCaught(tool, b);
  if (caught.length > 0) {
    return `Every call ${b!.unknownArgs === "approve" ? "asks you first" : "is blocked"}, because ${andList(caught)} ${
      caught.length === 1 ? "is" : "are"
    } required and its limits don't mention ${caught.length === 1 ? "it" : "them"}.`;
  }
  if (tool.verdict.kind === "approve") {
    if (!b) return "Asks you first before it runs.";
    return b.onViolation === "approve"
      ? "Asks you first before it runs. Its inputs also have limits, listed below."
      : "Asks you first before it runs, and a call that breaks the limits below is blocked.";
  }
  if (!b) return "Runs freely, without asking anyone.";
  return `Runs freely while its inputs stay within the limits below. A call outside them ${outsideLimits(b.onViolation)}.`;
}

/** What a call outside a tool's limits gets, as the end of a sentence: "asks you first", "is blocked". */
export function outsideLimits(onViolation: "deny" | "approve"): string {
  return onViolation === "approve" ? "asks you first" : "is blocked";
}

export type FlagKey = "changed" | "inj" | "unreach" | "bounds" | "unbounded" | "grant";

export interface ToolFlag {
  key: FlagKey;
  text: string;
  tone: "warn" | "bad" | "neutral" | "ok";
}

/**
 * The few facts about a tool worth a second look, in words. One list, so the
 * row flags and the simple view's per-group counts can't drift apart.
 */
export function flagsOf(tool: ToolProtection, changed: boolean): ToolFlag[] {
  const flags: ToolFlag[] = [];
  if (changed) flags.push({ key: "changed", text: "Changed", tone: "warn" });
  if (tool.injection && tool.injection.length > 0) flags.push({ key: "inj", text: "Hidden instructions found", tone: "bad" });
  if (tool.unreachable) flags.push({ key: "unreach", text: "Can never run", tone: "bad" });
  if (tool.bounds) flags.push({ key: "bounds", text: "Has limits", tone: "neutral" });
  // Limits that let every other input through: worth seeing, not alarming.
  if (tool.unboundedInputs.length > 0) flags.push({ key: "unbounded", text: "Some inputs unlimited", tone: "neutral" });
  if (preApproved(tool)) flags.push({ key: "grant", text: "Pre-approved", tone: "ok" });
  return flags;
}

/**
 * Why the verdict is what it is, in words.
 *
 * The gateway's own reasons are written for its log ("rule \"x\" (x) says
 * approve for write tools"). Where the reason is one of those generated
 * sentences it is said again plainly; where a person wrote the rule's reason,
 * their words are shown as theirs.
 */
export function plainReason(
  verdict: { kind: string; ruleId: string; reason: string },
  stance: "read-only" | "approve-writes" | "locked" | null
): string {
  const { ruleId, reason, kind } = verdict;
  const label = kind === "allow" ? "runs freely" : kind === "approve" ? "asks you first" : "is blocked";
  if (ruleId === "exposure.disabled") return "Someone turned this tool off.";
  if (ruleId.startsWith("tenant.")) return `The customer check stopped it: ${plainMessage(reason)}`;
  if (ruleId === "defaults.on_unclassified")
    return `Nobody has said what it does, and your setting for unlabelled tools is that they ${kind === "approve" ? "ask you first" : "are blocked"}.`;
  if (ruleId === "defaults.mode")
    return stance
      ? `No rule mentions it, so it comes down to how careful the toolbox is: it is set to “${STANCE[stance].label}”. ${STANCE[stance].explain}`
      : "No rule mentions it, so it comes down to how careful the toolbox is.";
  if (/^rule ".*" \(.*\) says (allow|approve|deny) for /.test(reason)) return `A rule in your protection settings says it ${label}.`;
  return `A rule in your protection settings says it ${label}, because: “${reason}”`;
}

/** Where the effect label came from. */
export const EFFECT_SOURCE: Record<string, string> = {
  policy: "A rule in your protection settings says what it does.",
  annotation: "The connected server describes it this way. Nothing in your settings overrides it.",
  name: "Guessed from the tool's name.",
  unclassified: "Nobody has said what it does."
};

/* ------------------------------------------------------------------ limits */

/** What the browser may author. `pattern`, `coerce` and `required` are refused by the server. */
export type LimitKey = "max" | "min" | "enum" | "maxLength" | "maxItems" | "within" | "host";

export interface Limit extends ArgBound {
  within?: string | string[];
  host?: string[];
  const?: string | number | boolean;
}

export const LIMIT_LABEL: Record<LimitKey, string> = {
  max: "At most",
  min: "At least",
  enum: "Must be one of",
  maxLength: "Longest text",
  maxItems: "Most items",
  within: "Must stay inside folder",
  host: "Allowed websites"
};

/** Which limits make sense for an input of this type. Unknown types get them all. */
export function limitsFor(type: string | undefined): LimitKey[] {
  if (type === "number" || type === "integer") return ["max", "min", "enum"];
  if (type === "string") return ["enum", "maxLength", "within", "host"];
  if (type === "array") return ["maxItems"];
  if (type === "boolean") return ["enum"];
  return ["max", "min", "enum", "maxLength", "maxItems", "within", "host"];
}

/** Limits written by hand that this editor cannot round-trip. */
export function handWritten(c: Limit): boolean {
  return c.pattern !== undefined || c.coerce !== undefined || c.required !== undefined;
}

/** One input's limits as a phrase: "must be at most 500". */
export function describeLimit(c: Limit): string {
  const parts: string[] = [];
  if (c.min !== undefined) parts.push(`at least ${c.min}`);
  if (c.max !== undefined) parts.push(`at most ${c.max}`);
  if (c.maxLength !== undefined) parts.push(`at most ${c.maxLength} characters`);
  if (c.maxItems !== undefined) parts.push(`at most ${c.maxItems} items`);
  if (c.sum_max !== undefined) parts.push(`${c.sum_max} in total`);
  if (c.count_max !== undefined) parts.push(`in at most ${c.count_max} places`);
  if (c.enum) parts.push(`one of ${c.enum.map(String).join(", ")}`);
  if (c.const === null) parts.push("only empty (null)");
  else if (c.const !== undefined) parts.push(`exactly ${String(c.const)}`);
  if (c.within) parts.push(`inside ${typeof c.within === "string" ? c.within : c.within.join(" or ")}`);
  if (c.host) parts.push(`a web address on ${c.host.join(", ")}`);
  if (c.pattern) parts.push("matching a pattern set in the settings file");
  // An empty limit claims the input with no limit on it: "Allow any value".
  if (Object.keys(c).every((k) => k === "optional")) return "may be any value";
  const text = parts.length ? `must be ${parts.join(", ")}` : "is limited";
  return c.optional ? `${text}, or left out` : text;
}

/** Every limit on a tool, one plain line per input. */
export function limitLines(bounds: BoundsView | null): string[] {
  if (!bounds) return [];
  return bounds.paths.map((p) => `${p} ${describeLimit((bounds.constraints[p] ?? {}) as Limit)}`);
}

/** "to", "to and memo", "to, memo and amount". */
export function andList(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The top-level input a limit path is under: `items` for `items[].qty`. */
export function topInput(path: string): string {
  return /^[^.[\]]*/.exec(path)![0];
}

/** One input a Block or Ask setting for "anything else the tool is sent" would catch. */
export interface Caught {
  name: string;
  /** Required and no limit reaches it: every call sends it, so every call is caught. */
  required: boolean;
  /** The limits under it, when some reach inside: the rest of it, or an empty one, is caught. */
  only: string[] | null;
  list: boolean;
}

/**
 * The tool's inputs the limits at these paths don't claim, required ones
 * first. Mirrors the gateway: a limit claims its own path and what is under
 * it, so `items[].qty` leaves `items[].sku` and an empty `items: []` unclaimed.
 */
export function caughtInputs(tool: ToolProtection, paths: readonly string[]): Caught[] {
  const out: Caught[] = [];
  for (const a of tool.args) {
    if (paths.includes(a.name)) continue;
    const under = paths.filter((p) => topInput(p) === a.name);
    out.push({ name: a.name, required: a.required && under.length === 0, only: under.length > 0 ? under : null, list: a.type === "array" });
  }
  return [...out.filter((c) => c.required), ...out.filter((c) => !c.required && !c.only), ...out.filter((c) => c.only)];
}

/** Required inputs these limits catch on every call. Empty when anything else is let through. */
export function requiredCaught(tool: ToolProtection, bounds: Pick<BoundsView, "paths" | "unknownArgs"> | null): string[] {
  if (!bounds || bounds.unknownArgs === "allow") return [];
  return caughtInputs(tool, bounds.paths)
    .filter((c) => c.required)
    .map((c) => c.name);
}

/** What happens to anything else the tool is sent, in the limits editor's own words. */
export const UNKNOWN_ARGS_TEXT: Record<"allow" | "deny" | "approve", string> = {
  allow: "Anything else the tool is sent is let through without a check.",
  approve: "A call sending anything else asks you first.",
  deny: "A call sending anything else is blocked."
};

/* ------------------------------------------------------------------ errors */

/**
 * A server message made safe to show.
 *
 * Some refusals name the CLI or a flag ("hmcp-gateway rule …", `--force`).
 * The console never tells anyone to open a terminal, so a sentence that does
 * is dropped, and leftover backticks are removed.
 */
export function plainMessage(text: string): string {
  const sentences = text.split(/(?<=[.;])\s+/);
  const kept = sentences.filter((s) => !/\b(hmcp-gateway|hmcp|npx)\s+[a-z]/i.test(s) && !/(^|\s)--[a-z][\w-]*/.test(s));
  const out = (kept.length ? kept : ["The toolbox refused this change."]).join(" ").replace(/`/g, "");
  return out.charAt(0).toUpperCase() + out.slice(1);
}

export function errorText(err: unknown): string {
  return plainMessage(err instanceof Error ? err.message : String(err));
}

export function isStale(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409;
}

export const STALE_TEXT = "This changed since you opened it. Reload and try again.";

/**
 * Text broken into lines of about `width` characters at spaces, so a diff of
 * two one-paragraph descriptions reads as changed phrases instead of one
 * enormous line that scrolls sideways.
 */
export function wrapText(text: string, width = 64): string {
  return text
    .split("\n")
    .map((para) => {
      const out: string[] = [];
      let line = "";
      for (const word of para.split(/\s+/)) {
        if (line && line.length + word.length + 1 > width) {
          out.push(line);
          line = word;
        } else line = line ? `${line} ${word}` : word;
      }
      out.push(line);
      return out.join("\n");
    })
    .join("\n");
}
