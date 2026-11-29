import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Document, isMap, isScalar, isSeq, parseDocument, YAMLMap, YAMLSeq } from "yaml";
import { z } from "zod";
import { parseArgPath } from "./argpath.js";
import { canonicalJson } from "./canonical.js";
import { classifyByName } from "./classify-name.js";
import { decide, type Decision } from "./decide.js";
import { globMatch } from "./glob.js";
import {
  ArgConstraintSchema,
  DecisionKindSchema,
  EffectSchema,
  expandPath,
  parsePolicy,
  PostureSchema,
  RuleSchema,
  type ArgConstraint,
  type DecisionKind,
  type Effect,
  type Policy,
  type Rule
} from "./policy.js";
import { policyDigest } from "./runtime-state.js";

/**
 * The per-tool rule a reviewer writes from the console or the CLI: what one
 * tool is, what happens when it is called, and the bounds that qualify it.
 *
 * Why this exists. The product's defaults are good — reads run, writes wait for
 * a human, deletes and unclassified tools are refused — but they were only ever
 * defaults, with no way to depart from them short of hand-writing YAML, and the
 * console said so next to every refused tool. Hand-writing has a trap too: a
 * rule matching an unclassified tool with a `decision` and no `effect` changes
 * nothing, because `resolveEffect` reads the matching rule's own `effect` and
 * `decide()`'s unclassified branch returns before any rule is consulted.
 *
 * Why it writes the *file* rather than rows in the approvals database. The
 * exposure switch is allowed to live in that database because it can only
 * subtract: "off, for this one tool" is the only state it stores. This is
 * additive — it is what makes a refused call reachable — so that argument does
 * not carry. And `policy.yaml` is the artifact the product tells people to
 * review in git; a second, hidden store would mean the Policy page, `hmcp
 * policy` and `git diff` no longer describe what is enforced. The reload
 * machinery adopts a written rule within about a second, fails closed on a
 * half-written file, and audits every outcome.
 *
 * ## What this is forbidden to do
 *
 * Enforced here and checked per write by `assertOnlyOwnRuleChanged` and
 * `assertOnlyRulesChanged`, not promised in prose:
 *
 * - it adds, rewrites or removes exactly **one** rule, the one whose id is
 *   `console-<tool>` and whose `match` is the literal `<tool>`. Such a rule is
 *   by construction about one tool, so writing it cannot change another tool's
 *   verdict — which `assertNoCollateralChange` then proves against the live
 *   tool list rather than assuming;
 * - every other rule keeps its value **and its position**. An update never
 *   reorders; if a human has inserted a rule above ours that also matches the
 *   tool, the update is refused rather than quietly moved up;
 * - the reserved id is not a licence. A rule sitting at `console-<tool>` is
 *   rewritten only if it is also *shaped* like one of ours — see `ownsRule`.
 *   Anything else is refused, naming the field, so a hand-edited rule is
 *   neither clobbered nor silently ignored;
 * - nothing outside `rules` changes, except `defaults.on_unclassified` through
 *   its own function below. That is checked structurally rather than by a
 *   denylist of `egress`/`tenant`/`audit`/`approvals`/`tool_budget`, so it
 *   cannot go stale when `PolicySchema` grows a field;
 * - `pattern` and `coerce` are never written. See `REFUSED_CONSTRAINTS`;
 * - a policy inlined in `gateway.yaml` is refused: that file configures child
 *   processes and transports an edit cannot touch and no reload can adopt.
 *
 * ## What it *can* do, said plainly
 *
 * This can widen a permission. A refused `delete_*` tool can be made to run
 * unasked. What stands in the way is not a refusal but visibility: the change
 * is previewed against the real `decide()` first, lands as a readable line in
 * a reviewed file, carries the actor and the overridden rule's own words in
 * the audit log, and trips HMCP001 on the console's own Findings page the
 * moment it leaves a write or destructive tool reachable. A deployment that
 * does not want that sets `policy_overrides: false` and keeps the narrow,
 * classify-only behaviour.
 */

/** A per-tool rule was written. */
export const TOOL_RULE_SET = "policy.tool-rule.set";
/** An existing per-tool rule was rewritten. */
export const TOOL_RULE_UPDATE = "policy.tool-rule.update";
/** A per-tool rule was removed, handing the tool back to the rest of the policy. */
export const TOOL_RULE_CLEAR = "policy.tool-rule.clear";
/**
 * A write this module refused.
 *
 * Wired up, unlike its predecessor, which was exported and never emitted. A
 * refused attempt to override a human's refusal is precisely the record a
 * security log should carry; without it that attempt is a 422 and nothing else.
 */
export const TOOL_RULE_REFUSED = "policy.tool-rule.refused";
/** A change to `defaults.on_unclassified`. */
export const UNCLASSIFIED_POSTURE_RULE = "policy.unclassified-posture";

/** The id prefix this module reserves. */
const RULE_PREFIX = "console-";

/**
 * Metacharacters `globToRegExp` reads. A tool whose name contains one cannot be
 * written as a literal `match`, because the rule would match a *set* of names —
 * possibly including names that do not exist yet.
 */
const GLOB_METACHARACTERS = ["*", "?", "{", "}", ","];

/**
 * Constraints this writer will not author, whatever asks it to.
 *
 * `pattern` is the one that matters. `checkConstraint` builds `new
 * RegExp(c.pattern)` and runs it **on every call to the tool**, inside
 * `decide()`, which is synchronous and on the hot path. An unparseable pattern
 * already fails closed; one that backtracks catastrophically does not. Letting
 * a regex be typed into a browser form and installed into the enforcement path
 * is a denial-of-service surface that "edit it in git" previously covered, and
 * no confirmation checkbox substitutes for review there. If it is wanted later
 * it needs a linear-time matcher or a complexity budget, which is its own job.
 *
 * `coerce` exists to accept a non-number as a number; it is the opposite of a
 * bound and cannot be a checkbox. `required` collides with `optional` — the
 * policy loader rejects a rule carrying both — and is a presence assertion
 * rather than a bound.
 *
 * A rule that *already* carries one of these is carried over untouched and
 * reported read-only. Refusing to author one must never become quietly
 * dropping one, which is the same failure as not carrying bounds at all.
 */
const REFUSED_CONSTRAINTS = ["pattern", "coerce", "required"] as const;

/**
 * How a *rule* is serialised. Never the whole document — see `spliceRule`.
 *
 * `lineWidth: 0` disables folding, so a long reason is one line rather than
 * wrapped at some column nobody chose.
 */
const TO_STRING = { lineWidth: 0 } as const;

/** Caps, so a rule stays something a person can read in a diff. */
const MAX_ARG_PATHS = 32;
const MAX_PATH_LENGTH = 200;
const MAX_ENUM_MEMBERS = 64;

/** The plain-language choices, so the file's comment says what was picked. */
export const EFFECT_PROSE: Record<Effect, string> = {
  read: "it only reads or looks things up",
  write: "it changes or creates something",
  destructive: "it deletes or removes something"
};

export const DECISION_PROSE: Record<DecisionKind, string> = {
  allow: "run it without asking",
  approve: "ask a human first, every time",
  deny: "never allow it"
};

/**
 * Confirmations the caller states it obtained.
 *
 * Part of the draft rather than a route flag, so the console and the CLI cannot
 * diverge on which are required, and so the audit record can say which were
 * given and what the person was shown when they gave them.
 */
export interface Acknowledged {
  /** The id of the human-authored rule whose refusal or hold is being overridden. */
  readonly overrideDeny?: string | undefined;
  /** Bounds that govern this tool today are being dropped on purpose. */
  readonly dropBounds?: boolean | undefined;
  /** A destructive tool is being allowed to run with nobody asked. */
  readonly destructiveAllow?: boolean | undefined;
}

export interface ToolRuleDraft {
  /** The exact, literal tool name. Never a pattern. */
  readonly tool: string;
  readonly effect: Effect;
  readonly decision: DecisionKind;
  /**
   * Argument bounds for this rule.
   *
   * **`undefined` means "carry whatever governs this tool today".** That
   * default is the single most important line in this file. `decide()` takes
   * the effect, the decision *and* the bounds from one rule — the first whose
   * glob matches — so a per-tool rule placed above a bounding rule silently
   * unbounds the tool unless its bounds come along. A caller that does not
   * mention bounds must get the safe outcome.
   *
   * An explicit `{}` means "no bounds", which is a real choice and requires
   * `acknowledged.dropBounds` when bounds exist to drop.
   */
  readonly args?: Record<string, ArgConstraint> | undefined;
  /** `undefined` carries the governing rule's value, as with `args`. */
  readonly on_violation?: "deny" | "approve" | undefined;
  /** `undefined` carries the governing rule's value, as with `args`. */
  readonly unknown_args?: "allow" | "deny" | "approve" | undefined;
  /**
   * Free text on the rule.
   *
   * Note this reaches the *model*: `decide()` returns `rule.reason` as the
   * decision's reason and sets no `agentReason`, so a refusal hands this
   * string to the caller. True of hand-written rules too, and not changed
   * here — but anything presenting this field must say so rather than calling
   * it an audit-log note.
   */
  readonly reason?: string | undefined;
  readonly actor: string;
  /** Where the rule was set from, for the comment above it. Defaults to the console. */
  readonly via?: string | undefined;
  readonly acknowledged?: Acknowledged | undefined;
}

const AcknowledgedSchema = z
  .object({
    overrideDeny: z.string().max(200).optional(),
    dropBounds: z.boolean().optional(),
    destructiveAllow: z.boolean().optional()
  })
  .strict();

export const ToolRuleDraftSchema = z
  .object({
    tool: z.string().min(1).max(200),
    effect: EffectSchema,
    decision: DecisionKindSchema,
    args: z.record(z.string(), ArgConstraintSchema).optional(),
    on_violation: DecisionKindSchema.exclude(["allow"]).optional(),
    unknown_args: z.enum(["allow", "deny", "approve"]).optional(),
    reason: z.string().max(500).optional(),
    actor: z.string().min(1).max(200),
    /** Where the rule was set from, for the comment above it. Defaults to the console. */
    via: z.string().min(1).max(100).optional(),
    acknowledged: AcknowledgedSchema.optional()
  })
  .strict();

export class PolicyWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyWriteError";
  }
}

