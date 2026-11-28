import { globMatch } from "./glob.js";
import {
  formatPath,
  hasWildcard,
  isAtOrUnder,
  leafPaths,
  parseArgPath,
  resolveArgPath,
  type ConcreteSegment
} from "./argpath.js";
import { EXPOSURE_AGENT_NOTICE, EXPOSURE_RULE } from "./exposure.js";
import { pathWithin, urlHostAllowed } from "./within-host.js";
import type { ArgConstraint, Effect, Policy, Rule, TenantConfig } from "./policy.js";

/**
 * `reason` is what the audit log records. `agentReason`, where a decision sets
 * one, is what the caller is told instead.
 *
 * They are usually the same and the field is usually absent. It exists because
 * one of them is not: a refusal naming the operator who switched a tool off,
 * and the free text they typed, is the right thing to keep in the record and
 * the wrong thing to hand a model. Defaulting `agentReason` to `reason` keeps
 * every other decision unchanged, so the split costs nothing where it does not
 * matter.
 */
interface DecisionBase {
  readonly effect: Effect | null;
  readonly ruleId: string;
  readonly reason: string;
  readonly agentReason?: string;
  /**
   * The individual bounds this call failed, when a bound is what produced the
   * decision. Carried separately from `reason` so a reviewer can be shown
   * which bound was exceeded and by how much, rather than one concatenated
   * sentence -- and because `args_redacted` on a held call may not contain the
   * bounded value at all.
   */
  readonly violations?: readonly string[];
  /**
   * Which arguments those violations are about, as concrete paths
   * (`transfer.amount`, `items[3].qty`), or the bound's own path where the
   * argument was absent.
   *
   * For whatever decides whether something other than a human may release the
   * hold: a standing grant has to have bounded these itself.
   */
  readonly heldArgs?: readonly string[];
}

export type Decision =
  | ({ readonly kind: "allow" } & DecisionBase)
  | ({ readonly kind: "approve" } & DecisionBase)
  | ({ readonly kind: "deny" } & DecisionBase);

export interface TenantContext {
  /** The tenant bound to the running credential. */
  readonly expected: string | undefined;
  /**
   * A tenant value present in the agent-supplied arguments. For generated
   * servers this should always be absent, because the field is stripped from
   * the agent-facing schema; its presence here is a defense-in-depth check that
   * matters most for the gateway, where schemas are not ours to control.
   */
  readonly supplied?: string | undefined;
}

export interface DecideInput {
  readonly tool: string;
  /** Declared effect from a manifest or upstream annotation; undefined means unclassified. */
  readonly effect?: Effect | undefined;
  readonly args?: Record<string, unknown> | undefined;
  /**
   * There is no call to judge: describe what this tool's posture is, rather
   * than what would happen to a call carrying no arguments.
   *
   * The console asks exactly this question for every tool it lists, and the
   * two are not the same question. A rule bounding `amount` refuses a call
   * that omits it, because the upstream would apply its own default -- but
   * reporting a bounded tool as "refused" in a listing where no arguments
   * exist describes a tool nobody can call, which is false. With this set,
   * bounds are not weighed and the caller is expected to say separately that
   * the tool is bounded.
   */
  readonly argsUnknown?: boolean | undefined;
  readonly policy: Policy;
  readonly tenant?: TenantContext | undefined;
  /**
   * An exposure override from the console has switched this tool off.
   *
   * Looked up by the caller rather than here, because that is a read from the
   * approvals database and `decide()` stays pure and synchronous. It can only
   * ever refuse: there is no value of this that permits a call the rules below
   * would have refused.
   */
  readonly disabled?: boolean | undefined;
  /** Why it was switched off, for the refusal handed back to the agent. */
  readonly disabledReason?: string | undefined;
}

const POSTURE_RULE = "defaults.mode";
export const UNCLASSIFIED_RULE = "defaults.on_unclassified";
const TENANT_RULE = "tenant.on_mismatch";

/**
 * What the caller is told when a bound refuses or holds a call. Deliberately
 * says nothing about which bound or what the limit is.
 */
export const BOUNDS_AGENT_NOTICE = "arguments are outside the bounds policy sets for this tool";

