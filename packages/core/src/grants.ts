import { randomBytes } from "node:crypto";
import { z } from "zod";
import { globMatch } from "./glob.js";
import { formatPath, leafPaths, parseArgPath, resolveArgPath, type ConcreteSegment } from "./argpath.js";
import { checkArgConstraints } from "./decide.js";
import { ArgConstraintSchema, EffectSchema, type ArgConstraint, type Effect } from "./policy.js";

/**
 * Standing grants: a pre-approval for a *class* of call rather than one exact
 * call.
 *
 * An ordinary approval is bound to `sha256(tool + canonical arguments)`, which
 * is what stops a grant for a 10-unit transfer releasing a 10,000-unit one. A
 * standing grant deliberately gives that up in exchange for not asking a human
 * the same question repeatedly, so every other bound is kept tight:
 *
 * - it matches a glob over the tool name, not "anything";
 * - its argument constraints are the same `ArgConstraint` vocabulary policy
 *   rules use, checked by the same `checkArgConstraints`;
 * - it always expires, because a pre-approval with no end date is a posture
 *   change and those belong in `policy.yaml` where they get reviewed;
 * - it can cap how many calls it releases;
 * - it is revocable, and creation, use and revocation are all audited.
 *
 * A grant is strictly weaker than editing the policy: it cannot widen what
 * `decide()` permits, only spare a human from re-approving what policy already
 * routed to them.
 */

/**
 * The longest a pre-approval may last. A grant is a concession made without a
 * human in the loop at call time, so it has to come back for renewal; past a
 * month it is a posture change wearing a grant's clothes.
 */
export const MAX_GRANT_TTL_SECONDS = 30 * 24 * 60 * 60;

export type StandingGrantState = "active" | "revoked" | "expired" | "exhausted";

export interface StandingGrantRow {
  readonly id: string;
  /** Which server this belongs to; "" on a row written before scoping. */
  readonly component: string;
  /** Whose data the grant covers; "" when no tenant is configured. */
  readonly tenant: string;
  readonly created_at: number;
  /** Always set. There are no permanent grants on purpose. */
  readonly expires_at: number;
  /** Glob over the tool name, same dialect as `rules[].match`. */
  readonly tool_match: string;
  /** Optional extra restriction; null matches any effect. */
  readonly effect: string | null;
  /** JSON object of `Record<string, ArgConstraint>`. */
  readonly constraints: string;
  /** null means unlimited within the TTL. */
  readonly max_uses: number | null;
  readonly uses: number;
  readonly reason: string;
  readonly created_by: string;
  readonly state: StandingGrantState;
  readonly revoked_at: number | null;
  readonly revoked_by: string | null;
  /**
   * 1 when the grant covers only calls whose every argument it names: a call
   * that adds an argument the approved one did not send is not covered. Set on
   * a grant remembered from one approved call ("Approve and don't ask again"),
   * which promises exactly that call's inputs. 0 on a grant written by hand
   * and on a row written before this existed.
   */
  readonly closed: number;
}

