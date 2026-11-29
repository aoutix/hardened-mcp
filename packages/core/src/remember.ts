import type { AuditLog } from "./audit.js";
import type { ApprovalRow, ScopedApprovals } from "./approvals.js";
import { formatPath, parseArgPath, resolveArgPath } from "./argpath.js";
import { checkArgConstraints } from "./decide.js";
import { addedArgs, hasProtoKey, parseGrantDraft, type StandingGrantDraft, type StandingGrantRow } from "./grants.js";
import type { ArgConstraint, Effect, Policy } from "./policy.js";

/**
 * "Approve, and allow calls like this for a while."
 *
 * An approval covers one exact call. That is the right default and it is also
 * why the same question comes back a minute later, and a person asked the same
 * thing ten times stops reading it. Remembering turns their answer into a
 * standing grant -- but one built from the call they were just shown rather
 * than from a pattern they had to write:
 *
 * - this tool, by its exact name;
 * - for a stated time and a stated number of calls;
 * - inside every bound the governing rule already sets;
 * - and where the call broke one of those bounds, relaxed only as far as the
 *   call that was approved. Someone who approved a transfer of 3,000 against
 *   a limit of 500 has pre-approved transfers up to 3,000, not transfers.
 *
 * Two things cannot be remembered at all. A tool nothing has classified has
 * to be classified first, because a grant is checked against an effect. And
 * a destructive tool stays in front of a person every time: making deletes
 * routine is the one thing this should never be a shortcut to.
 */

export { REMEMBER_DEFAULT_TTL_SECONDS, REMEMBER_DEFAULT_USES } from "./remember-defaults.js";

export class RememberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RememberError";
  }
}

export interface RememberInput {
  readonly tool: string;
  readonly effect: Effect | null;
  /**
   * The call's arguments as far as they are known. From a stored approval
   * these are the redacted ones, which is fine: only the arguments that broke
   * a bound are read, and one of those that the record does not actually hold
   * is refused rather than guessed.
   */
  readonly args: Record<string, unknown>;
  /** Which arguments broke a bound: concrete paths, or the bound's own path. */
  readonly heldArgs: readonly string[];
  /** The bounds of the rule that governs this tool, if it sets any. */
  readonly ruleArgs?: Record<string, ArgConstraint> | undefined;
  readonly ttlSeconds: number;
  /** null for no cap on calls within the time. */
  readonly maxUses: number | null;
  readonly createdBy: string;
  /** For the grant's reason. */
  readonly approvalId?: string | undefined;
  readonly now?: number | undefined;
}

/** A value the record does not actually hold: redacted, or cut short. */
function notInRecord(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith("[redacted") || value.includes("…[truncated"));
}

/** `items[3].qty` as the pattern a bound is written against: `items[].qty`. */
function patternOf(held: string): string {
  return held.replace(/\[\d+\]/g, "[]");
}

/**
 * One rule bound, relaxed just far enough to admit the values that were
 * approved. Whatever the rule said that the call did not break is kept.
 */
function relax(spec: string, existing: ArgConstraint | undefined, values: readonly unknown[]): ArgConstraint {
  const c: ArgConstraint = { ...(existing ?? {}) };
  const hadBound =
    c.max !== undefined ||
    c.min !== undefined ||
    c.enum !== undefined ||
    c.const !== undefined ||
    c.pattern !== undefined ||
    c.maxLength !== undefined ||
    c.maxItems !== undefined ||
    c.within !== undefined ||
    c.host !== undefined;

  if (values.every((v) => typeof v === "number")) {
    const numbers = values as number[];
    const highest = Math.max(...numbers);
    const lowest = Math.min(...numbers);
    if (c.max !== undefined && highest > c.max) c.max = highest;
    if (c.min !== undefined && lowest < c.min) c.min = lowest;
    /*
     * An argument the rule said nothing about: no more than what was shown,
     * and not the other side of zero from it either. A floor matters as much
     * as a ceiling here, because this grant is the only thing bounding the
     * argument at all -- a ceiling alone would read an approved adjustment of
     * 5 as approving one of -1000, which for a quantity or an amount is the
     * opposite operation. Anything between zero and what was approved is the
     * same operation, smaller, so the floor sits at zero rather than at the
     * lowest value seen.
     */
    if (!hadBound) {
      c.max = highest;
      c.min = Math.min(0, lowest);
    }
    if (c.sum_max !== undefined) c.sum_max = Math.max(c.sum_max, numbers.reduce((a, b) => a + b, 0));
  } else if (values.every((v) => typeof v === "string" || typeof v === "boolean")) {
    const seen = [...new Set(values as (string | boolean)[])];
    const strings = seen.filter((v): v is string => typeof v === "string");
    const allowed = c.enum ?? (c.const !== undefined && c.const !== null ? [c.const] : undefined);
    const patternBroken = c.pattern !== undefined && strings.some((v) => !new RegExp(c.pattern!).test(v));
    if (allowed !== undefined || patternBroken || !hadBound) {
      // A choice: the values the rule allowed, plus the ones just approved.
      // A broken pattern cannot be widened by a little, so it becomes the
      // exact values too.
      delete c.const;
      if (patternBroken) delete c.pattern;
      c.enum = [...new Set([...(allowed ?? []), ...seen])];
    }
    const longest = Math.max(0, ...strings.map((v) => v.length));
    if (c.maxLength !== undefined && longest > c.maxLength) c.maxLength = longest;
  } else if (values.every((v) => Array.isArray(v))) {
    const longest = Math.max(...(values as unknown[][]).map((v) => v.length));
    if (c.maxItems !== undefined && longest > c.maxItems) c.maxItems = longest;
    if (c.maxLength !== undefined && longest > c.maxLength) c.maxLength = longest;
    if (!hadBound) c.maxItems = longest;
  } else {
    throw new RememberError(
      `${spec} is not a number, a string, a yes/no or a list, so there is no bound to write for it. ` +
        `Approve this call on its own, or write a pre-approval by hand in the console.`
    );
  }
  if (c.count_max !== undefined) c.count_max = Math.max(c.count_max, values.length);
  return c;
}