/**
 * The same, when what was wrong is only that a path is outside the folders the
 * person shared: said in those words, so the AI can tell them plainly (UT4 N3).
 * It still names neither the path nor the folders.
 */
export const OUTSIDE_FOLDER_AGENT_NOTICE = "that is outside the folders the person chose to share with this server";

/**
 * What the caller is told when a tool has no effect classification, which is
 * the one refusal in this product that is nobody's decision -- it is the
 * absence of one. So it is the one that should say how to make a decision.
 */
export function unclassifiedAgentReason(tool: string): string {
  return (
    `nothing has said what this tool does, so the toolbox refuses it rather than guessing. ` +
    `The person can say what it does in the hardened-mcp console, on the Tools page; nothing needs to be ` +
    `typed in a terminal. (For developers: hmcp-gateway rule ${tool})`
  );
}

/** Rules written from a ready-made rule pack, as opposed to a person's own. */
export function isPackRule(id: string): boolean {
  return id.startsWith("pack-");
}

const STRICTNESS: Record<Decision["kind"], number> = { allow: 0, approve: 1, deny: 2 };

/** First rule whose glob matches, or undefined. */
function firstMatch(rules: readonly Rule[], tool: string): Rule | undefined {
  return rules.find((r) => globMatch(r.match, tool));
}

/**
 * Resolves the effective classification. A matching rule that carries an
 * `effect` reclassifies the tool - that is how a `POST /search` gets moved into
 * the read bucket deliberately, by a named rule, rather than by a heuristic.
 */
export function resolveEffect(input: DecideInput): Effect | null {
  const rule = firstMatch(input.policy.rules, input.tool);
  return rule?.effect ?? input.effect ?? null;
}

export interface ConstraintViolation {
  /** The concrete path the violation is about: `items[3].qty`, not `items[].qty`. */
  readonly arg: string;
  readonly message: string;
  /** Set when the value was a path outside its `within` folders. */
  readonly outsideFolder?: true;
}

/**
 * Whether a resolved path lands on a value the policy keeps out of the record.
 * Matched on any segment of the path, not only the last: a value under a
 * redacted parent is redacted too, the same way `redactArgs` treats a subtree.
 */
function redactionTest(redactKeys: readonly string[]): (path: readonly ConcreteSegment[]) => boolean {
  if (redactKeys.length === 0) return () => false;
  const wanted = new Set(redactKeys.map((k) => k.toLowerCase()));
  return (path) => path.some((seg) => typeof seg === "string" && wanted.has(seg.toLowerCase()));
}

/** True when a constraint says anything about a value, as opposed to only its presence. */
function boundsAValue(c: ArgConstraint): boolean {
  return (
    c.max !== undefined ||
    c.min !== undefined ||
    c.enum !== undefined ||
    c.pattern !== undefined ||
    c.maxLength !== undefined ||
    c.maxItems !== undefined ||
    c.const !== undefined ||
    c.same_items !== undefined ||
    c.within !== undefined ||
    c.host !== undefined
  );
}

/**
 * One value written so that two values get the same text exactly when they
 * are the same call: object keys in sorted order, types kept apart (`5` and
 * `"5"`, `true` and `1`), and a list of objects or lists compared as a
 * multiset -- its items sorted -- because a batch of records sent in another
 * order is the same batch. A list holding any plain value keeps its order:
 * `["cp", "a", "b"]` and `["cp", "b", "a"]` copy in opposite directions.
 *
 * Recursive on purpose. A value nested past the stack throws a `RangeError`,
 * and the caller treats a throw as "not covered" (it fails closed).
 */
export function comparableValue(value: unknown): string {
  if (Array.isArray(value)) {
    const parts = value.map(comparableValue);
    const positional = value.some((v) => v === null || typeof v !== "object");
    return `[${(positional ? parts : [...parts].sort()).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${comparableValue(record[k])}`).join(",")}}`;
  }
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : `#${String(value)}`;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return JSON.stringify(value);
  // undefined, a function, a bigint: nothing JSON sends, so nothing an approval can match.
  return `?${typeof value}`;
}

/** True when `value` is a list holding exactly the approved items (see `comparableValue`). */
export function sameItems(value: unknown, approved: readonly unknown[]): boolean {
  return Array.isArray(value) && comparableValue(value) === comparableValue(approved);
}

