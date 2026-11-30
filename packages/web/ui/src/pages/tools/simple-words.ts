import type { ToolProtection } from "../../api";
import { STANCE, type Stance } from "../../copy";
import { serverName } from "../../lib/server-name";
import { toolWords } from "../approvals/plain";
import { bucketOf, effectOf, flagsOf, outsideLimits, preApproved, type FlagKey, type ToolFlag } from "./model";

/**
 * The words for the Tools page's simple view, as plain functions.
 *
 * The detailed list says one fact per tool, so a server whose setting blocks
 * everything shows the same red pill twenty-seven times, and a reader has to
 * work out for themselves that it is one decision. This view says that
 * decision once per server, then sorts the tools by what they do, so the
 * questions a person has ("can it change my things?") are the headings.
 *
 * This is a security console, so a status here is never more reassuring than
 * what the toolbox actually does to a call. Where one word can't say it
 * truthfully (limits, pre-approvals, approvals switched off, watch-only), it
 * says the cautious thing and the drawer has the detail.
 *
 * Nothing here names a rule id, a YAML key or an API field: those stay in the
 * detailed view and the drawer.
 */

export type GroupKey = "read" | "write" | "destructive" | "unsure" | "off";

/** The order the groups appear in, from least to most worrying, then the switched-off ones. */
export const GROUP_ORDER: readonly GroupKey[] = ["read", "write", "destructive", "unsure", "off"];

export const GROUP_LABEL: Record<GroupKey, string> = {
  read: "Looks at things",
  write: "Makes changes",
  destructive: "Deletes or overwrites",
  unsure: "We're not sure what it does",
  off: "Turned off"
};

/**
 * Which group a tool sits in. Exactly one, so the counts add up.
 *
 * Turned off wins, as it does for the gateway. A tool nobody has said anything
 * about goes to "not sure" even though it has a verdict, because that verdict
 * is the setting for unknown tools, not a decision about this one.
 */
export function groupOf(tool: ToolProtection): GroupKey {
  const bucket = bucketOf(tool);
  if (bucket === "off") return "off";
  if (bucket === "unlabelled") return "unsure";
  return effectOf(tool) ?? "unsure";
}

/** The groups a set of tools falls into, in display order, empty ones left out. */
export function groupTools(tools: ToolProtection[]): { key: GroupKey; tools: ToolProtection[] }[] {
  return GROUP_ORDER.map((key) => ({ key, tools: tools.filter((t) => groupOf(t) === key) })).filter((g) => g.tools.length > 0);
}

/** "1 tool", "26 tools". */
export function countWords(n: number): string {
  return `${n} ${n === 1 ? "tool" : "tools"}`;
}

/* ------------------------------------------------------------ one tool */

/**
 * What really happens to a call to this tool today.
 *
 * - The off switch applies in both modes (core's enforce applies it even
 *   while observing), and a tool hidden for carrying hidden instructions is
 *   kept out of the AI's list in both.
 * - While the toolbox only watches, every other call runs, so anything but
 *   "runs freely" is what *would* happen once protection is on.
 * - "Asks you first" with approvals switched off can never run; a
 *   pre-approval lets some calls through without asking; limits mean "runs
 *   freely" only inside them.
 * - Core spends a covering pre-approval before it checks whether approvals
 *   are switched off, so with approvals off a pre-approved tool still runs
 *   its covered calls, and only the rest can never run.
 * - A tool that changed since someone approved it, while changed tools are
 *   held back, is kept out of the AI's list until it is accepted.
 */
export interface StatusContext {
  /** True while the toolbox only watches and applies nothing but the off switch. */
  observe: boolean;
  /** True when approvals are switched off, so nothing can wait for a person. */
  approvalsOff?: boolean;
  /** Changed tools the toolbox keeps from the AI until someone accepts them. */
  withheld?: ReadonlySet<string>;
}
export type ToolState =
  | "off"
  | "held"
  | "hidden"
  | "never"
  | "deny"
  | "approve"
  | "granted"
  | "granted-only"
  | "limited"
  | "allow"
  | "would-deny"
  | "would-approve"
  | "would-never";