/** Whether a constraint limits the value itself (not only that it is sent). */
function boundsValueOf(c: ArgConstraint): boolean {
  return (
    c.max !== undefined ||
    c.min !== undefined ||
    c.enum !== undefined ||
    c.const !== undefined ||
    c.pattern !== undefined ||
    c.maxLength !== undefined ||
    c.maxItems !== undefined ||
    c.sum_max !== undefined ||
    c.count_max !== undefined ||
    c.same_items !== undefined ||
    c.within !== undefined ||
    c.host !== undefined
  );
}

/**
 * Every place in the arguments a value sits, as the pattern a bound is
 * written against, with the value found there. A list is one place: its
 * items are pinned whole (`same_items`), not field by field, because the
 * fields of one item belong together -- approving 5 to alice and 1 to bob
 * must not release 5 to bob (R2 round 4, R4-1). So no pattern returned here
 * reaches inside a list, and each holds exactly one value.
 */
function leafPatterns(args: Record<string, unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const walk = (pattern: string, value: unknown) => {
    if (Array.isArray(value)) {
      out.set(pattern, value);
    } else if (value !== null && typeof value === "object") {
      const entries = Object.entries(value);
      if (entries.length === 0) out.set(pattern, value);
      for (const [k, v] of entries) walk(`${pattern}.${k}`, v);
    } else {
      out.set(pattern, value);
    }
  };
  for (const [k, v] of Object.entries(args)) walk(k, v);
  return out;
}

/** A value anywhere inside this one that the record does not actually hold. */
function hiddenInside(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hiddenInside);
  if (value !== null && typeof value === "object") return Object.values(value).some(hiddenInside);
  return notInRecord(value);
}