/**
 * Checks one resolved value against one constraint.
 *
 * `null` is a value here, not an absence. A tool where `filter: null` means
 * "every record" is one where treating null as nothing to check leaves the
 * widest possible call unbounded.
 */
function checkConstraint(
  arg: string,
  value: unknown,
  c: ArgConstraint,
  redacted: boolean
): ConstraintViolation | null {
  const fail = (message: string): ConstraintViolation => ({ arg, message });
  /*
   * A violation message names the offending value, because that is what a
   * reviewer needs in order to decide. For an argument the policy redacts it
   * must not: the message goes into the audit log and in front of a human, and
   * `audit.redact` saying to keep a value out of the record has to mean that
   * wherever the value would otherwise appear.
   */
  const show = (v: unknown): string => (redacted ? "<redacted>" : JSON.stringify(v));
  const shown = show(value);

  if (c.const !== undefined && value !== c.const) {
    return fail(`${arg} must equal ${JSON.stringify(c.const)}`);
  }
  if (c.same_items !== undefined && !sameItems(value, c.same_items)) {
    return fail(
      Array.isArray(value)
        ? `${arg} must hold exactly the ${c.same_items.length} item(s) that were approved, each as often as it was approved`
        : `${arg} must be a list of the items that were approved`
    );
  }
  if (c.enum && !c.enum.some((allowed) => allowed === value)) {
    return fail(`${arg}=${shown} is not one of ${JSON.stringify(c.enum)}`);
  }
  if (c.max !== undefined || c.min !== undefined) {
    // Not coerced by default. `Number("500")`, `Number(true)` and
    // `Number([500])` all produce a number that satisfies a bound, while the
    // upstream may read the value as a string, a flag or a list.
    if (typeof value !== "number" && !c.coerce) {
      return fail(`${arg} must be a number to be bounded by policy, and is ${typeofLabel(value)}`);
    }
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return fail(`${arg} must be numeric to be bounded by policy`);
    if (c.max !== undefined && n > c.max) return fail(`${arg}=${show(n)} exceeds the policy maximum of ${c.max}`);
    if (c.min !== undefined && n < c.min) return fail(`${arg}=${show(n)} is below the policy minimum of ${c.min}`);
  }
  if (c.within !== undefined) {
    const problem = pathWithin(value, c.within);
    if (problem) {
      // Only a real path that's elsewhere is "outside the folder"; a value that isn't a path is just wrong.
      return typeof value === "string" ? { ...fail(`${arg} ${problem}`), outsideFolder: true } : fail(`${arg} ${problem}`);
    }
  }
  if (c.host !== undefined) {
    const problem = urlHostAllowed(value, c.host);
    if (problem) return fail(`${arg} ${problem}`);
  }
  if (c.maxLength !== undefined) {
    const len = typeof value === "string" ? value.length : Array.isArray(value) ? value.length : undefined;
    if (len === undefined) return fail(`${arg} must be a string or array to be length-bounded`);
    if (len > c.maxLength) return fail(`${arg} length ${len} exceeds the policy maximum of ${c.maxLength}`);
  }
  if (c.maxItems !== undefined) {
    if (!Array.isArray(value)) return fail(`${arg} must be an array to be item-bounded`);
    if (value.length > c.maxItems) {
      return fail(`${arg} has ${value.length} items, exceeding the policy maximum of ${c.maxItems}`);
    }
  }
  if (c.pattern !== undefined) {
    if (typeof value !== "string") return fail(`${arg} must be a string to be pattern-matched`);
    let re: RegExp;
    try {
      re = new RegExp(c.pattern);
    } catch {
      // An unparseable pattern is a closed door, not an open one.
      return fail(`${arg} has an unparseable policy pattern`);
    }
    if (!re.test(value)) return fail(`${arg} does not match the required pattern`);
  }
  return null;
}