export function stateOf(tool: ToolProtection, ctx: StatusContext): ToolState {
  if (tool.exposure.disabled) return "off";
  if (ctx.withheld?.has(tool.name)) return "held";
  if (tool.hiddenByPolicy) return "hidden";
  const kind = tool.verdict.kind;
  const covered = preApproved(tool);
  if (ctx.observe) {
    if (kind === "allow") return "allow";
    if (kind === "deny") return "would-deny";
    return tool.unreachable && !covered ? "would-never" : "would-approve";
  }
  if (kind === "deny") return "deny";
  if (kind === "approve") {
    if (covered) return ctx.approvalsOff ? "granted-only" : "granted";
    return tool.unreachable || ctx.approvalsOff ? "never" : "approve";
  }
  return tool.bounds ? "limited" : "allow";
}

const STATE_LABEL: Record<ToolState, string> = {
  off: "Turned off",
  held: "Held back: it changed since you approved it",
  hidden: "Hidden: had hidden instructions",
  never: "Can never run",
  deny: "Blocked",
  approve: "Asks you first",
  granted: "Pre-approved within limits",
  "granted-only": "Pre-approved calls only; others can never run",
  limited: "Runs within limits",
  allow: "Runs freely",
  "would-deny": "Would be blocked",
  "would-approve": "Would ask you first",
  "would-never": "Would never run"
};

/** The states where a call can't get through today, so the off switch would change nothing a reader sees. */
const STOPPED: ReadonlySet<ToolState> = new Set(["off", "held", "hidden", "never", "deny"]);

/** Whether a call to this tool can't get through today, whatever anyone answers. */
export function isStopped(tool: ToolProtection, ctx: StatusContext): boolean {
  return STOPPED.has(stateOf(tool, ctx));
}

/** What one tool does when called, in words. */
export function toolStatus(tool: ToolProtection, ctx: StatusContext): string {
  return STATE_LABEL[stateOf(tool, ctx)];
}

/** For colouring the status: good, careful, stopped, or only-watching. */
export function statusTone(tool: ToolProtection, ctx: StatusContext): "ok" | "warn" | "bad" | "soft" {
  const s = stateOf(tool, ctx);
  if (s === "allow" || s === "limited") return "ok";
  if (s === "approve" || s === "granted" || s === "granted-only") return "warn";
  if (s === "off" || s.startsWith("would-")) return "soft";
  return "bad";
}

/* ------------------------------------------------------------ a group */

const MIXED_ORDER: readonly ToolState[] = [
  "allow",
  "limited",
  "granted",
  "granted-only",
  "approve",
  "would-approve",
  "would-never",
  "would-deny",
  "never",
  "deny",
  "held",
  "hidden",
  "off"
];

const PHRASE: Record<ToolState, [one: string, many: string]> = {
  allow: ["runs freely", "run freely"],
  limited: ["runs within limits", "run within limits"],
  granted: ["pre-approved", "pre-approved"],
  "granted-only": ["runs only pre-approved calls", "run only pre-approved calls"],
  approve: ["asks you first", "ask you first"],
  "would-approve": ["would ask you first", "would ask you first"],
  "would-never": ["would never run", "would never run"],
  "would-deny": ["would be blocked", "would be blocked"],
  never: ["can never run", "can never run"],
  deny: ["blocked", "blocked"],
  held: ["held back", "held back"],
  hidden: ["hidden", "hidden"],
  off: ["turned off", "turned off"]
};

const states = (tools: ToolProtection[], ctx: StatusContext) => tools.map((t) => stateOf(t, ctx));

function uniform<T>(values: T[]): T | null {
  const set = new Set(values);
  return set.size === 1 ? [...set][0]! : null;
}

/** "20 run freely, 2 ask you first, 4 blocked": a count per state, zeroes left out. */
function mixedList(tools: ToolProtection[], ctx: StatusContext): string {
  const c = new Map<ToolState, number>();
  for (const s of states(tools, ctx)) c.set(s, (c.get(s) ?? 0) + 1);
  return MIXED_ORDER.filter((s) => c.has(s))
    .map((s) => {
      const n = c.get(s)!;
      return `${n} ${PHRASE[s][n === 1 ? 0 : 1]}`;
    })
    .join(", ");
}

/** Whether every call to these tools gets through today (because the toolbox only watches, or they run freely). */
const allRunNow = (ss: ToolState[]) => ss.every((s) => s === "allow" || s.startsWith("would-"));