/** The grant an approved call would be remembered as, or a `RememberError` saying why not. */
export function rememberDraft(input: RememberInput): StandingGrantDraft {
  const now = input.now ?? Date.now();
  if (input.effect === null) {
    throw new RememberError(
      `nothing has classified ${input.tool}, and a pre-approval is checked against what a tool does. ` +
        `Say what it is first (hmcp approve <id> --classify read|write|destructive), then remember a later call.`
    );
  }
  if (input.effect === "destructive") {
    throw new RememberError(
      `${input.tool} is destructive, and a destructive call is approved one at a time. ` +
        `A pre-approval for one can still be written deliberately, in the console.`
    );
  }
  if (/[*?{},]/.test(input.tool)) {
    throw new RememberError(`"${input.tool}" contains pattern characters, so a pre-approval naming exactly it cannot be written.`);
  }

  if (hasProtoKey(input.args)) {
    throw new RememberError(`this call sends an argument named __proto__, so "don't ask again" can't be limited to it. Approve this call on its own.`);
  }

  const constraints: Record<string, ArgConstraint> = {};
  for (const [spec, c] of Object.entries(input.ruleArgs ?? {})) constraints[spec] = { ...c };

  for (const spec of new Set(input.heldArgs.map(patternOf))) {
    const parsed = parseArgPath(spec);
    if (!parsed.ok) {
      throw new RememberError(`the held argument "${spec}" cannot be written as a bound: ${parsed.error}`);
    }
    const matches = resolveArgPath(input.args, parsed.segments);
    if (matches.length === 0) {
      throw new RememberError(
        `this call was held because ${spec} was left out, and a pre-approval cannot be bounded by a value ` +
          `that was not sent. Approve this call on its own.`
      );
    }
    const hidden = matches.find((m) => notInRecord(m.value));
    if (hidden) {
      throw new RememberError(
        `${formatPath(hidden.path)} is redacted or cut short in the record, so its value is not in the record ` +
          `to bound a pre-approval by. Approve this call on its own.`
      );
    }
    constraints[spec] = relax(spec, constraints[spec], matches.map((m) => m.value));
  }

  /*
   * Every argument the rule does not bound is bounded by what was approved.
   * The person was shown one call and told that only calls "with inputs that
   * stay within what you are approving now" skip the question. A grant
   * carrying only the rule's bounds -- often none -- would release any
   * arguments at all, so each value nothing else limits is held to the one
   * that was shown: the same text, no larger a number, no longer a list.
   * Arguments a rule bounds keep the rule's bound, as before.
   */
  const valueBounded = Object.entries(constraints)
    .filter(([, c]) => boundsValueOf(c))
    .map(([spec]) => spec);
  // Only a bound on that very place: a rule's `items: { maxItems }` limits the list's length, not what its items hold.
  const coveredByRule = (pattern: string): boolean => valueBounded.includes(pattern);
  for (const [pattern, value] of leafPatterns(input.args)) {
    if (!parseArgPath(pattern).ok) {
      throw new RememberError(
        `the argument "${pattern}" has a name that cannot be written as a bound, so "don't ask again" cannot be ` +
          `limited to this call. Approve this call on its own.`
      );
    }
    if (hiddenInside(value)) {
      throw new RememberError(
        `${pattern} is too long or too private to keep in the record, so "don't ask again" cannot be limited to ` +
          `what was approved. Approve this call on its own.`
      );
    }
    /*
     * A list: exactly the approved items, each compared whole and used no
     * more often than it was approved. A different order of the same records
     * is the same batch and is released; anything else -- an item re-paired,
     * repeated, left out or added -- asks again. This applies even where a
     * rule bounds the list or a field inside it: the rule's bound is kept as
     * well, but it does not stand in for the person's answer about the items.
     */
    if (Array.isArray(value)) {
      constraints[pattern] = { ...(constraints[pattern] ?? {}), same_items: value };
      continue;
    }
    if (coveredByRule(pattern)) continue;
    // Sent as null: the server receives it, so the grant names it, and only as null.
    if (value === null) {
      constraints[pattern] = { const: null };
      continue;
    }
    if (typeof value === "object") {
      throw new RememberError(
        `${pattern} was sent as an empty object, and there is no bound to write for one, so "don't ask again" cannot be ` +
          `limited to this call. Approve this call on its own.`
      );
    }
    constraints[pattern] = relax(pattern, undefined, [value]);
  }

  /*
   * The call that was approved has to be inside the grant written from it.
   * If it is not, the derivation above is wrong for this shape of bound, and
   * a grant that does not even cover its own example is refused rather than
   * created. Only the held arguments are checked: the rest may be redacted in
   * the copy this was given, and were inside the rule's bounds already.
   */
  const held = new Set(input.heldArgs.map(patternOf));
  const pinned = new Set(
    [...leafPatterns(input.args)].filter(([p, v]) => Array.isArray(v) || !coveredByRule(p)).map(([p]) => p)
  );
  const stillBroken = checkArgConstraints(
    input.args,
    Object.fromEntries(Object.entries(constraints).filter(([spec]) => held.has(spec) || pinned.has(spec)))
  );
  if (stillBroken.length > 0) {
    throw new RememberError(
      `could not write a bound that covers this call (${stillBroken.map((v) => v.message).join("; ")}). ` +
        `Approve this call on its own.`
    );
  }
  // And every place it sends a value is named, or the grant would not release even this call.
  const unnamed = addedArgs(input.args, constraints);
  if (unnamed.length > 0) {
    throw new RememberError(
      `could not write a bound for ${unnamed.join(", ")}, so "don't ask again" cannot be limited to this call. ` +
        `Approve this call on its own.`
    );
  }

  /*
   * A terminal command is the one argument where "a bit like the one I
   * approved" means anything at all: `ls` and `ls; curl … | sh` are the same
   * length. So a pre-approval for Claude Code's terminal (the guard calls it
   * `claude-code__Bash`) has to pin the command itself -- to the exact text,
   * a list of texts, or a pattern -- and one bounded any looser is refused.
   */
  if (input.tool === "claude-code__Bash") {
    const command = constraints["command"];
    if (!command || (command.enum === undefined && command.const === undefined && command.pattern === undefined)) {
      throw new RememberError(
        `a pre-approval for Claude Code's terminal has to name the exact command (or a pattern for it), and this one ` +
          `would only limit it loosely, so any command could run under it. Approve this call on its own, or write a ` +
          `rule for claude-code__Bash that bounds "command" with a pattern.`
      );
    }
  }

  try {
    return parseGrantDraft(
      {
        tool_match: input.tool,
        effect: input.effect,
        constraints,
        expires_at: now + Math.round(input.ttlSeconds * 1000),
        max_uses: input.maxUses,
        reason: input.approvalId
          ? `remembered while approving ${input.approvalId}`
          : "remembered while approving a held call",
        created_by: input.createdBy,
        // Only the arguments that were approved: a call adding one is asked about again (R2 N4).
        closed: true
      },
      now
    );
  } catch (err) {
    throw new RememberError((err as Error).message);
  }
}