export function parseToolRuleDraft(input: unknown): ToolRuleDraft {
  const result = ToolRuleDraftSchema.safeParse(input);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new PolicyWriteError(`invalid rule: ${detail}`);
  }
  const draft = result.data;

  for (const ch of GLOB_METACHARACTERS) {
    if (draft.tool.includes(ch)) {
      throw new PolicyWriteError(
        `"${draft.tool}" contains ${JSON.stringify(ch)}, which policy reads as a glob — ` +
          `a rule written from here must name exactly one tool, so this one has to be written by hand`
      );
    }
  }

  const paths = Object.keys(draft.args ?? {});
  if (paths.length > MAX_ARG_PATHS) {
    throw new PolicyWriteError(
      `a rule written from here bounds at most ${MAX_ARG_PATHS} arguments; this one bounds ${paths.length}. ` +
        `A rule nobody can read in a diff is not reviewable, which is the reason for writing to the file at all.`
    );
  }
  for (const path of paths) {
    if (path.length > MAX_PATH_LENGTH) {
      throw new PolicyWriteError(`the argument path "${path.slice(0, 40)}…" is longer than ${MAX_PATH_LENGTH} characters`);
    }
    /*
     * Refused here rather than at load. `PolicySchema.superRefine` would catch
     * it too, but its message names a rule index in a file instead of the box
     * the person typed into — and an unwritable bound reads as protection while
     * providing none.
     */
    // `parseArgPath` reports rather than throws; reading it as a throwing call
    // is how an unwritable bound reaches the file and reads as protection.
    const parsed = parseArgPath(path);
    if (!parsed.ok) throw new PolicyWriteError(`"${path}" is not an argument path: ${parsed.error}`);
    const constraint = draft.args![path]! as Record<string, unknown>;
    for (const banned of REFUSED_CONSTRAINTS) {
      if (constraint[banned] !== undefined) {
        throw new PolicyWriteError(refusedConstraintReason(banned, path));
      }
    }
    if (Array.isArray(constraint["enum"]) && constraint["enum"].length > MAX_ENUM_MEMBERS) {
      throw new PolicyWriteError(`"${path}" lists more than ${MAX_ENUM_MEMBERS} allowed values`);
    }
  }
  return draft;
}

function refusedConstraintReason(name: (typeof REFUSED_CONSTRAINTS)[number], path: string): string {
  if (name === "pattern") {
    return (
      `a rule written from here cannot set a regular expression on "${path}". Policy runs the pattern on ` +
      `every call to the tool, inside the synchronous decision, so a pattern that backtracks badly would ` +
      `slow or stall every call — which is a thing to review in git rather than to type into a form.`
    );
  }
  if (name === "coerce") {
    return (
      `a rule written from here cannot set "coerce" on "${path}". It makes a bound accept a value that is ` +
      `not a number by converting it, which is the opposite of what a bound is for.`
    );
  }
  return (
    `a rule written from here cannot set "required" on "${path}". Use "absence is fine" (optional) to say ` +
    `a bound tolerates the argument being missing; the two cannot both be set and policy rejects a file ` +
    `that does.`
  );
}

/** The rule id for one tool. Stable, so a second change rewrites rather than duplicating. */
export function ruleIdFor(tool: string): string {
  return `${RULE_PREFIX}${tool}`;
}

/**
 * Whether this module may rewrite or remove the rule sitting at our reserved id.
 *
 * The id alone is forgeable — a person can type `console-notes__delete` by hand
 * — so the id is not the authority. What makes a rewrite safe is a *shape*
 * check: the rule must name exactly this one tool literally, and must carry
 * only fields and values this writer can itself emit. The round trip is the
 * test, rather than a field list, so it cannot drift from what the writer
 * actually produces.
 *
 * The point is not to detect a forgery. It is to make the failure safe: a rule
 * at our id that we did not shape is neither clobbered nor silently ignored —
 * `writeToolRule` refuses and names the field, and a human who meant to own it
 * can rename it.
 */
export function ownsRule(rule: Rule, tool: string): { ok: true } | { ok: false; why: string } {
  if (rule.id !== ruleIdFor(tool)) return { ok: false, why: `its id is "${rule.id}"` };
  if (rule.match !== tool) {
    return { ok: false, why: `it matches "${rule.match}" rather than this tool's name exactly` };
  }
  if (rule.effect === undefined) return { ok: false, why: "it carries no effect" };
  for (const [path, constraint] of Object.entries(rule.args ?? {})) {
    for (const banned of REFUSED_CONSTRAINTS) {
      if ((constraint as Record<string, unknown>)[banned] !== undefined) {
        return { ok: false, why: `it sets "${banned}" on "${path}", which this console never writes` };
      }
    }
  }
  return { ok: true };
}

/** Our rule for this tool, if there is one at all (conformant or not). */
function ruleAtOurId(policy: Policy, tool: string): Rule | undefined {
  return policy.rules.find((r) => r.id === ruleIdFor(tool));
}

/**
 * The rule that decides this tool when ours is not there — whose bounds must be
 * carried, and above which the new rule is placed.
 */
function governingRule(policy: Policy, tool: string): Rule | undefined {
  return policy.rules.find((r) => r.id !== ruleIdFor(tool) && globMatch(r.match, tool));
}

function resolveDraft(policy: Policy, draft: ToolRuleDraft): { rule: Rule; carriedFrom: string | null } {
  const governing = governingRule(policy, draft.tool);
  const carry = governing !== undefined && draft.args === undefined;
  const args = draft.args ?? (carry ? governing.args : undefined);
  const onViolation = draft.on_violation ?? (carry ? governing.on_violation : undefined);
  const bounded = args !== undefined && Object.keys(args).length > 0;
  /*
   * Our own rule, when there is one, decides the tool today: it sits above any
   * pattern rule. So an edit that says nothing about the rest keeps what it
   * says, rather than taking a pattern rule's value and quietly letting more
   * through. Unless this edit leaves its limits behind, whether the draft sent
   * `args: {}` or no `args` at all: "block the rest" with no limits would
   * refuse every call that has any input, so the default below applies and
   * the drop-limits confirmation asks about it. A rule of ours with no limits
   * that lets everything through chose nothing, so it doesn't count either.
   */
  const own = ruleAtOurId(policy, draft.tool);
  const ownLimited = Object.keys(own?.args ?? {}).length > 0;
  const ownChose = own !== undefined && (ownLimited || own.unknown_args !== "allow");
  const removesLast = ownLimited && !bounded;
  const unknownArgs =
    draft.unknown_args ??
    (ownChose && !removesLast ? own.unknown_args : undefined) ??
    (carry ? governing.unknown_args : undefined);

  const rule: Rule = {
    id: ruleIdFor(draft.tool),
    match: draft.tool,
    effect: draft.effect,
    decision: draft.decision,
    on_violation: onViolation ?? "deny",
    /*
     * Unsaid, an input no limit mentions is treated like a call outside the
     * limits — but only when there are limits. Someone who limits `amount`
     * means "only calls like this", and letting `force: true` through
     * unchecked would protect less than the rule reads. With no limits every
     * input is unmentioned, so the same default would refuse every call that
     * has one; there it stays `allow`. Not the schema's default, which stays
     * `allow` so no existing policy changes behaviour on upgrade.
     */
    unknown_args: unknownArgs ?? (bounded ? (onViolation ?? "deny") : "allow"),
    ...(args && Object.keys(args).length > 0 ? { args } : {}),
    ...(draft.reason ? { reason: draft.reason } : {})
  };
  const carriedFrom = carry && hasBounds(governing) ? governing.id : null;
  return { rule, carriedFrom };
}

function hasBounds(rule: Rule | undefined): boolean {
  if (!rule) return false;
  return Object.keys(rule.args ?? {}).length > 0 || rule.unknown_args !== "allow";
}

/**
 * The required inputs a rule would catch on every call.
 *
 * With `unknown_args` at deny or approve, an input no bound mentions is
 * caught — and a required one is sent by every call, so bounding `amount` on
 * pay(to*, amount) blocks every call over `to`. The preview's verdict skips
 * bounds and cannot show this, so whoever writes the rule is told by name.
 * A bound anywhere under an input (`items[].qty`) reaches it, so that input
 * is not caught on every call; only one no bound touches at all is listed.
 */
export function requiredInputsCaught(inputSchema: unknown, rule: Rule): string[] {
  if (rule.unknown_args === "allow") return [];
  const schema = typeof inputSchema === "object" && inputSchema !== null ? (inputSchema as Record<string, unknown>) : {};
  const required = Array.isArray(schema["required"]) ? schema["required"].filter((r): r is string => typeof r === "string") : [];
  const reached = new Set<string>();
  for (const spec of Object.keys(rule.args ?? {})) {
    const parsed = parseArgPath(spec);
    const first = parsed.ok ? parsed.segments[0] : undefined;
    if (first?.kind === "key") reached.add(first.name);
  }
  return required.filter((name) => !reached.has(name));
}

/** The rule a draft becomes, with anything it left unsaid carried from the policy. */
export function ruleFor(policy: Policy, draft: ToolRuleDraft): Rule {
  return resolveDraft(policy, draft).rule;
}

/**
 * What a rule's bounds do to a call, said separately from the verdict.
 *
 * This exists because of a trap in the preview. `decide({argsUnknown: true})`
 * deliberately skips `boundsVerdict` — it is asking what a tool's *posture* is,
 * not what happens to a call carrying no arguments. So for a rule with
 * `on_violation: approve`, the verdict is `allow` and that is a true statement
 * about the tool and a false one about any real call. A preview that printed
 * only the verdict would tell someone their bounded tool "runs" when half its
 * calls are held. The dialog builds its sentence from both.
 */
export interface BoundsView {
  readonly paths: readonly string[];
  readonly constraints: Record<string, ArgConstraint>;
  readonly onViolation: "deny" | "approve";
  readonly unknownArgs: "allow" | "deny" | "approve";
}

export function boundsOf(rule: Rule | undefined): BoundsView | null {
  if (!rule) return null;
  const paths = Object.keys(rule.args ?? {});
  if (paths.length === 0 && rule.unknown_args === "allow") return null;
  return {
    paths,
    constraints: rule.args ?? {},
    onViolation: rule.on_violation,
    unknownArgs: rule.unknown_args
  };
}

export interface ToolRulePreview {
  readonly policy: Policy;
  readonly rule: Rule;
  /** Where in `rules` it lands. The write uses this same number. */
  readonly index: number;
  /** The verdict afterwards — about the tool's posture; see `bounds`. */
  readonly verdict: Decision;
  /** The verdict now. */
  readonly current: Decision;
  /** What the rule's bounds will do to a real call. Null when it has none. */
  readonly bounds: BoundsView | null;
  /** What bounds do to a real call today. */
  readonly currentBounds: BoundsView | null;
  /** The existing rule at our id, when this rewrites rather than adds. */
  readonly replaces: Rule | null;
  /** The rule that decides the tool today. */
  readonly governedBy: string | null;
  /** Whether a person wrote that rule, as against this console. */
  readonly governedByConsole: boolean;
  /** The rule the bounds were copied from, when carried rather than chosen. */
  readonly carriedFrom: string | null;
  /** Bounds that exist today and would be gone. Requires `acknowledged.dropBounds`. */
  readonly dropsBounds: string | null;
  /** A rule no served tool will reach any more once this lands. */
  readonly strandedRule: string | null;
  /** Set when the chosen effect contradicts what the tool's own name says. */
  readonly nameContradiction: string | null;
  /** The exposure switch refuses this before any rule is weighed. */
  readonly overridden: string | null;
  /** A human-written refusal or hold being reversed, with their own words. */
  readonly overriddenReason: { readonly ruleId: string; readonly decision: DecisionKind; readonly reason: string } | null;
  /** True when this makes the tool reachable in a way it was not. */
  readonly loosens: boolean;
}

const RANK: Record<DecisionKind, number> = { deny: 0, approve: 1, allow: 2 };

/**
 * Where the rule goes so it actually takes effect.
 *
 * Rules are first-match-wins, so appending at the end lands it behind any
 * earlier glob that also matches — `"*__{create,update}_*"` is in the shipped
 * example and matches plenty — and a rule never consulted is the same silent
 * no-op as a rule with no `effect`. So it goes immediately *above* the first
 * other rule that matches, and at the end when nothing does. This only ever
 * moves our own rule; no existing rule changes position relative to another.
 */