/** The end of "We're not sure what these do…", for the states it can be said for. */
function soThey(s: ToolState, one: boolean): string | null {
  const it = one ? "it" : "they";
  switch (s) {
    case "allow":
      return `, so ${it} ${one ? "runs" : "run"} freely`;
    case "approve":
      return `, so ${it} ${one ? "asks" : "ask"} you first`;
    case "deny":
      return one ? ", so it's blocked" : ", so they're blocked";
    case "never":
      return `, so ${it} can never run`;
    case "would-approve":
      return `. ${one ? "It runs" : "They run"} for now, and would ask you first`;
    case "would-deny":
      return `. ${one ? "It runs" : "They run"} for now, and would be blocked`;
    default:
      return null;
  }
}

/**
 * What a group of tools does, in words: one status when they all agree,
 * otherwise each status with its count. While the toolbox only watches, a
 * group whose calls all run says so first.
 */
export function groupStatus(key: GroupKey, tools: ToolProtection[], ctx: StatusContext): string {
  const one = tools.length === 1;
  if (key === "off") return one ? "Your AI can't see it or use it" : "Your AI can't see or use these";
  const ss = states(tools, ctx);
  const u = uniform(ss);
  if (key === "unsure") {
    const lead = one ? "We're not sure what this does" : "We're not sure what these do";
    const tail = u ? soThey(u, one) : null;
    if (tail) return `${lead}${tail}`;
    return u ? `${lead}. ${STATE_LABEL[u]}` : `${lead}. Mixed: ${mixedList(tools, ctx)}`;
  }
  const watching = ctx.observe && allRunNow(ss) && ss.some((s) => s.startsWith("would-"));
  if (u) return watching ? `Runs for now; ${STATE_LABEL[u].toLowerCase()}` : STATE_LABEL[u];
  return `${watching ? "Runs for now. " : ""}Mixed: ${mixedList(tools, ctx)}`;
}

const GROUP_FLAG_ORDER: readonly FlagKey[] = ["inj", "unreach", "changed", "bounds", "unbounded", "grant"];

const GROUP_FLAG_TEXT: Record<FlagKey, (n: number) => string> = {
  inj: (n) => `${n} with hidden instructions`,
  unreach: (n) => `${n} can never run`,
  changed: (n) => `${n} changed`,
  bounds: (n) => `${n} ${n === 1 ? "has" : "have"} limits`,
  unbounded: (n) => `${n} ${n === 1 ? "input" : "inputs"} unlimited`,
  grant: (n) => `${n} pre-approved`
};

/**
 * The flags of a group's tools, counted, for the group line. A closed group
 * must not hide that one of its tools carried hidden instructions.
 *
 * Each flag counts tools, except "unlimited", which counts the inputs: "3
 * inputs unlimited" is the true sentence, and a tool count under that word
 * would not be.
 */
export function groupFlags(tools: ToolProtection[], changed: ReadonlySet<string>): ToolFlag[] {
  const count = new Map<FlagKey, { n: number; tone: ToolFlag["tone"] }>();
  for (const t of tools) {
    for (const f of flagsOf(t, changed.has(t.name))) {
      const by = f.key === "unbounded" ? t.unboundedInputs.length : 1;
      count.set(f.key, { n: (count.get(f.key)?.n ?? 0) + by, tone: f.tone });
    }
  }
  return GROUP_FLAG_ORDER.filter((k) => count.has(k)).map((k) => ({ key: k, text: GROUP_FLAG_TEXT[k](count.get(k)!.n), tone: count.get(k)!.tone }));
}

/* ------------------------------------------------------- the why sentence */

export interface WhyContext extends StatusContext {
  /** How careful the toolbox is (`defaults.mode`), or null when the page doesn't know it. */
  stance: Stance | null;
}

/** "Apart from the one tool we're not sure about, " — the tools a sentence about the rest doesn't cover. */
function apart(off: number, hidden: number, unsure: number, held = 0): string {
  const parts: string[] = [];
  if (off) parts.push(off === 1 ? "the one tool that's turned off" : `the ${off} tools that are turned off`);
  if (held) parts.push(held === 1 ? "the one tool held back because it changed" : `the ${held} tools held back because they changed`);
  if (hidden)
    parts.push(hidden === 1 ? "the one tool hidden for carrying hidden instructions" : `the ${hidden} tools hidden for carrying hidden instructions`);
  if (unsure) parts.push(unsure === 1 ? "the one tool we're not sure about" : `the ${unsure} tools we're not sure about`);
  return parts.length ? `Apart from ${parts.join(" and ")}, ` : "";
}