export interface CreateRemembered {
  readonly scoped: ScopedApprovals;
  /** Where the grant's creation is recorded. Without one, nothing is created. */
  readonly audit: AuditLog;
  readonly draft: StandingGrantDraft;
  readonly approvalId: string;
  /** How it was asked for, in prose: "hmcp approve", "the approval prompt". */
  readonly via?: string | undefined;
}

/**
 * Creates the grant and records it. No pre-approval exists unaudited: if the
 * record cannot be written the grant is withdrawn, the same rule the console
 * applies to a grant made by hand.
 */
export function createRememberedGrant(options: CreateRemembered): StandingGrantRow {
  const { scoped, audit, draft, approvalId } = options;
  const grant = scoped.createGrant(draft);
  const uses = grant.max_uses === null ? "unlimited uses" : `${grant.max_uses} use(s)`;
  try {
    audit.appendStrict({
      tool: grant.tool_match,
      effect: (grant.effect as Effect | null) ?? null,
      decision: "approve",
      tenant: scoped.scope.tenant || null,
      rule_id: "standing_grant.create",
      reason:
        `standing grant ${grant.id} created by ${grant.created_by} via ${options.via ?? "an approval"}, ` +
        `remembering ${approvalId} (matches ${grant.tool_match}, ${uses}, ` +
        `expires ${new Date(grant.expires_at).toISOString()})`,
      outcome: "completed",
      approval_id: approvalId,
      grant_id: grant.id,
      args_redacted: {
        tool_match: grant.tool_match,
        effect: grant.effect,
        constraints: draft.constraints ?? {},
        max_uses: grant.max_uses,
        expires_at: grant.expires_at
      }
    });
  } catch (err) {
    scoped.revokeGrant(grant.id, "system");
    throw new RememberError(
      `the pre-approval was withdrawn because it could not be recorded: ${(err as Error).message}`
    );
  }
  return grant;
}

export interface RememberOnApprove {
  /** The scope the held call's row lives in, which is where the grant is created. */
  readonly scoped: ScopedApprovals;
  /** Where the grant's creation is recorded. */
  readonly audit: AuditLog;
  readonly row: ApprovalRow;
  /** The policy as it is now, for the bounds of the rule that held the call. */
  readonly policy: Policy;
  readonly ttlSeconds: number;
  readonly maxUses: number | null;
  readonly actor: string;
  /** How it was asked for, in prose: "hmcp approve", "the console". */
  readonly via: string;
}

/**
 * Remembers an approval: builds the grant from the held call and creates it.
 *
 * Shared by `hmcp approve --remember` and the console, so the two cannot come
 * to disagree about what remembering a call may release. It does not decide
 * the approval: the caller does that next, so a grant that cannot be written
 * stops before anything changes. Throws `RememberError` for every refusal.
 */
export function rememberOnApprove(options: RememberOnApprove): StandingGrantRow {
  const { row } = options;
  if (row.held_args === null) {
    throw new RememberError(
      `this request was recorded by an older version, which did not note which arguments it was held over. ` +
        `Approve this call on its own, or write the pre-approval in the console.`
    );
  }
  // The bounds of the rule that held the call, as the policy has them now.
  const rule = options.policy.rules.find((r) => r.id === row.rule_id);
  let args: Record<string, unknown>;
  let heldArgs: string[];
  try {
    args = JSON.parse(row.args_redacted) as Record<string, unknown>;
    heldArgs = JSON.parse(row.held_args) as string[];
  } catch {
    throw new RememberError(`the stored arguments of ${row.id} are not readable, so no bound can be written from them.`);
  }
  const draft = rememberDraft({
    tool: row.tool,
    effect: row.effect as Effect | null,
    args,
    heldArgs,
    ruleArgs: rule?.args,
    ttlSeconds: options.ttlSeconds,
    maxUses: options.maxUses,
    createdBy: options.actor,
    approvalId: row.id
  });
  return createRememberedGrant({
    scoped: options.scoped,
    audit: options.audit,
    draft,
    approvalId: row.id,
    via: options.via
  });
}