function placement(policy: Policy, tool: string): number {
  const at = policy.rules.findIndex((r) => r.id !== ruleIdFor(tool) && globMatch(r.match, tool));
  return at === -1 ? policy.rules.length : at;
}

export function previewToolRule(args: {
  policy: Policy;
  draft: ToolRuleDraft;
  /** Whether the console's exposure switch has this tool switched off. */
  disabled?: boolean | undefined;
  /** Every tool a live gateway serves, for the stranded-rule note. */
  liveTools?: readonly string[] | undefined;
}): ToolRulePreview {
  const { policy, draft } = args;
  const { rule, carriedFrom } = resolveDraft(policy, draft);
  const existing = ruleAtOurId(policy, draft.tool) ?? null;
  const governing = governingRule(policy, draft.tool);

  const without = policy.rules.filter((r) => r.id !== ruleIdFor(draft.tool));
  const index = existing
    ? policy.rules.indexOf(existing)
    : placement({ ...policy, rules: without }, draft.tool);
  const rules = [...without];
  rules.splice(Math.min(index, rules.length), 0, rule);
  const candidate: Policy = { ...policy, rules };

  const ask = (p: Policy) => decide({ tool: draft.tool, policy: p, argsUnknown: true, disabled: args.disabled });
  const current = ask(policy);
  const verdict = ask(candidate);

  /*
   * A rule that no served tool reaches any more once ours sits above it.
   * Deliberately not called "never fires": a tool that appears tomorrow and
   * matches that glob but not our literal name would still reach it.
   */
  const live = args.liveTools ?? [];
  const strandedRule =
    governing && live.length > 0 && !live.some((t) => t !== draft.tool && globMatch(governing.match, t))
      ? governing.id
      : null;

  const named = classifyByName(draft.tool);
  const nameContradiction =
    named && named !== draft.effect
      ? `this tool's name reads as ${named}, not ${draft.effect}. The gateway refuses to let an upstream's ` +
        `own hint contradict its name for exactly this reason; a person may, but it is worth being sure.`
      : null;

  // Ours, when it exists, is what limits the tool today: it sits above the pattern rule.
  const today = existing ?? governing;
  const currentBounds = boundsOf(today ?? undefined);
  const nextBounds = boundsOf(rule);
  const dropsBounds = currentBounds && !nextBounds ? (today?.id ?? null) : null;
  /*
   * The verdict ignores limits, so it can't see "anything else the tool is
   * sent" going from blocked or held to let through. That lets more through
   * all the same, and is said as loosening.
   */
  const restLoosens = today !== undefined && UNKNOWN_ARGS_RANK[rule.unknown_args] > UNKNOWN_ARGS_RANK[today.unknown_args];

  return {
    policy: candidate,
    rule,
    index,
    verdict,
    current,
    bounds: nextBounds,
    currentBounds,
    replaces: existing,
    governedBy: governing?.id ?? null,
    governedByConsole: governing?.id.startsWith(RULE_PREFIX) ?? false,
    carriedFrom,
    dropsBounds,
    strandedRule,
    nameContradiction,
    overridden: args.disabled
      ? `this tool is switched off, so it stays refused until it is switched back on — this decides what ` +
        `happens then`
      : null,
    overriddenReason:
      governing?.reason &&
      !governing.id.startsWith(RULE_PREFIX) &&
      RANK[draft.decision] > RANK[governing.decision]
        ? { ruleId: governing.id, decision: governing.decision, reason: governing.reason }
        : null,
    loosens: RANK[verdict.kind] > RANK[current.kind] || restLoosens
  };
}

export interface ToolRuleClearPreview {
  readonly policy: Policy;
  readonly removed: Rule;
  readonly verdict: Decision;
  readonly current: Decision;
  /**
   * True when removing the rule leaves the tool unclassified, and therefore
   * refused. "Revert to policy" sounds strictly safe and is not: if this rule
   * was the only thing classifying the tool, reverting breaks it.
   */
  readonly becomesUnclassified: boolean;
}

export function previewClearToolRule(args: {
  policy: Policy;
  tool: string;
  disabled?: boolean | undefined;
}): ToolRuleClearPreview | null {
  const removed = ruleAtOurId(args.policy, args.tool);
  if (!removed) return null;
  const candidate: Policy = {
    ...args.policy,
    rules: args.policy.rules.filter((r) => r.id !== ruleIdFor(args.tool))
  };
  const ask = (p: Policy) => decide({ tool: args.tool, policy: p, argsUnknown: true, disabled: args.disabled });
  const verdict = ask(candidate);
  return {
    policy: candidate,
    removed,
    verdict,
    current: ask(args.policy),
    becomesUnclassified: verdict.ruleId === "defaults.on_unclassified"
  };
}

export interface ToolRuleRefusal {
  readonly kind: "refused";
  readonly why: string;
  /** Set when the refusal is one a confirmation would lift, for the caller to offer. */
  readonly needs?: keyof Acknowledged | undefined;
}

export type ToolRuleWrite =
  | {
      readonly kind: "written";
      readonly rule: Rule | null;
      readonly action: "set" | "update" | "cleared";
      readonly previous: Rule | null;
      readonly digest: string;
      readonly previousDigest: string;
      readonly preview: ToolRulePreview | null;
    }
  | ToolRuleRefusal
  | { readonly kind: "stale"; readonly expected: string; readonly actual: string; readonly why: string };

export interface ToolRuleWriteOptions {
  readonly policyPath: string;
  readonly draft: ToolRuleDraft;
  readonly expectedDigest: string;
  /** Whether a live gateway reports serving this tool. */
  readonly knownToLiveSurface: boolean;
  /** Every tool that gateway serves, for the collateral-change proof. */
  readonly liveTools?: readonly string[] | undefined;
  /** `false` where `policy_writes` is off. */
  readonly writesAllowed?: boolean | undefined;
  /**
   * `false` where `policy_overrides` is off: the console may then still
   * classify a tool nothing classified, but not reverse a decision.
   */
  readonly overridesAllowed?: boolean | undefined;
  readonly now?: Date | undefined;
}

export function writeToolRule(options: ToolRuleWriteOptions): ToolRuleWrite {
  const { draft } = options;

  if (options.writesAllowed === false) return refusedByConfig();
  if (!options.knownToLiveSurface) {
    return {
      kind: "refused",
      why:
        `no running gateway is serving a tool called "${draft.tool}". A rule naming a tool nobody serves ` +
        `reads as a decision and governs nothing, so it is not written.`
    };
  }

  const read = readPolicyFile(options.policyPath, options.expectedDigest);
  if ("kind" in read) return read;
  const { text, before, actual } = read;

  const existing = ruleAtOurId(before, draft.tool);
  if (existing) {
    const owned = ownsRule(existing, draft.tool);
    if (!owned.ok) {
      return {
        kind: "refused",
        why:
          `the rule "${existing.id}" in this policy is not one this console wrote — ${owned.why}. ` +
          `It is left alone rather than rewritten. Rename it if you meant the console to own it.`
      };
    }
  }

  const preview = previewToolRule({ policy: before, draft, liveTools: options.liveTools });

  /*
   * An update must never reorder. If a human has inserted a rule above ours
   * that also matches, moving ours up would reorder their rules; leaving it
   * where it is would mean the change does not take effect. Both are wrong, so
   * this refuses and says which rule is in the way.
   */
  if (existing) {
    const governingIndex = before.rules.findIndex(
      (r) => r.id !== ruleIdFor(draft.tool) && globMatch(r.match, draft.tool)
    );
    if (governingIndex !== -1 && governingIndex < before.rules.indexOf(existing)) {
      return {
        kind: "refused",
        why:
          `rule "${before.rules[governingIndex]!.id}" was added above this tool's rule and is consulted ` +
          `first, so the change you previewed would not take effect. Moving the rule would reorder ` +
          `somebody else's, so this is left for an edit you review.`
      };
    }
  }

  const ack = draft.acknowledged ?? {};
  if (preview.dropsBounds && !ack.dropBounds) {
    return {
      kind: "refused",
      needs: "dropBounds",
      why:
        `"${preview.dropsBounds}" bounds this tool's arguments today, and this rule carries no bounds, so ` +
        `the call would become unbounded. That is a real choice and has to be a deliberate one.`
    };
  }
  if (preview.overriddenReason && !ack.overrideDeny) {
    return {
      kind: "refused",
      needs: "overrideDeny",
      why:
        `rule "${preview.overriddenReason.ruleId}" says ${preview.overriddenReason.decision} for this tool ` +
        `— "${preview.overriddenReason.reason}". Reversing a decision somebody wrote down has to be a ` +
        `deliberate act.`
    };
  }
  if (preview.overriddenReason && options.overridesAllowed === false) {
    return {
      kind: "refused",
      why:
        `this gateway has \`policy_overrides: false\`, so the console may classify a tool nothing ` +
        `classified but not reverse rule "${preview.overriddenReason.ruleId}". That is an edit you review.`
    };
  }
  if (draft.effect === "destructive" && draft.decision === "allow" && !ack.destructiveAllow) {
    return {
      kind: "refused",
      needs: "destructiveAllow",
      why:
        `this would let the model delete things with nobody asked. "Ask a human first" makes it just as ` +
        `reachable with a person on each call.`
    };
  }

  const edited = applyRule(text, preview, draft, options.now ?? new Date());
  if (!edited.ok) return { kind: "refused", why: edited.why };

  return commit({
    policyPath: options.policyPath,
    text: edited.text,
    before,
    actual,
    expect: { index: preview.index, rule: preview.rule },
    tool: draft.tool,
    action: existing ? "update" : "set",
    previous: existing ?? null,
    preview,
    liveTools: options.liveTools
  });
}

export function clearToolRule(options: {
  readonly policyPath: string;
  readonly tool: string;
  readonly expectedDigest: string;
  readonly liveTools?: readonly string[] | undefined;
  readonly writesAllowed?: boolean | undefined;
}): ToolRuleWrite {
  if (options.writesAllowed === false) return refusedByConfig();

  const read = readPolicyFile(options.policyPath, options.expectedDigest);
  if ("kind" in read) return read;
  const { text, before, actual } = read;

  const existing = ruleAtOurId(before, options.tool);
  if (!existing) {
    return { kind: "refused", why: `there is no rule "${ruleIdFor(options.tool)}" to remove` };
  }
  const owned = ownsRule(existing, options.tool);
  if (!owned.ok) {
    return {
      kind: "refused",
      why:
        `the rule "${existing.id}" is not one this console wrote — ${owned.why}. Removing it is an edit ` +
        `you review in git.`
    };
  }

  const index = before.rules.indexOf(existing);
  const removed = removeRule(text, options.tool);
  if (!removed.ok) return { kind: "refused", why: removed.why };

  return commit({
    policyPath: options.policyPath,
    text: removed.text,
    before,
    actual,
    expect: { index, rule: null },
    tool: options.tool,
    action: "cleared",
    previous: existing,
    preview: null,
    liveTools: options.liveTools
  });
}

function refusedByConfig(): ToolRuleRefusal {
  return {
    kind: "refused",
    why:
      "this gateway has `policy_writes: false` in its config, so policy may only change with a deployment. " +
      "The rule below can be added to policy.yaml by hand."
  };
}