/** Why every tool in a set got the decision it got, when that is one reason. */
function because(tools: ToolProtection[], stance: Stance | null): string {
  const n = tools.length;
  const tenant = tools.filter((t) => t.verdict.ruleId.startsWith("tenant.")).length;
  const byStance = tools.filter((t) => t.verdict.ruleId === "defaults.mode").length;
  if (tenant === n) return ", because the toolbox needs to know which customer each call is for";
  if (tenant > 0) return ", because of the customer check and your other settings";
  if (byStance === n) return stance ? `, because the toolbox is set to “${STANCE[stance].label}”` : ", because of how careful the toolbox is set to be";
  if (byStance === 0) return " by rules in your protection settings";
  return ", because of your rules and how careful the toolbox is";
}

/** The one rule for what a call outside these tools' limits gets, when they agree. */
function outside(tools: ToolProtection[]): string {
  const v = uniform(tools.map((t) => t.bounds?.onViolation ?? null));
  return v ? `a call outside them ${outsideLimits(v)}` : "what happens outside them depends on the tool";
}

/**
 * One sentence per server that says why its tools are as they are, so the
 * repeated statuses below it read as the consequence of one choice.
 *
 * It is about the tools a person can reason about (the ones that look, change
 * or delete). Tools that are turned off, hidden, or that nobody has said
 * anything about get their own words, so the sentence names them as the
 * exception unless they share what it states. When the tools disagree in a
 * way one clause can't say, it gives the counts rather than a summary.
 */
export function whySentence(server: string, tools: ToolProtection[], ctx: WhyContext): string {
  const off = tools.filter((t) => groupOf(t) === "off");
  const on = tools.filter((t) => groupOf(t) !== "off");
  const held = on.filter((t) => ctx.withheld?.has(t.name));
  const shown = on.filter((t) => !ctx.withheld?.has(t.name));
  const hidden = shown.filter((t) => t.hiddenByPolicy);
  const unsure = shown.filter((t) => !t.hiddenByPolicy && groupOf(t) === "unsure");
  const core = shown.filter((t) => !t.hiddenByPolicy && groupOf(t) !== "unsure");
  const st = (t: ToolProtection) => stateOf(t, ctx);
  const cap = (pre: string, word: string) => (pre ? word : word[0]!.toUpperCase() + word.slice(1));

  if (core.length === 0 && unsure.length === 0) {
    if (hidden.length === 0 && held.length === 0) return `Every tool from ${server} is turned off.`;
    if (off.length === 0 && held.length === 0)
      return `Every tool from ${server} is hidden, because their descriptions carried hidden instructions.`;
    return `Nothing from ${server} can run: its tools are turned off, hidden or held back.`;
  }

  // Watching applies nothing but the off switch, and hidden tools stay out of the list.
  if (ctx.observe) {
    const pre = apart(off.length, hidden.length, 0, held.length);
    return `${pre}${cap(pre, "everything")} from ${server} runs for now, because your toolbox is only watching.`;
  }

  if (core.length === 0) {
    const pre = apart(off.length, hidden.length, 0, held.length);
    const u = uniform(unsure.map(st));
    const tail = u === "allow" || u === "approve" || u === "deny" || u === "never" ? soThey(u, false) : null;
    return `${pre}${cap(pre, "we're")} not sure what ${server}'s tools do${tail ?? " yet"}.`;
  }

  const ss = core.map(st);
  const u = uniform(ss);
  /** The tools we're not sure about that don't share the state the sentence states. */
  const unsureExcept = (ok: (s: ToolState) => boolean) => unsure.filter((t) => !ok(st(t))).length;

  // Nothing gets through. Turned-off and hidden tools agree with that.
  if (ss.every((s) => s === "deny" || s === "never")) {
    const pre = apart(0, 0, unsureExcept((s) => STOPPED.has(s)));
    if (u === "deny") return `${pre}${cap(pre, "everything")} from ${server} is blocked${because(core, ctx.stance)}.`;
    if (u === "never")
      return `${pre}${cap(pre, "everything")} from ${server} would ask you first, but approvals are switched off, so none of it can run.`;
    return `${pre}${cap(pre, "nothing")} from ${server} can run: ${mixedList(core, ctx)}.`;
  }

  // The stances that let tools look and treat changes differently.
  const reads = core.filter((t) => groupOf(t) === "read");
  const changes = core.filter((t) => groupOf(t) !== "read");
  const readState = uniform(reads.map(st));
  const changeState = uniform(changes.map(st));
  const readPart =
    readState === "allow"
      ? "can look at things freely"
      : readState === "limited"
        ? `can look at things within limits you set (${outside(reads)})`
        : null;
  const changePart =
    changes.length === 0
      ? ""
      : changeState === "approve"
        ? "; anything that changes something asks you first"
        : changeState === "granted"
          ? "; anything that changes something asks you first, apart from calls you pre-approved"
          : changeState === "granted-only"
            ? "; anything that changes something runs only if you pre-approved it, because approvals are switched off"
          : changeState === "deny"
            ? "; anything that changes something is blocked"
            : changeState === "never"
              ? "; anything that changes something can never run, because approvals are switched off"
              : null;
  if (reads.length > 0 && readPart && changePart !== null) {
    return `${apart(off.length, hidden.length, unsure.length, held.length)}${server} ${readPart}${changePart}.`;
  }

  if (u === "allow" || u === "approve") {
    const pre = apart(off.length, hidden.length, unsureExcept((s) => s === u), held.length);
    const what = u === "allow" ? "runs freely, without asking you" : "asks you first";
    return `${pre}${cap(pre, "everything")} from ${server} ${what}${because(core, ctx.stance)}.`;
  }
  if (u === "limited") {
    const pre = apart(off.length, hidden.length, unsure.length, held.length);
    return `${pre}${cap(pre, "everything")} from ${server} runs freely within limits you set; ${outside(core)}.`;
  }
  if (u === "granted") {
    const pre = apart(off.length, hidden.length, unsure.length, held.length);
    return `${pre}${cap(pre, "everything")} from ${server} asks you first, apart from calls you pre-approved.`;
  }
  if (u === "granted-only") {
    const pre = apart(off.length, hidden.length, unsure.length, held.length);
    return `${pre}${cap(pre, "everything")} from ${server} runs only calls you pre-approved, because approvals are switched off.`;
  }

  const pre = apart(off.length, hidden.length, unsure.length, held.length);
  return `${pre}${server}'s tools are mixed: ${mixedList(core, ctx)}.`;
}