export const GRANTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS standing_grants (
  id          TEXT PRIMARY KEY,
  component   TEXT NOT NULL DEFAULT '',
  tenant      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  tool_match  TEXT NOT NULL,
  effect      TEXT,
  constraints TEXT NOT NULL,
  max_uses    INTEGER,
  uses        INTEGER NOT NULL DEFAULT 0,
  reason      TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  state       TEXT NOT NULL,
  revoked_at  INTEGER,
  revoked_by  TEXT,
  closed      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS grants_active ON standing_grants (component, tenant, state, expires_at);
`;

export function newGrantId(): string {
  return `sg_${randomBytes(6).toString("hex")}`;
}

/** What a caller supplies; the store assigns the id, state and use count. */
export interface StandingGrantDraft {
  readonly tool_match: string;
  readonly effect?: Effect | null;
  readonly constraints?: Record<string, ArgConstraint>;
  readonly expires_at: number;
  readonly max_uses?: number | null;
  readonly reason: string;
  readonly created_by: string;
  /** See `StandingGrantRow.closed`. */
  readonly closed?: boolean;
}

/**
 * Validates a grant as it arrives from an untrusted surface such as the web
 * console. `expires_at` is required and must be in the future; a grant that is
 * already expired would be silently useless rather than refused.
 */
export const StandingGrantDraftSchema = z
  .object({
    tool_match: z.string().min(1),
    effect: EffectSchema.nullish(),
    constraints: z.record(z.string(), ArgConstraintSchema).default({}),
    expires_at: z.number().int().positive(),
    max_uses: z.number().int().positive().nullish(),
    reason: z.string().min(1),
    created_by: z.string().min(1),
    closed: z.boolean().optional()
  })
  .strict();

/**
 * True when a constraint states a limit on the value itself.
 *
 * Told apart from `narrows` below because the two answer different questions
 * and `required: true` answers only one of them. It narrows what a grant
 * covers, since a call that leaves the argument out is no longer matched. It
 * is not a limit on the value: it is the difference between "amount must be
 * sent" and "amount may be up to 3,000", and only the second is the grant's
 * author saying how far past a rule's bound they meant to go.
 */
function boundsValue(c: ArgConstraint): boolean {
  return (
    c.max !== undefined ||
    c.min !== undefined ||
    c.enum !== undefined ||
    c.pattern !== undefined ||
    c.maxLength !== undefined ||
    c.maxItems !== undefined ||
    c.sum_max !== undefined ||
    c.count_max !== undefined ||
    c.const !== undefined ||
    c.same_items !== undefined ||
    c.within !== undefined ||
    c.host !== undefined
  );
}

/** True when a constraint narrows which calls a grant covers at all. */
function narrows(c: ArgConstraint): boolean {
  return boundsValue(c) || c.required === true;
}

export function parseGrantDraft(raw: unknown, now = Date.now()): StandingGrantDraft {
  const draft = StandingGrantDraftSchema.parse(raw);
  if (draft.expires_at <= now) {
    throw new Error("expires_at is in the past; a grant must be able to release at least one call");
  }
  if (draft.expires_at - now > MAX_GRANT_TTL_SECONDS * 1000) {
    throw new Error(
      `a grant may not last longer than ${MAX_GRANT_TTL_SECONDS / 86400} days; ` +
        "a longer-lived permission belongs in policy.yaml where it gets reviewed"
    );
  }
  // An unparseable pattern would be a closed door rather than an open one, but
  // it is still a typo worth reporting at creation instead of at call time.
  if (draft.tool_match.includes("{") && !draft.tool_match.includes("}")) {
    throw new Error(`tool_match "${draft.tool_match}" has an unclosed brace`);
  }
  // Each constraint key is an argument path. One that cannot be parsed would
  // never match anything, and a grant whose bounds match nothing is an
  // unbounded grant wearing a bound — so it is refused at creation, where
  // someone is around to fix the typo, rather than at call time.
  for (const [spec, c] of Object.entries(draft.constraints ?? {})) {
    const parsed = parseArgPath(spec);
    if (!parsed.ok) {
      throw new Error(`constraint "${spec}" is not a usable argument path: ${parsed.error}`);
    }
    if (c.pattern !== undefined) {
      try {
        new RegExp(c.pattern);
      } catch {
        throw new Error(`constraint "${spec}" has an invalid regular expression: ${c.pattern}`);
      }
    }
  }

  // A wildcard grant bounded only by time is indistinguishable from widening
  // the policy, which is the one thing the console must not do quietly. Require
  // a second bound so its blast radius is something a reviewer can state.
  // `{a,b}` is a list of tools, which is a family as surely as `a*` is.
  const wildcard = /[*?{]/.test(draft.tool_match);
  // A constraint that only says a value may be absent bounds nothing, so it
  // does not count as the second bound a wildcard grant needs.
  const constrained = Object.values(draft.constraints ?? {}).some(narrows);
  if (wildcard && !constrained && (draft.max_uses ?? null) === null) {
    throw new Error(
      `tool_match "${draft.tool_match}" matches a family of tools, so it also needs max_uses ` +
        "or argument constraints; an unbounded wildcard grant is equivalent to editing policy.yaml"
    );
  }
  return draft;
}

/** Decodes the stored constraint JSON, treating corruption as "no match". */
export function grantConstraints(row: StandingGrantRow): Record<string, ArgConstraint> | null {
  try {
    const parsed = JSON.parse(row.constraints) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, ArgConstraint>;
  } catch {
    return null;
  }
}

export interface GrantMatchResult {
  readonly matches: boolean;
  /** Why it did not match, for the console's dry-run preview. */
  readonly reason: string;
}

/**
 * Whether this grant covers this call.
 *
 * A grant whose constraints reject the arguments is *not a match*, which means
 * the caller falls through to ordinary approval. It must never turn into a
 * denial: a narrow pre-approval exists to save a human some clicks, and letting
 * it block a call the human would have waved through would make adding one
 * actively harmful.
 */
/**
 * Whether a grant can apply to this tool at all, before any call's arguments
 * are weighed.
 *
 * Split out for a reader with no call in front of them -- a preview of a grant
 * that does not exist yet. Asking `grantMatches` instead means handing it an
 * empty call, and an empty call breaks every value bound the grant has ("x is
 * bounded by policy but absent"), so the more carefully a grant was written
 * the less it would appear to cover. What its bounds then do to a real call is
 * a separate question, and `grantBoundGaps` is the honest half of it.
 */
export function grantCoversTool(row: StandingGrantRow, tool: string, effect: Effect | null): GrantMatchResult {
  if (!globMatch(row.tool_match, tool)) {
    return { matches: false, reason: `tool "${tool}" does not match "${row.tool_match}"` };
  }
  if (row.effect !== null && row.effect !== effect) {
    return { matches: false, reason: `grant covers ${row.effect} calls, this one is ${effect ?? "unclassified"}` };
  }
  return { matches: true, reason: `covered by standing grant ${row.id}` };
}

/**
 * The arguments a call sends that a closed grant names nowhere: `force: true`
 * added to an approved push, a new key inside an approved object (R2 N4), or
 * a new key inside one item of an approved list (`items[0].price`, R2 round
 * 3). Every place a value sits must be named by a bound written for exactly
 * that place: a bound on a list (`items: { maxItems: 1 }`) says how long it
 * may be, not what its items may hold. A value that sends "nothing" -- null,
 * an empty list or object -- is still sent: the server receives it.
 */
export function addedArgs(args: Record<string, unknown>, constraints: Record<string, ArgConstraint>): string[] {
  const named: ConcreteSegment[][] = [];
  // A list pinned whole (`same_items`) names everything inside it: its items are compared whole, keys and all.
  const whole: ConcreteSegment[][] = [];
  for (const [spec, c] of Object.entries(constraints)) {
    const parsed = parseArgPath(spec);
    if (!parsed.ok) continue;
    for (const match of resolveArgPath(args, parsed.segments)) {
      named.push([...match.path]);
      if (c.same_items !== undefined) whole.push([...match.path]);
    }
  }
  const same = (a: readonly ConcreteSegment[], b: readonly ConcreteSegment[]) => a.length === b.length && a.every((seg, i) => seg === b[i]);
  const under = (leaf: readonly ConcreteSegment[], list: readonly ConcreteSegment[]) =>
    leaf.length >= list.length && list.every((seg, i) => seg === leaf[i]);
  return leafPaths(args)
    .filter((leaf) => !named.some((path) => same(leaf.path, path)) && !whole.some((path) => under(leaf.path, path)))
    .map((leaf) => formatPath(leaf.path));
}

/**
 * A grant "don't ask again" made before list items were pinned whole (R2
 * round 4, R4-1). It bounded each field of a list's items on its own
 * (`transfers[].to`, `transfers[].amount`), so approved items could be
 * re-paired, repeated or swapped: approving 5 to alice and 1 to bob released
 * 5 to bob. A remembered grant with a bound inside a list that is not pinned
 * whole releases nothing now; the next call asks, and can be remembered again.
 */
export function hasLooseListItems(row: Pick<StandingGrantRow, "reason" | "constraints">): boolean {
  if (!/^remembered while approving\b/.test(row.reason)) return false;
  let constraints: Record<string, ArgConstraint>;
  try {
    constraints = JSON.parse(row.constraints) as Record<string, ArgConstraint>;
  } catch {
    return false;
  }
  if (constraints === null || typeof constraints !== "object") return false;
  return Object.keys(constraints).some((spec) => {
    const at = spec.indexOf("[]");
    if (at < 0) return false;
    const list = spec.slice(0, at);
    return constraints[list]?.same_items === undefined;
  });
}

/**
 * A grant "don't ask again" made in an older build, which wrote it open. It is
 * now read as covering only the arguments it names -- with none named, only a
 * call with no arguments -- so it is shown as needing a fresh approval rather
 * than as covering "any arguments" (R3 round 3).
 */
export function isOlderRemembered(row: Pick<StandingGrantRow, "closed" | "reason">): boolean {
  return !row.closed && /^remembered while approving\b/.test(row.reason);
}

/** True when a key named `__proto__` sits anywhere in the arguments (it can't be compared safely). */
export function hasProtoKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasProtoKey);
  if (value !== null && typeof value === "object") {
    return Object.keys(value).some((k) => k === "__proto__" || hasProtoKey((value as Record<string, unknown>)[k]));
  }
  return false;
}

export function grantMatches(
  row: StandingGrantRow,
  tool: string,
  effect: Effect | null,
  args: Record<string, unknown>
): GrantMatchResult {
  const covers = grantCoversTool(row, tool, effect);
  if (!covers.matches) return covers;
  const constraints = grantConstraints(row);
  if (constraints === null) {
    return { matches: false, reason: "the grant's stored constraints are unreadable" };
  }
  if (hasProtoKey(args)) {
    return { matches: false, reason: "this call sends an argument named __proto__, so no pre-approval releases it" };
  }
  if (hasLooseListItems(row)) {
    return {
      matches: false,
      reason: "this pre-approval was made by an older version, which did not keep the items of a list together, so it is asked about again"
    };
  }
  const violations = checkArgConstraints(args, constraints);
  if (violations.length > 0) {
    return {
      matches: false,
      reason: violations.map((v) => `${v.arg}: ${v.message}`).join("; ")
    };
  }
  /*
   * A grant remembered from one approval by an older build was written open:
   * it covered any arguments, or any argument it didn't name. It is read the
   * way "Approve and don't ask again" is meant now, so a call that goes past
   * what was approved is asked about again rather than released (R3 NEW-3).
   */
  if (row.closed || isOlderRemembered(row)) {
    const added = addedArgs(args, constraints);
    if (added.length > 0) {
      return {
        matches: false,
        reason: `this call sends ${added.join(", ")}, which the approved call did not, so it is asked about again`
      };
    }
  }
  return { matches: true, reason: `covered by standing grant ${row.id}` };
}

/**
 * Whether a grant's own constraints bound every one of the given arguments.
 *
 * `held` is the list of arguments that broke a rule's bound: concrete paths
 * such as `transfer.amount` or `items[3].qty`, or the bound's own path
 * (`amount`) when the argument was absent. An argument is bounded by the grant
 * when one of its constraints says something about a value -- presence alone
 * does not count -- and either is written against that exact path, or resolves
 * in this call to that argument or to a container it sits inside.
 *
 * "Says something about a value" is `boundsValue`, so a constraint that only
 * requires the argument to be sent does not make the grant its author's
 * statement of how far past the rule a call may go.
 */
export function grantBoundsArgs(
  row: StandingGrantRow,
  args: Record<string, unknown>,
  held: readonly string[]
): boolean {
  const constraints = grantConstraints(row);
  if (constraints === null) return false;

  const bounded: string[] = [];
  for (const [spec, c] of Object.entries(constraints)) {
    if (!boundsValue(c)) continue;
    bounded.push(spec);
    const parsed = parseArgPath(spec);
    if (!parsed.ok) continue;
    for (const match of resolveArgPath(args, parsed.segments)) bounded.push(formatPath(match.path));
  }
  return held.every((arg) =>
    bounded.some((path) => arg === path || arg.startsWith(`${path}.`) || arg.startsWith(`${path}[`))
  );
}

/**
 * Which of a rule's bounds a grant would not release a call for.
 *
 * `grantBoundsArgs` answers this for one call, from the arguments it actually
 * sent. A reviewer about to create a grant has no call in front of them, so
 * this answers the same question from the two sets of bounds alone: a rule
 * bound that the grant says nothing about is one that will still stop a call
 * and still ask a person, however well the grant matches the tool.
 *
 * Without it a preview reads "covers: yes" for a tool whose every interesting
 * call the grant will not release -- a preview that promises what enforcement
 * then refuses, which is worse than no preview.
 *
 * Both sides are patterns (`items[].qty`), compared as `grantBoundsArgs`
 * compares a resolved path: the same spec, or a container the rule's bound
 * sits inside.
 */
export function grantBoundGaps(
  grantConstraints: Record<string, ArgConstraint> | null,
  ruleArgs: Record<string, ArgConstraint> | undefined
): string[] {
  const ruleBounded = Object.entries(ruleArgs ?? {})
    .filter(([, c]) => boundsValue(c))
    .map(([spec]) => spec);
  if (ruleBounded.length === 0) return [];

  const granted = Object.entries(grantConstraints ?? {})
    .filter(([, c]) => boundsValue(c))
    .map(([spec]) => spec);

  return ruleBounded.filter(
    (spec) => !granted.some((g) => spec === g || spec.startsWith(`${g}.`) || spec.startsWith(`${g}[`))
  );
}

/** True when the grant can still release a call, ignoring argument matching. */
export function grantIsLive(row: StandingGrantRow, now = Date.now()): boolean {
  if (row.state !== "active") return false;
  if (row.expires_at <= now) return false;
  return row.max_uses === null || row.uses < row.max_uses;
}