function readPolicyFile(
  policyPath: string,
  expectedDigest: string
):
  | { text: string; before: Policy; actual: string }
  | ToolRuleRefusal
  | { kind: "stale"; expected: string; actual: string; why: string } {
  const full = expandPath(policyPath);
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch (err) {
    return { kind: "refused", why: `cannot read ${policyPath}: ${(err as Error).message}` };
  }

  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    return {
      kind: "refused",
      why: `${policyPath} is not valid YAML (${doc.errors[0]!.message}), so nothing is written to it`
    };
  }

  /*
   * Validated *before* the edit, so a file that was already broken is reported
   * as broken rather than having a correct rule added to it and then being
   * blamed on this write.
   */
  let before: Policy;
  try {
    before = parsePolicy(doc.toJS(), policyPath);
  } catch (err) {
    return {
      kind: "refused",
      why: `${policyPath} does not validate as a policy (${(err as Error).message}), so nothing is written to it`
    };
  }

  const actual = policyDigest(before);
  if (actual !== expectedDigest) {
    return {
      kind: "stale",
      expected: expectedDigest,
      actual,
      why:
        `${policyPath} has changed since it was read, so the outcome shown is not the outcome this would ` +
        `produce. Re-read it and choose again.`
    };
  }
  return { text, before, actual };
}

/**
 * Validate the result and put it on disk.
 *
 * The read-back is what makes a bug in the YAML editing a failed write rather
 * than a gateway reloading something nobody validated — and the reload would
 * adopt it within a second.
 */
function commit(args: {
  policyPath: string;
  text: string;
  before: Policy;
  actual: string;
  expect: { index: number; rule: Rule | null };
  tool: string;
  action: "set" | "update" | "cleared";
  previous: Rule | null;
  preview: ToolRulePreview | null;
  liveTools: readonly string[] | undefined;
}): ToolRuleWrite {
  let after: Policy;
  try {
    after = parsePolicy(parseDocument(args.text).toJS(), args.policyPath);
  } catch (err) {
    return {
      kind: "refused",
      why: `the change could not be made without producing an invalid policy (${(err as Error).message}); nothing was written`
    };
  }

  const violation =
    assertOnlyRulesChanged(args.before, after) ??
    assertOnlyOwnRuleChanged(args.before, after, args.tool, args.expect) ??
    assertNoCollateralChange(args.before, after, args.liveTools ?? [], args.tool);
  if (violation) return { kind: "refused", why: `${violation}; nothing was written` };

  writeAtomically(expandPath(args.policyPath), args.text);
  return {
    kind: "written",
    rule: args.expect.rule,
    action: args.action,
    previous: args.previous,
    digest: policyDigest(after),
    previousDigest: args.actual,
    preview: args.preview
  };
}

/**
 * Where each rule sits in the file, by line.
 *
 * The edit is a text splice rather than a re-serialisation of the parsed
 * document, and that is deliberate. Writing the document back out re-emits
 * every node from the AST, so it normalises things nobody asked it to touch:
 * `["a"]` becomes `[ "a" ]` or the reverse depending on one global option,
 * long lines fold, and a hand-written file comes back subtly different
 * throughout. A one-rule change then arrives as a diff touching lines nobody
 * edited — and "policy is something you review in git" stops being a real
 * answer the first time somebody opens that diff.
 *
 * Splicing lines keeps every byte this change does not concern byte-identical.
 * The parsed document stays the authority on what is there and on whether the
 * result validates; this only decides where.
 *
 * A comment block directly above a rule belongs to that rule and travels with
 * it. That is what makes removing our rule take our comment with it, and
 * inserting above somebody else's leave theirs where it was — both of which
 * the AST got wrong, because a comment before the first item of a sequence
 * attaches to the sequence rather than the item.
 */
interface RuleSpan {
  readonly id: string | undefined;
  /** First line of the rule, including any comment block directly above it. */
  readonly from: number;
  /** One past the last line of the rule. */
  readonly to: number;
}

interface RulesLayout {
  readonly lines: string[];
  readonly spans: RuleSpan[];
  /** Indent of the `- ` that starts each rule. */
  readonly indent: string;
  /** Where a rule appended to the end would go. */
  readonly end: number;
  /** The line holding the `rules:` key itself. */
  readonly keyAt: number;
}