/* ------------------------------------------------------------- the view */

/** Whether a tool matches the search box: its plain name, its code name or its description. */
export function matchesSearch(tool: ToolProtection, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${toolWords(tool.name).label} ${tool.name} ${tool.description}`.toLowerCase().includes(q);
}

export interface SimpleGroup {
  key: GroupKey;
  label: string;
  count: string;
  status: string;
  flags: ToolFlag[];
  /** A flag serious enough that the group opens by itself. */
  urgent: boolean;
  tools: ToolProtection[];
}

export interface SimpleServer {
  /** The server's id, as the tool names and settings use it. */
  name: string;
  /** The server's name as a person reads it ("GitHub"), for the heading and the sentence. */
  label: string;
  /** Empty for a configured server that hasn't listed any tools. */
  why: string;
  groups: SimpleGroup[];
}

/**
 * The whole simple view: one entry per server that has a matching tool, plus,
 * when nobody is searching, the configured servers that listed none.
 *
 * The why sentence is worked out from all of a server's tools, whatever the
 * search says, because it describes the server; the groups and their counts
 * describe what the search found.
 */
export function simpleView(
  tools: ToolProtection[],
  query: string,
  ctx: WhyContext,
  configured: readonly string[] = [],
  changed: ReadonlySet<string> = new Set(),
  nameOf: (id: string) => string = (id) => serverName(id)
): SimpleServer[] {
  const searching = query.trim() !== "";
  const names = new Set(tools.map((t) => t.upstream));
  if (!searching) for (const c of configured) names.add(c);
  return [...names]
    .sort((a, b) => a.localeCompare(b))
    .flatMap((name) => {
      const all = tools.filter((t) => t.upstream === name);
      const label = nameOf(name);
      if (all.length === 0) return [{ name, label, why: "", groups: [] }];
      const found = all.filter((t) => matchesSearch(t, query)).sort((a, b) => a.name.localeCompare(b.name));
      if (found.length === 0) return [];
      const groups = groupTools(found).map((g) => {
        const flags = groupFlags(g.tools, changed);
        return {
          key: g.key,
          label: GROUP_LABEL[g.key],
          count: countWords(g.tools.length),
          status: groupStatus(g.key, g.tools, ctx),
          flags,
          urgent: flags.some((f) => f.tone === "bad"),
          tools: g.tools
        };
      });
      return [{ name, label, why: whySentence(label, all, ctx), groups }];
    });
}