function typeofLabel(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Checks a call's arguments against a rule's bounds.
 *
 * Each key in `constraints` is an argument path, so a bound can reach a nested
 * or repeated value. A path that fans out is checked at every place it matches,
 * and the violation names the place rather than the pattern.
 */
export function checkArgConstraints(
  args: Record<string, unknown>,
  constraints: Record<string, ArgConstraint>,
  /** Argument names whose values must not appear in a violation message. */
  redactKeys: readonly string[] = []
): ConstraintViolation[] {
  const violations: ConstraintViolation[] = [];
  const isRedacted = redactionTest(redactKeys);

  for (const [spec, c] of Object.entries(constraints)) {
    const parsed = parseArgPath(spec);
    if (!parsed.ok) {
      // A path the policy loader would have rejected. Reached only through a
      // surface that stored one anyway, such as an older grant row, and a
      // bound nobody can evaluate is a closed door rather than an open one.
      violations.push({ arg: spec, message: `${spec} is not a usable argument path: ${parsed.error}` });
      continue;
    }

    const matches = resolveArgPath(args, parsed.segments);

    if (matches.length === 0) {
      if (c.required) {
        violations.push({ arg: spec, message: `${spec} is required by policy` });
        continue;
      }
      // A bound on a value that is not there is not satisfied by its absence:
      // the upstream applies its own default, which is the unbounded value the
      // bound existed to prevent. A fanned-out path is exempt -- no elements to
      // bound is not an absence, and that is what `maxItems` is for.
      if (!c.optional && !hasWildcard(parsed.segments) && boundsAValue(c)) {
        violations.push({
          arg: spec,
          message: `${spec} is bounded by policy but absent, so the upstream default would apply unbounded`
        });
      }
      continue;
    }

    for (const match of matches) {
      const v = checkConstraint(formatPath(match.path), match.value, c, isRedacted(match.path));
      if (v) violations.push(v);
    }

    if (c.count_max !== undefined && matches.length > c.count_max) {
      violations.push({
        arg: spec,
        message: `${spec} matched ${matches.length} values, exceeding the policy maximum of ${c.count_max}`
      });
    }
    if (c.sum_max !== undefined) {
      let total = 0;
      let numeric = true;
      for (const match of matches) {
        const n = typeof match.value === "number" ? match.value : Number(match.value);
        if (!Number.isFinite(n)) {
          numeric = false;
          break;
        }
        total += n;
      }
      if (!numeric) {
        violations.push({ arg: spec, message: `${spec} must be numeric everywhere to be totalled by policy` });
      } else if (total > c.sum_max) {
        const shownTotal = matches.some((m) => isRedacted(m.path)) ? "<redacted>" : String(total);
        violations.push({
          arg: spec,
          message: `${spec} totals ${shownTotal} across ${matches.length} values, exceeding the policy maximum of ${c.sum_max}`
        });
      }
    }
  }

  return violations;
}

/**
 * Arguments no constraint claims. This is what makes a bound a closed world
 * rather than a note about one field: with `amount` bounded and nothing said
 * about `force`, an open world passes `force: true` straight through.
 *
 * A constraint on a container claims everything beneath it, so bounding
 * `items` with `maxItems` does not leave every element unclaimed.
 */
export function findUnknownArgs(
  args: Record<string, unknown>,
  constraints: Record<string, ArgConstraint>
): string[] {
  const claimed: ConcreteSegment[][] = [];
  for (const spec of Object.keys(constraints)) {
    const parsed = parseArgPath(spec);
    if (!parsed.ok) continue;
    for (const match of resolveArgPath(args, parsed.segments)) {
      claimed.push([...match.path]);
    }
  }

  const unknown: string[] = [];
  for (const leaf of leafPaths(args)) {
    if (claimed.some((c) => isAtOrUnder(leaf.path, c))) continue;
    unknown.push(formatPath(leaf.path));
  }
  return unknown;
}

/** Collects the tenant-identifying names a policy cares about. */
export function tenantFieldNames(tenant: TenantConfig): string[] {
  return [tenant.field, ...tenant.aliases];
}

/**
 * Pulls an agent-supplied tenant value out of an argument object, matching the
 * canonical field name or any alias, case-insensitively.
 */
export function extractSuppliedTenant(
  args: Record<string, unknown> | undefined,
  tenant: TenantConfig
): string | undefined {
  if (!args) return undefined;
  const wanted = new Set(tenantFieldNames(tenant).map((f) => f.toLowerCase()));
  for (const [key, value] of Object.entries(args)) {
    if (!wanted.has(key.toLowerCase())) continue;
    if (value === undefined || value === null) continue;
    return String(value);
  }
  return undefined;
}

/**
 * The single decision point. Pure and synchronous by design: if enforcement
 * ever needed to reach the network to decide, that would be a hole, not a
 * feature. Generated servers and the gateway both route every call through
 * this function, so the two cannot drift apart.
 */
export function decide(input: DecideInput): Decision {
  const { policy, tool } = input;
  const args = input.args ?? {};
  const effect = resolveEffect(input);

  // 0. A tool switched off by an operator is refused before anything else is
  //    weighed, because nothing later can make it reachable again and a reason
  //    that names the switch is more useful than one that names a rule.
  if (input.disabled) {
    return {
      kind: "deny",
      effect,
      ruleId: EXPOSURE_RULE,
      reason: input.disabledReason ?? `tool "${tool}" is switched off`,
      // The log gets who, when and why; the agent gets only that it is off.
      agentReason: EXPOSURE_AGENT_NOTICE
    };
  }

  // 1. Tenant integrity comes first. A call that tries to name a tenant other
  //    than the credential's own is refused whatever the rules say about it.
  if (policy.tenant) {
    const expected = input.tenant?.expected;
    const supplied = input.tenant?.supplied ?? extractSuppliedTenant(args, policy.tenant);
    if (supplied !== undefined && expected !== undefined && supplied !== expected) {
      if (policy.tenant.on_mismatch === "deny") {
        return {
          kind: "deny",
          effect,
          ruleId: TENANT_RULE,
          reason: `tenant scope violation: call named ${policy.tenant.field}=${JSON.stringify(supplied)} but the credential is bound to a different tenant`
        };
      }
    }
    if (policy.tenant.required && expected === undefined) {
      return {
        kind: "deny",
        effect,
        ruleId: "tenant.required",
        reason: `tenant scoping is required but no value was resolved from ${policy.tenant.source.kind}`
      };
    }
  }

  // 2. Argument bounds, which are weighed before the classification is. A rule
  //    carrying bounds but no `effect` used to be skipped entirely for a tool
  //    the upstream never classified, because the unclassified return below
  //    came first - so the call was held with none of its bounds applied.
  //
  //    A refusal from a bound is returned here because it is the most
  //    restrictive answer available and nothing below can make it less so. A
  //    *hold* from a bound is left for step 4, where it cannot soften an
  //    unclassified tool that policy says to deny.
  const rule = firstMatch(policy.rules, tool);
  const bounds =
    rule && !input.argsUnknown ? boundsVerdict(rule, args, effect, policy.audit.redact) : null;
  if (bounds?.kind === "deny") return bounds;

  // 3. An unclassified tool is refused. This is what makes a newly added
  //    upstream tool safe by default rather than reachable by default.
  if (effect === null) {
    const kind = policy.defaults.on_unclassified === "approve" ? "approve" : "deny";
    return {
      kind,
      effect,
      ruleId: UNCLASSIFIED_RULE,
      reason: `tool "${tool}" has no effect classification; policy says ${policy.defaults.on_unclassified} for unclassified tools`,
      /*
       * The record's wording is for a reviewer reading the log; this is for
       * whoever has to act on the refusal, which is usually the caller or the
       * person watching it. The old message named the rule and stopped there,
       * so the most common refusal in the product was also the only one that
       * described a dead end.
       *
       * Unlike a bound violation -- where the limit is deliberately withheld,
       * because naming it makes a refusal an oracle a model can
       * binary-search -- there is nothing here to leak. The tool is advertised
       * in `tools/list`, the caller already knows its name, and "nobody has
       * said what this does" is not a fact about the data behind it.
       */
      agentReason: unclassifiedAgentReason(tool)
    };
  }

  // 4. First matching rule wins, but a bound it set is honored ahead of its
  //    decision - a rule that allows transfers under 500 must not allow one
  //    over it, and a rule that holds them must hold it.
  if (rule) {
    const own: Decision = bounds ?? {
      kind: rule.decision,
      effect,
      ruleId: rule.id,
      reason: rule.reason ?? `rule "${rule.id}" (${rule.match}) says ${rule.decision} for ${effect} tools`
    };
    /*
     * A ready-made rule (written from a rule pack, id `pack-...`) fills in
     * what a person has not decided; it never loosens what they chose. Under
     * a read-only posture a pack's "asks first" for a write is still looser
     * than "blocked", so the stricter of the two wins. A person's own rule
     * may loosen the posture: that is what writing one is for.
     */
    if (isPackRule(rule.id)) {
      const posture = postureDecision(policy, effect);
      if (STRICTNESS[posture.kind] > STRICTNESS[own.kind]) {
        return {
          ...posture,
          reason: `${posture.reason}; the ready-made rule "${rule.id}" would say ${own.kind}, and a ready-made rule never loosens the posture`
        };
      }
    }
    return own;
  }

  // 5. No rule matched: fall back to the posture.
  return postureDecision(policy, effect);
}

/**
 * What a rule's argument bounds say about this call, or null when they say
 * nothing. `on_violation` chooses between refusing the call and holding it for
 * a human; `unknown_args` chooses what happens to an argument no bound claims.
 *
 * The reason carries the exceeded bound and the offending value, because that
 * is what the audit log and the reviewer need. The *agent* is told only that
 * the arguments were out of bounds: the detailed string names the limit, which
 * makes it an oracle a model can binary-search, and it echoes a value that
 * `audit.redact` may have been configured to keep out of the record.
 */
function boundsVerdict(
  rule: Rule,
  args: Record<string, unknown>,
  effect: Effect | null,
  redactKeys: readonly string[]
): Decision | null {
  const problems: string[] = [];
  const heldArgs: string[] = [];
  // An out-of-bounds argument is governed by `on_violation`; an argument no
  // bound claims by `unknown_args`. They are tracked apart because each only
  // speaks for a problem that actually occurred: a rule left at the default
  // `on_violation: deny` must not turn an unclaimed argument it was never
  // asked about into a refusal.
  const kinds: Array<"deny" | "approve"> = [];
  let onlyOutsideFolder = true;

  if (rule.args) {
    const violations = checkArgConstraints(args, rule.args, redactKeys);
    if (violations.length > 0) {
      if (violations.some((v) => !v.outsideFolder)) onlyOutsideFolder = false;
      problems.push(...violations.map((v) => v.message));
      heldArgs.push(...violations.map((v) => v.arg));
      kinds.push(rule.on_violation);
    }
  }
  if (rule.unknown_args !== "allow") {
    const unknown = findUnknownArgs(args, rule.args ?? {});
    if (unknown.length > 0) {
      problems.push(
        `rule "${rule.id}" sets unknown_args: ${rule.unknown_args}, and ` +
          `${unknown.map((u) => JSON.stringify(u)).join(", ")} ${unknown.length === 1 ? "is" : "are"} not bounded by it`
      );
      heldArgs.push(...unknown);
      kinds.push(rule.unknown_args);
      onlyOutsideFolder = false;
    }
  }
  if (problems.length === 0) return null;

  // Both wrong at once: the stricter of the two applies.
  const kind = kinds.includes("deny") ? "deny" : "approve";

  return {
    kind,
    effect,
    ruleId: rule.id,
    reason: `argument constraints from rule "${rule.id}" not satisfied: ${problems.join("; ")}`,
    agentReason: onlyOutsideFolder ? OUTSIDE_FOLDER_AGENT_NOTICE : BOUNDS_AGENT_NOTICE,
    violations: problems,
    heldArgs: [...new Set(heldArgs)]
  };
}

function postureDecision(policy: Policy, effect: Effect): Decision {
  const base = { effect, ruleId: POSTURE_RULE } as const;
  switch (policy.defaults.mode) {
    case "read-only":
      return effect === "read"
        ? { ...base, kind: "allow", reason: "read-only posture allows reads" }
        : {
            ...base,
            kind: "deny",
            reason: `read-only posture refuses ${effect} tools; add an explicit rule to permit this one`
          };
    case "approve-writes":
      return effect === "read"
        ? { ...base, kind: "allow", reason: "approve-writes posture allows reads" }
        : { ...base, kind: "approve", reason: `approve-writes posture requires approval for ${effect} tools` };
    case "locked":
      return {
        ...base,
        kind: "deny",
        reason: "locked posture refuses everything without an explicit allow rule"
      };
  }
}

/** True when a decision permits the call to reach the upstream. */
export function isPermitted(d: Decision): boolean {
  return d.kind === "allow";
}