/** `rules: []`, with or without a trailing comment: an empty list written on one line. */
const EMPTY_FLOW_RULES = /^(\s*)rules\s*:\s*\[\s*\]\s*(#.*)?$/;

function layoutRules(text: string): RulesLayout | { error: string } {
  const lines = text.split("\n");
  const keyAt = lines.findIndex((l) => /^\s*rules\s*:/.test(l));
  if (keyAt === -1) return { error: "the policy file has no `rules:` key to write into" };
  /*
   * An empty list has to be written `rules: []` -- YAML has no block form for
   * "nothing" -- and that is what a freshly generated policy contains. There
   * is nothing inside it to reformat, so it is opened into a block list here
   * and whatever is written goes under it. Without this the first rule could
   * never be written to a new policy at all.
   */
  const empty = EMPTY_FLOW_RULES.exec(lines[keyAt]!);
  if (empty) {
    lines[keyAt] = `${empty[1]}rules:${empty[2] ? ` ${empty[2]}` : ""}`;
  } else if (/^\s*rules\s*:\s*\[/.test(lines[keyAt]!)) {
    return {
      error:
        "this policy writes `rules` as a single-line list, which cannot be edited here without " +
        "reformatting the rest of it. Write the rules as a block list to set them from here."
    };
  }
  const keyIndent = lines[keyAt]!.match(/^\s*/)![0]!.length;

  let indent: string | null = null;
  const spans: RuleSpan[] = [];
  let pending: number | null = null;
  let current: { from: number; id: string | undefined } | null = null;

  const close = (to: number) => {
    if (current) spans.push({ id: current.id, from: current.from, to });
    current = null;
  };

  for (let i = keyAt + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trim().startsWith("#")) {
      // Blank and comment lines are claimed by whatever rule comes next.
      pending ??= i;
      continue;
    }
    const lineIndent = line.match(/^\s*/)![0]!.length;
    if (lineIndent <= keyIndent) {
      const stop = pending ?? i;
      close(stop);
      return { lines, spans, indent: indent ?? "  ", end: stop, keyAt };
    }
    const item = line.match(/^(\s*)-\s/);
    if (item && (indent === null || item[1]!.length === indent.length)) {
      indent ??= item[1]!;
      close(pending ?? i);
      current = { from: pending ?? i, id: undefined };
    }
    pending = null;
    /*
     * The rule's own `id:`, read only at the rule's own key depth — on the
     * `- ` line itself or indented one level under it. Without the depth
     * check a key called `id` nested inside `args:` could be read as the
     * rule's, and the rule would then be looked up under the wrong name:
     * an update would insert a duplicate instead of replacing. The
     * assertions downstream catch that and refuse, so it fails closed either
     * way — but failing closed on a valid file is still a bug.
     */
    if (current && current.id === undefined && indent !== null) {
      const own = `${indent}  `;
      const atItemLine = line.startsWith(`${indent}- `);
      if (atItemLine || line.startsWith(own)) {
        const body = atItemLine ? line.slice(indent.length + 2) : line.slice(own.length);
        if (!/^\s/.test(body)) {
          const id = body.match(/^id\s*:\s*(\S+)\s*$/);
          if (id) current = { from: current.from, id: id[1]!.replace(/^["']|["']$/g, "") };
        }
      }
    }
  }
  const stop = pending ?? lines.length;
  close(stop);
  return { lines, spans, indent: indent ?? "  ", end: stop, keyAt };
}

/** The rule as the lines that go into the file, comment and all. */
function ruleBlock(rule: Rule, comment: string, indent: string): string[] {
  const doc = new Document([ruleToPlain(rule)]);
  const body = doc.toString(TO_STRING).trimEnd().split("\n");
  return [...comment.split("\n").map((c) => `${indent}#${c}`), ...body.map((l) => `${indent}${l}`)];
}

function commentFor(preview: ToolRulePreview, draft: ToolRuleDraft, now: Date): string {
  return (
    // No name here: policy.yaml is meant to be safe to commit and share, and
    // the person's login name is in the audit log, where it belongs.
    ` Set ${draft.via ? `via ${draft.via}` : "from the console"} on ${now.toISOString().slice(0, 10)}:\n` +
    ` "${EFFECT_PROSE[draft.effect]}" → ${DECISION_PROSE[draft.decision]}.` +
    (preview.carriedFrom ? `\n Argument bounds copied from "${preview.carriedFrom}".` : "") +
    (preview.overriddenReason
      ? `\n Overrides "${preview.overriddenReason.ruleId}", which said ${preview.overriddenReason.decision}.`
      : "") +
    (preview.governedBy && !preview.replaces
      ? `\n Placed above "${preview.governedBy}", which also matches this name.`
      : "")
  );
}

/** Insert or rewrite our rule, leaving every other line of the file alone. */
function applyRule(
  text: string,
  preview: ToolRulePreview,
  draft: ToolRuleDraft,
  now: Date
): { ok: true; text: string } | { ok: false; why: string } {
  const layout = layoutRules(text);
  if ("error" in layout) return { ok: false, why: layout.error };

  const id = ruleIdFor(draft.tool);
  const block = ruleBlock(preview.rule, commentFor(preview, draft, now), layout.indent);
  const lines = [...layout.lines];

  const mine = layout.spans.findIndex((sp) => sp.id === id);
  if (mine !== -1) {
    const span = layout.spans[mine]!;
    lines.splice(span.from, span.to - span.from, ...block);
  } else {
    const at = preview.index < layout.spans.length ? layout.spans[preview.index]!.from : layout.end;
    lines.splice(at, 0, ...block);
  }
  return { ok: true, text: lines.join("\n") };
}

/**
 * Set `defaults.on_unclassified`, by line, for the same reason the rules are
 * spliced: a file people review should come back with one line changed.
 */
function setUnclassifiedLine(
  text: string,
  value: "deny" | "approve"
): { ok: true; text: string } | { ok: false; why: string } {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*on_unclassified\s*:/.test(l));
  if (at !== -1) {
    const indent = lines[at]!.match(/^\s*/)![0]!;
    // Keep whatever the author wrote after the value, which is usually a note
    // about why it is set that way.
    const trailing = lines[at]!.match(/#.*$/)?.[0];
    lines[at] = `${indent}on_unclassified: ${value}${trailing ? ` ${trailing}` : ""}`;
    return { ok: true, text: lines.join("\n") };
  }
  const defaults = lines.findIndex((l) => /^\s*defaults\s*:\s*$/.test(l));
  if (defaults === -1) {
    return { ok: false, why: "the policy file has no `defaults:` block to write into" };
  }
  const indent = `${lines[defaults]!.match(/^\s*/)![0]!}  `;
  lines.splice(defaults + 1, 0, `${indent}on_unclassified: ${value}`);
  return { ok: true, text: lines.join("\n") };
}

function removeRule(text: string, tool: string): { ok: true; text: string } | { ok: false; why: string } {
  const layout = layoutRules(text);
  if ("error" in layout) return { ok: false, why: layout.error };
  const span = layout.spans.find((sp) => sp.id === ruleIdFor(tool));
  if (!span) return { ok: false, why: `no rule "${ruleIdFor(tool)}" in the file` };
  const lines = [...layout.lines];
  lines.splice(span.from, span.to - span.from);
  // The last rule is gone. A `rules:` key with nothing under it is null, not
  // an empty list, so the file would no longer load: say "empty" the one way
  // YAML can.
  if (layout.spans.length === 1) {
    const key = lines[layout.keyAt]!;
    const indent = key.match(/^\s*/)![0]!;
    const trailing = key.match(/#.*$/)?.[0];
    lines[layout.keyAt] = `${indent}rules: []${trailing ? ` ${trailing}` : ""}`;
  }
  return { ok: true, text: lines.join("\n") };
}

/**
 * The rule as it is written to the file.
 *
 * A parsed rule carries schema defaults (`on_violation: deny`,
 * `unknown_args: allow`); writing them out would put fields nobody chose into a
 * file people read. They are written only when they differ from the default —
 * which is exactly when they are load-bearing.
 */
function ruleToPlain(rule: Rule): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: rule.id,
    match: rule.match,
    effect: rule.effect,
    decision: rule.decision
  };
  if (rule.reason) out["reason"] = rule.reason;
  if (rule.on_violation !== "deny") out["on_violation"] = rule.on_violation;
  if (rule.unknown_args !== "allow") out["unknown_args"] = rule.unknown_args;
  if (rule.args && Object.keys(rule.args).length > 0) out["args"] = rule.args;
  return out;
}

/**
 * One source of truth for the rule as YAML text.
 *
 * The console and the CLI both show the rule before it is written. Two
 * hand-rolled emitters that each knew four fields is how both come to omit a
 * carried bound on the day bounds are added, so the displayed YAML is produced
 * from the same object the file write serialises.
 */
export function ruleToYaml(rule: Rule, indent = "  "): string {
  const doc = new Document([ruleToPlain(rule)]);
  return doc
    .toString({ lineWidth: 100 })
    .trimEnd()
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
}

/**
 * Nothing outside `rules` moved.
 *
 * Structural rather than a denylist of `egress`/`tenant`/`audit`/`approvals`/
 * `tool_budget`/`defaults`: strictly stronger, and it cannot go stale when
 * `PolicySchema` grows a field.
 */
function assertOnlyRulesChanged(before: Policy, after: Policy): string | null {
  const { rules: _b, ...beforeRest } = before;
  const { rules: _a, ...afterRest } = after;
  return canonicalJson(beforeRest) === canonicalJson(afterRest)
    ? null
    : `the edit changed something outside "rules"`;
}

/**
 * Exactly one rule added, rewritten or removed, and every other rule identical
 * in value *and in position*.
 *
 * The editing above is a splice and is hard to get wrong, which is exactly why
 * this is here: the cost of being wrong is a policy file edited in a way nobody
 * reviewed, and the check is a comparison of two parsed lists.
 */
/*
 * Compared with `canonicalJson` throughout, never `JSON.stringify`: one side of
 * these comparisons is a rule object this module built and the other came back
 * through Zod, which emits keys in schema order. Plain stringify would call two
 * identical rules different and refuse every write that carries bounds.
 */
function assertOnlyOwnRuleChanged(
  before: Policy,
  after: Policy,
  tool: string,
  expect: { index: number; rule: Rule | null }
): string | null {
  const id = ruleIdFor(tool);
  const beforeOthers = before.rules.filter((r) => r.id !== id);
  const afterOthers = after.rules.filter((r) => r.id !== id);

  if (beforeOthers.length !== afterOthers.length) {
    return `the edit changed how many other rules there are (${beforeOthers.length} → ${afterOthers.length})`;
  }
  for (let i = 0; i < beforeOthers.length; i++) {
    if (canonicalJson(beforeOthers[i]) !== canonicalJson(afterOthers[i])) {
      return `the edit altered or reordered the existing rule "${beforeOthers[i]!.id}"`;
    }
  }

  const mine = after.rules.filter((r) => r.id === id);
  if (expect.rule === null) {
    if (mine.length !== 0) return `the rule for "${tool}" was meant to be removed and is still there`;
    return null;
  }
  if (mine.length !== 1) return `the edit left ${mine.length} rules for "${tool}" rather than one`;
  if (canonicalJson(mine[0]) !== canonicalJson(expect.rule)) {
    return `the rule written is not the rule that was previewed`;
  }
  if (after.rules.indexOf(mine[0]!) !== expect.index) {
    return `the rule landed at position ${after.rules.indexOf(mine[0]!)} rather than ${expect.index}`;
  }
  return null;
}

/**
 * No other tool's verdict moved.
 *
 * With a literal `match` this is provable rather than hoped for, which is
 * exactly why it is worth asserting: it is the invariant the whole
 * first-match-wins placement story rests on, and the one a future change to
 * `placement` would break silently.
 */
function assertNoCollateralChange(
  before: Policy,
  after: Policy,
  liveTools: readonly string[],
  target: string
): string | null {
  for (const tool of liveTools) {
    if (tool === target) continue;
    const a = decide({ tool, policy: before, argsUnknown: true });
    const b = decide({ tool, policy: after, argsUnknown: true });
    if (a.kind !== b.kind || a.ruleId !== b.ruleId) {
      return `the edit would also change "${tool}" (${a.kind} by ${a.ruleId} → ${b.kind} by ${b.ruleId})`;
    }
  }
  return null;
}

/**
 * Temp file and a rename, matching `writeRegistry`.
 *
 * The rename matters more here. `PolicySource.watch` polls mtime, size *and*
 * inode, precisely so an atomic replace is seen as a change — and a reader that
 * caught a partial write would be a gateway parsing half a policy. Failing
 * closed covers that; not writing half a file at all is better than relying on
 * it.
 *
 * The file's mode is preserved rather than forced to 0o600 as the registry's
 * is: a policy file is routinely committed and read by more than one account,
 * and silently tightening its permissions on first edit would be a surprise.
 * Also how the console writes gateway.yaml, for the same reasons.
 */
export function writeAtomically(full: string, text: string): void {
  mkdirSync(dirname(full), { recursive: true });
  let mode: number | undefined;
  try {
    mode = statSync(full).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmp = join(dirname(full), `.${Date.now()}.${process.pid}.${basename(full)}.tmp`);
  writeFileSync(tmp, text, mode === undefined ? { encoding: "utf8" } : { encoding: "utf8", mode });
  renameSync(tmp, full);
}

/**
 * The other half of the answer to "an unclassified tool is a wall": leave the
 * tool unclassified and change what that *means*, from refused outright to held
 * for a human.
 *
 * The one field outside `rules` this module may touch, and only between the two
 * values the schema already has. A posture change rather than a permission
 * grant — nothing runs unasked under either value.
 */
export function writeUnclassifiedPosture(options: {
  readonly policyPath: string;
  readonly value: "deny" | "approve";
  readonly expectedDigest: string;
  readonly actor: string;
  readonly writesAllowed?: boolean | undefined;
}):
  | { kind: "written"; digest: string; previousDigest: string }
  | ToolRuleRefusal
  | { kind: "stale"; expected: string; actual: string; why: string } {
  if (options.writesAllowed === false) return refusedByConfig();

  const read = readPolicyFile(options.policyPath, options.expectedDigest);
  if ("kind" in read) return read;
  const { text, before, actual } = read;

  if (before.defaults.on_unclassified === options.value) {
    return { kind: "refused", why: `on_unclassified is already ${options.value}` };
  }

  const edited = setUnclassifiedLine(text, options.value);
  if (!edited.ok) return { kind: "refused", why: edited.why };
  const next = edited.text;
  let after: Policy;
  try {
    after = parsePolicy(parseDocument(next).toJS(), options.policyPath);
  } catch (err) {
    return {
      kind: "refused",
      why: `the change produced an invalid policy (${(err as Error).message}); nothing was written`
    };
  }
  if (
    canonicalJson({ ...before, defaults: { ...before.defaults, on_unclassified: options.value } }) !==
    canonicalJson(after)
  ) {
    return {
      kind: "refused",
      why: "the change touched something other than on_unclassified; nothing was written"
    };
  }

  writeAtomically(expandPath(options.policyPath), next);
  return { kind: "written", digest: policyDigest(after), previousDigest: actual };
}

/* ======================================================================
 * Every other policy edit: one setting, any rule, the whole file.
 *
 * The console used to write exactly two things -- one rule per tool and the
 * unclassified posture -- and everything else was "an edit you review in
 * git". The product's requirement is now that every policy feature be usable
 * from the console, so these are the general writers. They keep the same
 * discipline as the narrow ones above:
 *
 * - the digest the caller previewed against must still be the file's, or
 *   nothing is written (`readPolicyFile`);
 * - `policy_writes: false` refuses all of them, and an inline policy never
 *   reaches here (the caller has no file path to give);
 * - the result must validate with `parsePolicy`, and a canonical comparison
 *   proves that only the intended part of the policy changed;
 * - the file is replaced atomically, and every line the edit did not concern
 *   comes back byte-identical wherever the YAML allows it;
 * - anything that widens what the gateway lets through needs an explicit
 *   `acknowledged.loosens`, and is refused outright where the gateway's
 *   config sets `policy_overrides: false` ("the console may tighten anything
 *   but may not reverse a decision");
 * - a regular expression is never authored here, for the reason given at
 *   `REFUSED_CONSTRAINTS`. One already in the file is carried untouched.
 * ====================================================================== */

/** One policy setting changed. */
export const POLICY_SETTING_RULE = "policy.setting";
/** A policy rule rewritten in place. */
export const POLICY_RULE_SET = "policy.rule.set";
/** A policy rule added. */
export const POLICY_RULE_ADD = "policy.rule.add";
/** A policy rule removed. */
export const POLICY_RULE_DELETE = "policy.rule.delete";
/** The policy's rules reordered. */
export const POLICY_RULE_ORDER = "policy.rule.order";
/** The policy file replaced as text. */
export const POLICY_FILE_EDIT = "policy.file-edit";

/** What a caller says it confirmed before a change that widens what policy lets through. */
export interface LoosenAcknowledged {
  readonly loosens?: boolean | undefined;
}

export const LoosenAcknowledgedSchema = z.object({ loosens: z.boolean().optional() }).strict();

export type PolicyEditRefusal = {
  readonly kind: "refused";
  readonly why: string;
  readonly needs?: keyof Acknowledged | "loosens" | undefined;
};
export type PolicyEditStale = { readonly kind: "stale"; readonly expected: string; readonly actual: string; readonly why: string };

/* -------------------------------------------------------------- settings */

const isWider =
  <T extends string>(order: readonly T[]) =>
  (before: T, after: T): boolean =>
    order.indexOf(after) > order.indexOf(before);
const raised = (before: number, after: number): boolean => after > before;
const switchedOff = (before: boolean, after: boolean): boolean => before && !after;
const switchedOn = (before: boolean, after: boolean): boolean => !before && after;
const upper = (list: readonly string[]): string[] => list.map((s) => s.toUpperCase());
const gainsAny = (before: readonly string[], after: readonly string[]): boolean =>
  after.some((x) => !before.includes(x));

const HostList = z.array(z.string().min(1).max(253)).max(500);
const NameList = z.array(z.string().min(1).max(200)).max(500);
const PositiveInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

interface SettingSpec {
  readonly schema: z.ZodType;
  /** True when going from `before` to `after` widens what the gateway lets through. */
  readonly loosens: (before: never, after: never) => boolean;
}

const spec = <S extends z.ZodType>(
  schema: S,
  loosens: (before: z.infer<S>, after: z.infer<S>) => boolean
): SettingSpec => ({ schema, loosens: loosens as SettingSpec["loosens"] });

/**
 * Every policy setting the console may change, with its own schema and the
 * one place that says which direction is the loosening one.
 *
 * An allow-list rather than "any path that validates": a path not here is not
 * writable from the console at all. Left out on purpose:
 *
 * - `audit.path` and `approvals.store_path`, which move where the record and
 *   the queue live -- pointing the log somewhere else is the quietest way to
 *   stop it being read;
 * - `admin`, which decides who may administer the gateway over HTTP;
 * - `tenant.source`, `tenant.field` and the rest of the tenant block's shape,
 *   which decide *which* customer a call belongs to. Only the two switches
 *   that make separation stricter or looser are here.
 *
 * Those stay edits to the file, and the raw-file writer grades any change to
 * them as loosening, because it cannot say which way they point.
 *
 * Loosening, per path -- the direction in which more gets through:
 *
 * | path                          | loosening                                   |
 * |-------------------------------|---------------------------------------------|
 * | enforcement                   | enforce → observe                           |
 * | on_tool_change                | deny → warn                                 |
 * | defaults.mode                 | locked → read-only → approve-writes (wider) |
 * | defaults.on_unclassified      | deny → approve                              |
 * | results.on_injection          | quarantine → label → allow                  |
 * | results.on_secret             | quarantine → warn → allow                   |
 * | approvals.mode                | deny → cli → elicit → both                  |
 * | approvals.ttl_seconds         | raised                                      |
 * | approvals.single_use          | true → false                                |
 * | tool_budget                   | raised                                      |
 * | egress.allow / egress.methods | any entry added                             |
 * | egress.* byte, time, redirect | raised                                      |
 * | egress.block_private_ips      | true → false                                |
 * | egress.allow_http             | false → true                                |
 * | egress.allow_ip_literals      | false → true                                |
 * | audit.enabled / hash_chain    | true → false                                |
 * | audit.record_args             | true → false                                |
 * | audit.redact                  | any name removed                            |
 * | audit.on_failure              | refuse → continue                           |
 * | tenant.on_mismatch            | deny → override                             |
 * | tenant.required               | true → false                                |
 *
 * `defaults.mode`: `approve-writes` is the widest because it is the only
 * posture under which a write is reachable at all (with a person's say-so);
 * `read-only` refuses writes outright, and `locked` refuses reads too.
 * `approvals.mode`: `deny` makes every hold a refusal, so moving *to* it
 * tightens; `elicit` lets the person at the agent's own client answer, which
 * is a channel the agent's host controls, so adding it widens.
 */
export const POLICY_SETTINGS: Readonly<Record<string, SettingSpec>> = {
  enforcement: spec(z.enum(["enforce", "observe"]), isWider(["enforce", "observe"])),
  on_tool_change: spec(z.enum(["warn", "deny"]), isWider(["deny", "warn"])),
  "defaults.mode": spec(PostureSchema, isWider(["locked", "read-only", "approve-writes"])),
  "defaults.on_unclassified": spec(z.enum(["deny", "approve"]), isWider(["deny", "approve"])),
  "results.on_injection": spec(z.enum(["allow", "label", "quarantine"]), isWider(["quarantine", "label", "allow"])),
  "results.on_secret": spec(z.enum(["allow", "warn", "quarantine"]), isWider(["quarantine", "warn", "allow"])),
  "approvals.mode": spec(z.enum(["elicit", "cli", "both", "deny"]), isWider(["deny", "cli", "elicit", "both"])),
  "approvals.ttl_seconds": spec(PositiveInt, raised),
  "approvals.single_use": spec(z.boolean(), switchedOff),
  tool_budget: spec(PositiveInt, raised),
  "egress.allow": spec(HostList, gainsAny),
  "egress.methods": spec(z.array(z.string().regex(/^[A-Za-z]{1,16}$/)).max(16), (b, a) => gainsAny(upper(b), upper(a))),
  "egress.max_body_bytes": spec(PositiveInt, raised),
  "egress.max_request_body_bytes": spec(PositiveInt, raised),
  "egress.timeout_ms": spec(PositiveInt, raised),
  "egress.max_redirects": spec(z.number().int().min(0).max(100), raised),
  "egress.block_private_ips": spec(z.boolean(), switchedOff),
  "egress.allow_http": spec(z.boolean(), switchedOn),
  "egress.allow_ip_literals": spec(z.boolean(), switchedOn),
  "audit.enabled": spec(z.boolean(), switchedOff),
  "audit.hash_chain": spec(z.boolean(), switchedOff),
  "audit.record_args": spec(z.boolean(), switchedOff),
  "audit.redact": spec(NameList, (b, a) => gainsAny(a, b)),
  "audit.on_failure": spec(z.enum(["refuse", "continue"]), isWider(["refuse", "continue"])),
  "tenant.on_mismatch": spec(z.enum(["deny", "override"]), isWider(["deny", "override"])),
  "tenant.required": spec(z.boolean(), switchedOff)
};

export const POLICY_SETTING_PATHS: readonly string[] = Object.keys(POLICY_SETTINGS);

/** A path and a value, checked against that path's own schema. Throws `PolicyWriteError`. */
export function parsePolicySetting(path: unknown, value: unknown): { path: string; value: unknown } {
  if (typeof path !== "string" || !Object.hasOwn(POLICY_SETTINGS, path)) {
    throw new PolicyWriteError(
      `${JSON.stringify(path)} is not a setting the console can change. It can change: ${POLICY_SETTING_PATHS.join(", ")}.`
    );
  }
  const result = POLICY_SETTINGS[path]!.schema.safeParse(value);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ");
    throw new PolicyWriteError(`invalid value for ${path}: ${detail}`);
  }
  return { path, value: result.data };
}

/** The value a parsed policy holds at a setting path; undefined where its block is absent. */
export function policySettingValue(policy: Policy, path: string): unknown {
  let at: unknown = policy;
  for (const key of path.split(".")) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** Whether going from `before` to `after` at this path widens what policy lets through. */
export function settingLoosens(path: string, before: unknown, after: unknown): boolean {
  const s = POLICY_SETTINGS[path];
  if (!s || before === undefined) return false;
  return s.loosens(before as never, after as never);
}

/**
 * The one gate for every loosening change. Refused outright under
 * `policy_overrides: false`; otherwise refused until it is acknowledged.
 */
function loosenGate(
  loosens: boolean,
  ack: LoosenAcknowledged | undefined,
  overridesAllowed: boolean | undefined,
  what: string
): PolicyEditRefusal | null {
  if (!loosens) return null;
  if (overridesAllowed === false) {
    return {
      kind: "refused",
      why:
        `${what}. This gateway has \`policy_overrides: false\`, so the console may tighten its policy but ` +
        `not loosen it; that is an edit you review.`
    };
  }
  if (!ack?.loosens) {
    return {
      kind: "refused",
      needs: "loosens",
      why: `${what}. That lets more through than the policy does now, so it has to be confirmed first.`
    };
  }
  return null;
}

/**
 * A scalar as it is written in YAML, for splicing into a line. In a flow list
 * a plain word is used only where it reads back as the same string: `*.x.com`
 * would be an alias, `a,b` two items and `true` a boolean, so those are quoted.
 */
function yamlScalar(value: unknown, inFlow: boolean): string {
  if (typeof value !== "string") return String(value);
  if (inFlow) {
    return /^[A-Za-z0-9._\-/]+$/.test(value) && parseDocument(value).toJS() === value ? value : JSON.stringify(value);
  }
  return new Document(value).toString(TO_STRING).trimEnd();
}

/**
 * Set one value in the file's text.
 *
 * Where the key is already there as a scalar or a one-line list, only the
 * value's own characters are replaced, so a trailing comment and every other
 * byte survive. Otherwise the parsed document is edited (`setIn`) and written
 * back, which keeps comments but may respace a one-line list elsewhere; the
 * canonical check after this is what proves nothing else changed in value.
 */
function setValueInText(
  text: string,
  segments: readonly string[],
  value: unknown
): { ok: true; text: string } | { ok: false; why: string } {
  const doc = parseDocument(text);
  const node = doc.getIn(segments, true) as { range?: [number, number, number]; flow?: boolean } | undefined;
  const splice = (start: number, end: number, insert: string) => ({
    ok: true as const,
    text: text.slice(0, start) + insert + text.slice(end)
  });
  if (node?.range && isScalar(node) && !Array.isArray(value)) {
    return splice(node.range[0], node.range[1], yamlScalar(value, false));
  }
  if (node?.range && isSeq(node) && node.flow && Array.isArray(value)) {
    const padded = value.length > 0 && /^\[\s/.test(text.slice(node.range[0], node.range[1]));
    const pad = padded ? " " : "";
    return splice(node.range[0], node.range[1], `[${pad}${value.map((v) => yamlScalar(v, true)).join(", ")}${pad}]`);
  }
  const created = doc.createNode(value);
  if (isSeq(created)) created.flow = true;
  try {
    doc.setIn(segments, created);
  } catch (err) {
    return { ok: false, why: `could not place ${segments.join(".")} in the file: ${(err as Error).message}` };
  }
  return { ok: true, text: doc.toString(TO_STRING) };
}

function withValue(policy: Policy, segments: readonly string[], value: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(policy)) as Record<string, unknown>;
  let at = copy;
  for (const key of segments.slice(0, -1)) {
    at[key] ??= {};
    at = at[key] as Record<string, unknown>;
  }
  at[segments[segments.length - 1]!] = value;
  return copy;
}

export interface PolicySettingWrite {
  readonly kind: "written";
  readonly digest: string;
  readonly previousDigest: string;
  readonly path: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly loosens: boolean;
}

/**
 * Change one policy setting, comment-preserving.
 *
 * The general form of `writeUnclassifiedPosture`: the same read, digest check,
 * validation, canonical "only this changed" proof and atomic write, for any
 * path in `POLICY_SETTINGS`.
 */
export function writePolicySetting(options: {
  readonly policyPath: string;
  readonly path: string;
  readonly value: unknown;
  readonly expectedDigest: string;
  readonly writesAllowed?: boolean | undefined;
  readonly overridesAllowed?: boolean | undefined;
  readonly acknowledged?: LoosenAcknowledged | undefined;
}): PolicySettingWrite | PolicyEditRefusal | PolicyEditStale {
  if (options.writesAllowed === false) return refusedByConfig();
  let parsed: { path: string; value: unknown };
  try {
    parsed = parsePolicySetting(options.path, options.value);
  } catch (err) {
    return { kind: "refused", why: (err as Error).message };
  }
  const { path, value } = parsed;
  const segments = path.split(".");

  const read = readPolicyFile(options.policyPath, options.expectedDigest);
  if ("kind" in read) return read;
  const { text, before, actual } = read;

  if (segments[0] === "tenant" && !before.tenant) {
    return {
      kind: "refused",
      why:
        "this policy has no tenant block, so there is no customer separation to change. Adding one decides " +
        "where a call's customer comes from, which is an edit to the policy file."
    };
  }
  const current = policySettingValue(before, path);
  if (canonicalJson(current) === canonicalJson(value)) {
    return { kind: "refused", why: `${path} is already ${JSON.stringify(value)}` };
  }

  const loosens = settingLoosens(path, current, value);
  const gate = loosenGate(
    loosens,
    options.acknowledged,
    options.overridesAllowed,
    `Changing ${path} from ${JSON.stringify(current)} to ${JSON.stringify(value)} loosens this policy`
  );
  if (gate) return gate;

  const edited = setValueInText(text, segments, value);
  if (!edited.ok) return { kind: "refused", why: edited.why };
  let after: Policy;
  try {
    after = parsePolicy(parseDocument(edited.text).toJS(), options.policyPath);
  } catch (err) {
    return {
      kind: "refused",
      why: `the change produced an invalid policy (${(err as Error).message}); nothing was written`
    };
  }
  if (canonicalJson(withValue(before, segments, value)) !== canonicalJson(after)) {
    return { kind: "refused", why: `the change touched something other than ${path}; nothing was written` };
  }

  writeAtomically(expandPath(options.policyPath), edited.text);
  return {
    kind: "written",
    digest: policyDigest(after),
    previousDigest: actual,
    path,
    before: current,
    after: value,
    loosens
  };
}

/* ----------------------------------------------------------------- rules */

/** A tool as a live gateway serves it, for comparing verdicts before and after an edit. */
export interface PolicyToolRef {
  readonly name: string;
  readonly effect: Effect | null;
}

export interface VerdictChange {
  readonly tool: string;
  readonly before: DecisionKind;
  readonly after: DecisionKind;
  readonly beforeRule: string;
  readonly afterRule: string;
  /** More gets through than before: a looser verdict, or the same verdict with its bounds changed. */
  readonly loosens: boolean;
}

/** Constraints never authored from the console; one already in the file may be carried untouched. */
const NEVER_AUTHORED = ["pattern", "coerce"] as const;

/**
 * A rule as the console sends it, validated by the policy schema itself.
 *
 * `pattern` and `coerce` are refused unless they are exactly what the same
 * rule already carries at the same path -- see `REFUSED_CONSTRAINTS`.
 */
export function parseRuleInput(input: unknown, existing?: Rule | undefined): Rule {
  const result = RuleSchema.safeParse(input);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new PolicyWriteError(`invalid rule: ${detail}`);
  }
  const rule = result.data;
  const paths = Object.keys(rule.args ?? {});
  if (paths.length > MAX_ARG_PATHS) {
    throw new PolicyWriteError(`a rule written from here bounds at most ${MAX_ARG_PATHS} arguments; this one bounds ${paths.length}`);
  }
  for (const path of paths) {
    if (path.length > MAX_PATH_LENGTH) {
      throw new PolicyWriteError(`the argument path "${path.slice(0, 40)}…" is longer than ${MAX_PATH_LENGTH} characters`);
    }
    const parsed = parseArgPath(path);
    if (!parsed.ok) throw new PolicyWriteError(`"${path}" is not an argument path: ${parsed.error}`);
    const constraint = rule.args![path]! as Record<string, unknown>;
    const had = (existing?.args?.[path] ?? {}) as Record<string, unknown>;
    for (const banned of NEVER_AUTHORED) {
      if (constraint[banned] !== undefined && canonicalJson(constraint[banned]) !== canonicalJson(had[banned])) {
        throw new PolicyWriteError(refusedConstraintReason(banned, path));
      }
    }
    if (Array.isArray(constraint["enum"]) && constraint["enum"].length > MAX_ENUM_MEMBERS) {
      throw new PolicyWriteError(`"${path}" lists more than ${MAX_ENUM_MEMBERS} allowed values`);
    }
  }
  return rule;
}

/**
 * Every regular expression in `after` must already be in `before`, on the same
 * rule and the same argument. How the raw-file writer applies the same ReDoS
 * guard as the form: an edit that only moves or keeps a pattern passes.
 */
function newlyAuthored(before: Policy, after: Policy): string | null {
  for (const rule of after.rules) {
    const was = before.rules.find((r) => r.id === rule.id);
    for (const [path, c] of Object.entries(rule.args ?? {})) {
      const had = (was?.args?.[path] ?? {}) as Record<string, unknown>;
      for (const banned of NEVER_AUTHORED) {
        const value = (c as Record<string, unknown>)[banned];
        if (value !== undefined && canonicalJson(value) !== canonicalJson(had[banned])) {
          return `rule "${rule.id}": ${refusedConstraintReason(banned, path)}`;
        }
      }
    }
  }
  return null;
}

export type PolicyRulesOp =
  | { readonly kind: "set"; readonly ruleId: string; readonly rule: Rule }
  | { readonly kind: "add"; readonly rule: Rule; readonly index?: number | undefined }
  | { readonly kind: "delete"; readonly ruleId: string }
  | { readonly kind: "order"; readonly order: readonly string[] };

/** Why an op cannot apply to this policy at all. `missing` is a rule id that is not there. */
export type RulesOpError = { readonly ok: false; readonly why: string; readonly missing?: boolean };

/** The rule list an op produces, or why it cannot. */
export function applyRulesOp(policy: Policy, op: PolicyRulesOp): { ok: true; rules: Rule[] } | RulesOpError {
  const rules = [...policy.rules];
  const at = (id: string) => rules.findIndex((r) => r.id === id);
  switch (op.kind) {
    case "set": {
      const i = at(op.ruleId);
      if (i === -1) return { ok: false, missing: true, why: `there is no rule "${op.ruleId}" in this policy` };
      if (op.rule.id !== op.ruleId) {
        return {
          ok: false,
          why:
            `the rule's id is "${op.rule.id}" but "${op.ruleId}" is being edited. Ids are what the activity ` +
            `log records, so a rename is a delete and an add, done deliberately.`
        };
      }
      rules[i] = op.rule;
      return { ok: true, rules };
    }
    case "add": {
      if (at(op.rule.id) !== -1) return { ok: false, why: `a rule with id "${op.rule.id}" already exists` };
      const index = op.index ?? rules.length;
      if (!Number.isInteger(index) || index < 0 || index > rules.length) {
        return { ok: false, why: `position ${index} is outside the list, which has ${rules.length} rule(s)` };
      }
      rules.splice(index, 0, op.rule);
      return { ok: true, rules };
    }
    case "delete": {
      const i = at(op.ruleId);
      if (i === -1) return { ok: false, missing: true, why: `there is no rule "${op.ruleId}" in this policy` };
      rules.splice(i, 1);
      return { ok: true, rules };
    }
    case "order": {
      const ids = rules.map((r) => r.id);
      const unique = new Set(op.order);
      if (unique.size !== op.order.length || op.order.length !== ids.length || !ids.every((id) => unique.has(id))) {
        return {
          ok: false,
          why:
            `the new order must name every rule exactly once (${ids.length} rule(s): ${ids.join(", ")}). ` +
            `Reordering cannot also add or remove one.`
        };
      }
      return { ok: true, rules: op.order.map((id) => rules[at(id)]!) };
    }
  }
}

/**
 * What changes for each live tool, comparing `decide()` before and after.
 *
 * Asked the way the Tools page asks (`argsUnknown`, the effect the gateway
 * published) and with the tenant block set aside: tenant separation is graded
 * as a setting of its own, and with it in place every tool reads "refused,
 * no tenant" in a process that has none, which would hide every rule change.
 */
export function verdictChanges(before: Policy, after: Policy, tools: readonly PolicyToolRef[]): VerdictChange[] {
  const ask = (policy: Policy, t: PolicyToolRef) =>
    decide({ tool: t.name, effect: t.effect ?? undefined, policy: { ...policy, tenant: undefined }, argsUnknown: true });
  const bounds = (policy: Policy, ruleId: string) =>
    canonicalJson(boundsOf(policy.rules.find((r) => r.id === ruleId)));
  const changes: VerdictChange[] = [];
  for (const t of tools) {
    const a = ask(before, t);
    const b = ask(after, t);
    const boundsMoved = bounds(before, a.ruleId) !== bounds(after, b.ruleId);
    if (a.kind === b.kind && a.ruleId === b.ruleId && !boundsMoved) continue;
    const hadBounds = bounds(before, a.ruleId) !== canonicalJson(null);
    changes.push({
      tool: t.name,
      before: a.kind,
      after: b.kind,
      beforeRule: a.ruleId,
      afterRule: b.ruleId,
      loosens:
        RANK[b.kind] > RANK[a.kind] || (RANK[b.kind] === RANK[a.kind] && b.kind !== "deny" && hadBounds && boundsMoved)
    });
  }
  return changes;
}

const UNKNOWN_ARGS_RANK = { deny: 0, approve: 1, allow: 2 } as const;
const VIOLATION_RANK = { deny: 0, approve: 1 } as const;

/** A rule that lets a write or a delete run with nobody asked. Always loosening, served tools or not. */
function allowsMutation(rule: Rule): boolean {
  return rule.decision === "allow" && (rule.effect === "write" || rule.effect === "destructive");
}

/**
 * Whether a rule list loosens, judged from the rules alone.
 *
 * Always applied beside the verdict comparison, never instead of it: verdicts
 * are only asked of the tools a gateway serves right now, and a rule written
 * for a tool that is not served yet -- or a refusal removed for one that has
 * gone away -- governs that tool the moment it comes back. Deliberately
 * conservative: a changed `match` counts, since whether a glob widens cannot
 * be proved from the text.
 */
function rulesLoosenByShape(before: readonly Rule[], after: readonly Rule[]): string[] {
  const reasons: string[] = [];
  const afterIds = after.map((r) => r.id);
  for (const rule of after) {
    const was = before.find((r) => r.id === rule.id);
    if (!was) {
      if (rule.decision !== "deny") reasons.push(`new rule "${rule.id}" says ${rule.decision}`);
      continue;
    }
    if (canonicalJson(was) === canonicalJson(rule)) continue;
    if (
      RANK[rule.decision] > RANK[was.decision] ||
      rule.match !== was.match ||
      VIOLATION_RANK[rule.on_violation] > VIOLATION_RANK[was.on_violation] ||
      UNKNOWN_ARGS_RANK[rule.unknown_args] > UNKNOWN_ARGS_RANK[was.unknown_args] ||
      canonicalJson(rule.args ?? {}) !== canonicalJson(was.args ?? {})
    ) {
      reasons.push(`rule "${rule.id}" may let more through than it did`);
    }
  }
  for (const was of before) {
    if (!afterIds.includes(was.id) && (was.decision !== "allow" || hasBounds(was))) {
      reasons.push(`rule "${was.id}", which said ${was.decision}${hasBounds(was) ? " within bounds" : ""}, is removed`);
    }
  }
  /*
   * A reorder loosens when a rule now comes before one it used to follow and
   * is not stricter than it: an allow or approve moved above a deny, an allow
   * above an approve, or a rule overtaking a bounded one of the same kind.
   * Moving a refusal up, or two refusals past each other, only tightens.
   */
  const beforeAt = new Map(before.map((r, i) => [r.id, i]));
  const kept = after.filter((r) => beforeAt.has(r.id));
  for (let i = 0; i < kept.length; i++) {
    for (let j = i + 1; j < kept.length; j++) {
      const up = kept[i]!;
      const passed = kept[j]!;
      if (beforeAt.get(up.id)! < beforeAt.get(passed.id)!) continue;
      if (up.decision === "deny" || RANK[up.decision] < RANK[passed.decision]) continue;
      if (RANK[up.decision] === RANK[passed.decision] && !hasBounds(passed)) continue;
      reasons.push(`rule "${up.id}" now comes before rule "${passed.id}", which said ${passed.decision}`);
    }
  }
  return reasons;
}

export interface PolicyEditAssessment {
  readonly changes: readonly VerdictChange[];
  readonly loosens: boolean;
  /** Plain reasons, one per thing that loosens. */
  readonly loosenReasons: readonly string[];
}

/** How a change from one policy to another moves what gets through. */
export function assessPolicyChange(
  before: Policy,
  after: Policy,
  tools: readonly PolicyToolRef[]
): PolicyEditAssessment {
  const changes = verdictChanges(before, after, tools);
  const reasons: string[] = [];
  for (const c of changes.filter((c) => c.loosens)) {
    reasons.push(
      c.before === c.after
        ? `${c.tool}'s argument bounds change (now from "${c.afterRule}")`
        : `${c.tool} goes from ${c.before} to ${c.after}`
    );
  }
  for (const rule of after.rules) {
    const was = before.rules.find((r) => r.id === rule.id);
    if (allowsMutation(rule) && (!was || !allowsMutation(was) || canonicalJson(was) !== canonicalJson(rule))) {
      reasons.push(`rule "${rule.id}" lets a ${rule.effect} tool run with nobody asked`);
    }
  }
  reasons.push(...rulesLoosenByShape(before.rules, after.rules));

  for (const path of POLICY_SETTING_PATHS) {
    const a = policySettingValue(before, path);
    const b = policySettingValue(after, path);
    if (a !== undefined && b !== undefined && settingLoosens(path, a, b)) {
      reasons.push(`${path} goes from ${JSON.stringify(a)} to ${JSON.stringify(b)}`);
    }
  }
  if (before.tenant && !after.tenant) reasons.push("customer separation (the tenant block) is removed");
  /*
   * Everything the table does not grade -- where the log and the queue live,
   * who may administer, where a customer is read from -- is compared whole.
   * The console cannot say which way such a change points, so it says it
   * loosens and lets a person confirm it.
   */
  const ungraded = (p: Policy) => {
    const copy = JSON.parse(JSON.stringify(p)) as Record<string, unknown>;
    for (const path of POLICY_SETTING_PATHS) {
      const segments = path.split(".");
      let at = copy;
      for (const key of segments.slice(0, -1)) at = (at[key] ?? {}) as Record<string, unknown>;
      delete at[segments[segments.length - 1]!];
    }
    delete copy["rules"];
    delete copy["name"];
    if (!after.tenant) delete copy["tenant"];
    return canonicalJson(copy);
  };
  if (ungraded(before) !== ungraded(after)) {
    reasons.push("something the console cannot grade changes (audit or approvals location, admin, or how a customer is identified)");
  }
  const loosenReasons = [...new Set(reasons)];
  return { changes, loosens: loosenReasons.length > 0, loosenReasons };
}

export interface PolicyRulesPreview extends PolicyEditAssessment {
  readonly rules: readonly Rule[];
  readonly previous: Rule | null;
}

export function previewRulesOp(
  policy: Policy,
  op: PolicyRulesOp,
  tools: readonly PolicyToolRef[]
): ({ ok: true } & PolicyRulesPreview) | RulesOpError {
  const applied = applyRulesOp(policy, op);
  if (!applied.ok) return applied;
  const after: Policy = { ...policy, rules: applied.rules };
  const previous =
    op.kind === "set" || op.kind === "delete" ? (policy.rules.find((r) => r.id === op.ruleId) ?? null) : null;
  return { ok: true, rules: applied.rules, previous, ...assessPolicyChange(policy, after, tools) };
}

/** The rule's own lines, without a comment: the person editing it owns whatever note sits above. */
function ruleLines(rule: Rule, indent: string): string[] {
  return new Document([ruleToPlain(rule)])
    .toString(TO_STRING)
    .trimEnd()
    .split("\n")
    .map((l) => `${indent}${l}`);
}

/** The op, applied to the file's lines. Comments above a rule travel with it. */
function spliceRulesOp(text: string, op: PolicyRulesOp, rulesBefore: readonly Rule[]): { ok: true; text: string } | { ok: false; why: string } {
  const layout = layoutRules(text);
  if ("error" in layout) return { ok: false, why: layout.error };
  const { spans, indent } = layout;
  if (spans.length !== rulesBefore.length || spans.some((s, i) => s.id !== rulesBefore[i]!.id)) {
    return {
      ok: false,
      why:
        "the rules in this file are not written one block per rule with an `id:` line each, so they cannot be " +
        "edited here without reformatting them. Use the policy file editor instead."
    };
  }
  const lines = [...layout.lines];
  const spanOf = (id: string) => spans.find((s) => s.id === id)!;
  switch (op.kind) {
    case "set": {
      const span = spanOf(op.ruleId);
      let body = span.from;
      while (body < span.to && (lines[body]!.trim() === "" || lines[body]!.trim().startsWith("#"))) body++;
      lines.splice(body, span.to - body, ...ruleLines(op.rule, indent));
      break;
    }
    case "add": {
      const index = op.index ?? spans.length;
      lines.splice(index < spans.length ? spans[index]!.from : layout.end, 0, ...ruleLines(op.rule, indent));
      break;
    }
    case "delete": {
      const span = spanOf(op.ruleId);
      lines.splice(span.from, span.to - span.from);
      if (spans.length === 1) {
        const key = lines[layout.keyAt]!;
        const trailing = key.match(/#.*$/)?.[0];
        lines[layout.keyAt] = `${key.match(/^\s*/)![0]!}rules: []${trailing ? ` ${trailing}` : ""}`;
      }
      break;
    }
    case "order": {
      if (spans.length === 0) break;
      const blocks = op.order.map((id) => {
        const s = spanOf(id);
        return layout.lines.slice(s.from, s.to);
      });
      const from = spans[0]!.from;
      const to = spans[spans.length - 1]!.to;
      lines.splice(from, to - from, ...blocks.flat());
      break;
    }
  }
  return { ok: true, text: lines.join("\n") };
}

export interface PolicyRulesWrite extends PolicyRulesPreview {
  readonly kind: "written";
  readonly digest: string;
  readonly previousDigest: string;
}

/**
 * Add, rewrite, remove or reorder any rule -- including hand-written globs.
 *
 * Unlike `writeToolRule` this is not confined to one literal tool, which is
 * exactly why loosening is graded across every live tool before anything is
 * written, and why the proof afterwards is that the rule list is precisely
 * the one previewed and nothing outside `rules` moved.
 */
export function writePolicyRules(options: {
  readonly policyPath: string;
  readonly op: PolicyRulesOp;
  readonly expectedDigest: string;
  readonly tools: readonly PolicyToolRef[];
  readonly writesAllowed?: boolean | undefined;
  readonly overridesAllowed?: boolean | undefined;
  readonly acknowledged?: LoosenAcknowledged | undefined;
}): PolicyRulesWrite | PolicyEditRefusal | PolicyEditStale | RulesOpError {
  if (options.writesAllowed === false) return refusedByConfig();
  const read = readPolicyFile(options.policyPath, options.expectedDigest);
  if ("kind" in read) return read;
  const { text, before, actual } = read;

  const { op } = options;
  if (op.kind === "set" || op.kind === "add") {
    const existing = op.kind === "set" ? before.rules.find((r) => r.id === op.ruleId) : undefined;
    try {
      parseRuleInput(op.rule, existing);
    } catch (err) {
      return { kind: "refused", why: (err as Error).message };
    }
  }
  const preview = previewRulesOp(before, op, options.tools);
  if (!preview.ok) return preview;
  if (canonicalJson(preview.rules) === canonicalJson(before.rules)) {
    return { kind: "refused", why: "that leaves the rules exactly as they are; nothing was written" };
  }
  const gate = loosenGate(
    preview.loosens,
    options.acknowledged,
    options.overridesAllowed,
    `This loosens the policy: ${preview.loosenReasons.join("; ")}`
  );
  if (gate) return gate;

  const edited = spliceRulesOp(text, op, before.rules);
  if (!edited.ok) return { kind: "refused", why: edited.why };
  let after: Policy;
  try {
    after = parsePolicy(parseDocument(edited.text).toJS(), options.policyPath);
  } catch (err) {
    return {
      kind: "refused",
      why: `the change could not be made without producing an invalid policy (${(err as Error).message}); nothing was written`
    };
  }
  const violation =
    assertOnlyRulesChanged(before, after) ??
    (canonicalJson(after.rules) === canonicalJson(preview.rules) ? null : "the rules written are not the rules previewed");
  if (violation) return { kind: "refused", why: `${violation}; nothing was written` };

  writeAtomically(expandPath(options.policyPath), edited.text);
  return { kind: "written", digest: policyDigest(after), previousDigest: actual, ...preview };
}

/* ------------------------------------------------------------ whole file */

export interface PolicyFilePreview extends PolicyEditAssessment {
  readonly valid: boolean;
  readonly error: string | null;
  readonly policy: Policy | null;
}

/**
 * What replacing the policy file with `text` would do. Writes nothing.
 *
 * Invalid YAML and an invalid policy are answers here, not errors: the editor
 * shows them beside the text.
 */
export function previewPolicyFile(before: Policy, text: string, tools: readonly PolicyToolRef[]): PolicyFilePreview {
  const invalid = (error: string): PolicyFilePreview => ({
    valid: false,
    error,
    policy: null,
    changes: [],
    loosens: false,
    loosenReasons: []
  });
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length > 0) return invalid(`not valid YAML: ${doc.errors[0]!.message}`);
  let after: Policy;
  try {
    after = parsePolicy(doc.toJS(), "the edited policy");
  } catch (err) {
    return invalid((err as Error).message);
  }
  const authored = newlyAuthored(before, after);
  if (authored) return invalid(authored);
  return { valid: true, error: null, policy: after, ...assessPolicyChange(before, after, tools) };
}

export interface PolicyFileWrite extends PolicyFilePreview {
  readonly kind: "written";
  readonly digest: string;
  readonly previousDigest: string;
}

/** Replace the policy file with `text`, after the same checks as every other write. */
export function writePolicyFile(options: {
  readonly policyPath: string;
  readonly text: string;
  readonly expectedDigest: string;
  readonly tools: readonly PolicyToolRef[];
  readonly writesAllowed?: boolean | undefined;
  readonly overridesAllowed?: boolean | undefined;
  readonly acknowledged?: LoosenAcknowledged | undefined;
}): PolicyFileWrite | PolicyEditRefusal | PolicyEditStale {
  if (options.writesAllowed === false) return refusedByConfig();
  const read = readPolicyFile(options.policyPath, options.expectedDigest);
  if ("kind" in read) return read;
  if (read.text === options.text) return { kind: "refused", why: "the text is unchanged; nothing was written" };

  const preview = previewPolicyFile(read.before, options.text, options.tools);
  if (!preview.valid) return { kind: "refused", why: `${preview.error}; nothing was written` };
  const gate = loosenGate(
    preview.loosens,
    options.acknowledged,
    options.overridesAllowed,
    `This loosens the policy: ${preview.loosenReasons.join("; ")}`
  );
  if (gate) return gate;

  writeAtomically(expandPath(options.policyPath), options.text);
  return { kind: "written", digest: policyDigest(preview.policy!), previousDigest: read.actual, ...preview };
}
