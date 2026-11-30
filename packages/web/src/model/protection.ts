import { existsSync } from "node:fs";
import {
  decide,
  globMatch,
  parseArgPath,
  type PathSegment,
  grantBoundGaps,
  grantConstraints,
  grantCoversTool,
  policyDigest,
  queryAuditLog,
  resolveEffect,
  verifyAuditLog,
  type Decision,
  type Policy,
  type Rule,
  type StandingGrantRow,
  type ArgConstraint,
  type ToolSurfaceEntry
} from "hmcp-core";
import { describeTenantSource, scopedFor, storeFor, type LoadedServer } from "./server.js";
import { ENFORCEMENT_PIPELINE } from "./pipeline.js";
import { toolboxLabel } from "./toolbox-label.js";
import { toolSurfaceFor, type ToolSurfaceView } from "./tools.js";
import type { ProvisionalTool } from "./provisional-tools.js";

/**
 * The protection view model.
 *
 * Every statement here is derived from this gateway's own configuration and the
 * surface it published. The one exception is `ENFORCEMENT_PIPELINE`, which
 * describes the gateway's code rather than the user's settings and is therefore
 * the only thing that can honestly be written ahead of time.
 */

export interface ToolProtection {
  readonly name: string;
  /** What the model is told, after any rewriting of the upstream's own text. */
  readonly description: string;
  /** The upstream's own text. Differs from `description` when it was rewritten. */
  readonly rawDescription: string;
  /** Which upstream server advertises this tool. */
  readonly upstream: string;
  /** Null when the gateway could not classify it, in which case it is refused. */
  readonly effect: string | null;
  /** How the effect was decided: policy, annotation, name, or unclassified. */
  readonly effectSource: string;
  /**
   * Hidden from every tenant by gateway policy — `on_injection: deny` found
   * injected instructions in the upstream's text. Distinct from `exposure`,
   * which is one tenant's switch and is theirs to reverse.
   */
  readonly hiddenByPolicy: boolean;
  /** Injection pattern ids found in the upstream's advertised text. */
  readonly injection: readonly string[] | null;
  /**
   * What `decide()` says about this tool with no particular call in mind.
   *
   * Asked with `argsUnknown`, because "what would happen to a call carrying no
   * arguments" is a different question: a rule bounding `amount` refuses a
   * call that omits it, and reporting a bounded tool as refused in a listing
   * where no call exists would describe a tool nobody can call. `bounds` below
   * is the other half of the answer.
   */
  readonly verdict: { kind: Decision["kind"]; ruleId: string; reason: string };
  /**
   * The argument bounds standing between this verdict and a real call, when
   * the matched rule sets any. Null when the rule bounds nothing, in which
   * case `verdict` is the whole story.
   */
  readonly bounds: {
    readonly ruleId: string;
    /** The argument paths the rule bounds, as written in the policy. */
    readonly paths: readonly string[];
    /**
     * The bounds themselves, not only which arguments carry one.
     *
     * Without the values the console can say a tool is bounded on `body` and
     * not that the bound is 120 characters — which is the thing a reviewer is
     * deciding about, and what an editor must pre-fill so that opening it and
     * saving does not silently change it.
     */
    readonly constraints: Readonly<Record<string, ArgConstraint>>;
    /** What an out-of-bounds call gets: refused, or held for a human. */
    readonly onViolation: "deny" | "approve";
    /** What an argument no bound claims gets. */
    readonly unknownArgs: "allow" | "deny" | "approve";
  } | null;
  /** Which stage of `decide()` produced the verdict. */
  readonly verdictStage: string;
  /** Set when a policy rule reclassifies the effect the tool was built with. */
  readonly reclassifiedTo: string | null;
  /**
   * The rule deciding this tool was written from the console or the CLI rather
   * than by hand, so it can be changed and reverted from here.
   *
   * Follows the page's existing convention of tagging the non-default: a tool
   * nobody has touched shows nothing.
   */
  readonly consoleRule: { readonly ruleId: string } | null;
  /**
   * The rule this console's own rule displaced now bounds the tool differently
   * from the copy that was taken of it.
   *
   * A console rule carries a *copy* of the bounds it displaced, because
   * `decide()` reads the decision and the bounds from one rule and a rule
   * placed above a bounding one would otherwise unbound the tool. A copy does
   * not follow the original, so this is the one way the two can drift apart —
   * and nothing else would say so.
   *
   * Derived from the policy each time rather than stored, so it cannot itself
   * go stale. It is a statement about two rules, not a verdict: someone may
   * have chosen different bounds here deliberately, which is why the console
   * offers to take the newer ones rather than doing it.
   */
  readonly boundsDrift: {
    readonly ruleId: string;
    readonly differences: readonly string[];
  } | null;
  /** Advertised but unrunnable: approval required, approvals disabled. */
  /** Asks first while approvals are switched off, and no active pre-approval covers it. */
  readonly unreachable: boolean;
  readonly requiresApproval: boolean;
  /**
   * The console's exposure switch for this tool.
   *
   * `verdict` above deliberately stays the *policy* verdict even while a tool
   * is switched off, so the console can still say what policy would do and a
   * reviewer can see what turning the switch back on would restore.
   */
  readonly exposure: {
    readonly disabled: boolean;
    readonly setBy: string | null;
    readonly setAt: number | null;
    readonly reason: string | null;
    /**
     * Whether clearing the override would actually expose the tool. False when
     * policy refuses it anyway, in which case the switch has nothing to turn
     * on and the console says so rather than offering a no-op.
     */
    readonly policyWouldExpose: boolean;
  };
  readonly args: readonly {
    readonly name: string;
    readonly type: string | undefined;
    readonly required: boolean;
    readonly description: string | undefined;
    readonly constrainedByRule: string | null;
    /** The values the upstream said it accepts, or null where it named none. */
    readonly enumValues: readonly string[] | null;
    /** `format`, verbatim. `uri` is the one that says this argument is dialled. */
    readonly format: string | undefined;
    /**
     * The value the upstream fills in when the model supplies none, rendered
     * for display. Carried because an argument with a default is an argument
     * the model can leave out and still cause something to happen.
     */
    readonly defaultValue: string | null;
    /**
     * Whether that default is an absolute `http(s)` URL.
     *
     * Worth its own field rather than left for the reader to spot. A default
     * URL is a network destination chosen by the upstream, reachable by a
     * call that names no arguments at all, and `policy.egress` does not bound
     * it: the egress guard governs what *this* gateway dials, so a stdio
     * upstream fetching it is outside the allowlist entirely.
     */
    readonly defaultIsUrl: boolean;
  }[];
  /**
   * Whether the upstream declared its argument object closed.
   *
   * Three states, because `additionalProperties` absent is not the same claim
   * as `additionalProperties: false`, and almost no MCP server emits either:
   * the schemas most servers generate simply leave it out. Reading absent as
   * "open" meant every tool on every gateway carried the same warning, which
   * is no signal at all — the scanner has always flagged only an explicit
   * `true`, and this is now consistent with it.
   *
   * `true` closed, `false` explicitly open, `null` the upstream did not say.
   */
  readonly schemaClosed: boolean | null;
  /**
   * The top-level inputs the governing rule's limits leave unlimited.
   *
   * Only for a rule that has limits and lets every other input through
   * (`unknown_args: allow`): such a rule reads as protecting the whole tool,
   * while an extra input like `force: true` is never checked. A bound on any
   * path under an input (`meta.tag`, `items[].qty`) covers it. Names only,
   * never values. Empty when the rule has no limits, or blocks or asks about
   * the inputs they don't mention, since then nothing is let through unseen.
   */
  readonly unboundedInputs: readonly string[];
  /**
   * The tool accepts inputs its schema doesn't name, somewhere the limits
   * don't fully reach, so `unboundedInputs` is not the whole list. Without
   * this the console would read as complete when it is not.
   */
  readonly unboundedOpen: boolean;
  readonly standingGrants: readonly {
    readonly grantId: string;
    readonly reason: string;
    /**
     * Whether the grant reaches this tool at all. About the tool and its
     * effect, because a grant is weighed against a call and there is no call
     * here: `heldBounds` carries what its bounds leave behind.
     */
    readonly covers: boolean;
    readonly why: string;
    /**
     * The governing rule's bounds this grant does not bound, so a call held
     * over one of them still waits for a person however well the grant
     * matches.
     */
    readonly heldBounds: readonly string[];
    readonly uses: number;
    readonly maxUses: number | null;
    readonly expiresAt: number;
  }[];
}

export interface ServerProtection {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  /**
   * Which tenant every scoped number below describes.
   *
   * Carried so the page cannot present one tenant's exposure, queue and reach
   * as the gateway's. `explicitTenant` says whether the request named it or the
   * console read it from the deployment's own configuration.
   */
  readonly tenant_scope: string;
  readonly explicitTenant: boolean;
  /** `defaults.mode` as written in the policy: the fallback, not the surface. */
  readonly posture: string;
  /** What is actually reachable, or null when the surface is unknown. */
  readonly reach: Reach | null;
  /**
   * Where the tool list came from and whether it can be believed.
   *
   * A gateway's surface is published by a running process, so "no tools" has
   * two very different meanings — a gateway serving nothing, and a gateway that
   * has not told us anything. Every consumer needs to tell those apart, so the
   * provenance travels with the numbers rather than being inferred from them.
   */
  readonly surface: {
    readonly live: boolean;
    readonly stale: boolean;
    readonly neverPublished: boolean;
    readonly publishedAt: number | null;
    readonly toolCount: number;
    /** Tools whose upstream text carried injected instructions. */
    readonly injectionCount: number;
    /** Tools gateway policy hides from every tenant. */
    readonly hiddenCount: number;
    /** Tools the gateway could not classify, which it refuses. */
    readonly unclassifiedCount: number;
    /** What the servers offered when tested on the way in, read-only until the toolbox runs (see `ToolSurfaceView`). */
    readonly provisional: readonly ProvisionalTool[];
  };
  readonly onUnclassified: string;
  /**
   * The settings the Protection settings page edits that had no field here:
   * whether policy is applied or only recorded, what a changed tool gets,
   * what result scanning does, and both defaults together.
   */
  readonly enforcement: "enforce" | "observe";
  readonly onToolChange: "warn" | "deny";
  readonly results: { readonly onInjection: string; readonly onSecret: string };
  readonly defaults: { readonly mode: string; readonly onUnclassified: string };
  /** Whether a classification can be written here, and the digest to write against. */
  readonly policyWrite: {
    readonly ok: boolean;
    readonly why: string | null;
    readonly path: string | null;
    readonly digest: string;
    readonly overrides: boolean;
  };
  readonly toolBudget: { budget: number; enabled: number; ok: boolean };
  readonly rules: readonly {
    readonly id: string;
    readonly match: string;
    readonly decision: string;
    readonly effect: string | null;
    readonly reason: string | null;
    /** The argument paths this rule bounds, as written in the policy. */
    readonly argConstraints: readonly string[];
    /**
     * What an out-of-bounds call gets, and what an argument no bound claims
     * gets. Carried because "this rule bounds `amount`" does not say whether
     * exceeding it is refused or held, and because a rule that bounds one
     * argument while leaving `unknown_args: allow` protects less than the list
     * of bounds suggests.
     */
    readonly onViolation: string;
    readonly unknownArgs: string;
    readonly matchedTools: readonly string[];
    /** An earlier rule already claims every tool this one matches. */
    readonly shadowedBy: string | null;
  }[];
  readonly tenant: {
    readonly field: string;
    readonly aliases: readonly string[];
    readonly sourceKind: string;
    readonly sourceName: string | null;
    readonly sourceProse: string;
    readonly inject: readonly string[];
    readonly onMismatch: string;
    readonly required: boolean;
    readonly resolved: boolean;
    readonly error: string | null;
  } | null;
  readonly egress: {
    readonly allow: readonly string[];
    readonly methods: readonly string[];
    readonly maxBodyBytes: number;
    readonly maxRequestBodyBytes: number;
    readonly timeoutMs: number;
    readonly maxRedirects: number;
    readonly blockPrivateIps: boolean;
    readonly allowHttp: boolean;
    readonly allowIpLiterals: boolean;
  };
  readonly approvals: {
    readonly mode: string;
    readonly ttlSeconds: number;
    readonly singleUse: boolean;
    readonly storePath: string;
    readonly pendingCount: number;
    readonly activeGrantCount: number;
    /** Requests in the same store that belong to some other server. */
    readonly pendingElsewhere: number;
  };
  readonly audit: {
    readonly enabled: boolean;
    readonly path: string;
    readonly hashChain: boolean;
    readonly recordArgs: boolean;
    readonly redact: readonly string[];
    /** What happens to a permitted call when its record cannot be written. */
    readonly onFailure: "refuse" | "continue";
    /**
     * `written: false` means the log does not exist yet, which is the normal
     * state of a server that has not run. Without it a brand-new server looks
     * like one whose chain has been tampered with.
     */
    readonly verify: { ok: boolean; written: boolean; count: number; problemCount: number };
  };
  /**
   * Whether what is shown here is what a running server is enforcing.
   *
   * Everything else on this object is read from disk on every request, so it
   * is always current as to the files. A running server is not: it parsed its
   * policy at startup and holds that copy. `applied: false` means those two
   * have diverged and the page is describing a configuration that is not in
   * force — the one state in which these numbers can be confidently wrong.
   */
  readonly runtime: {
    /** A live server has announced itself and refreshed within the TTL. */
    readonly running: boolean;
    /** Epoch ms, as every other timestamp the UI formats. */
    readonly startedAt: number | null;
    /**
     * `null` when nothing is running: not knowing whether the on-disk policy
     * is in force is a different claim from knowing that it is not.
     */
    readonly policyApplied: boolean | null;
    readonly policyPath: string | null;
  };
  readonly pipeline: typeof ENFORCEMENT_PIPELINE;
  readonly tools: readonly ToolProtection[];
}

/** Which of `decide()`'s four stages produced a verdict, named from its rule id. */
function verdictStage(ruleId: string): string {
  if (ruleId.startsWith("tenant.")) return "tenant integrity, checked before anything else";
  if (ruleId === "defaults.on_unclassified") return "no effect classification, so the default applied";
  if (ruleId === "defaults.mode") return "no rule matched, so the posture decided";
  return `policy rule "${ruleId}"`;
}

/**
 * What the model can actually do on this server right now.
 *
 * Not to be confused with `posture`, which is `defaults.mode` from the policy
 * file: that is only the fallback for a call no rule matched. A server can
 * declare `read-only` and still hand the model a dozen writes through explicit
 * rules, which is precisely what the console used to misreport — it printed the
 * declared default and let the reader assume it described the surface.
 *
 * This asks the narrower question a reader is actually asking when they glance
 * at the chrome: of everything advertised, what can run? It is taken from the
 * same `decide()` the runtime uses, with the console's own switches subtracted,
 * so it cannot drift from what the server would really do.
 */
export type Reach = "read-only" | "approve-writes" | "locked";

/**
 * `null` when the surface is unknown, which is not the same as `"locked"`.
 *
 * A gateway that has never published, or whose process is gone, tells us
 * nothing about what is reachable. Reporting `"locked"` for that case — which
 * is what deriving reach from an empty tool list used to do — states that
 * nothing can run, about a gateway that may be serving every tool it has.
 */
export function effectiveReach(server: LoadedServer, tenant: string, surface?: ToolSurfaceView): Reach | null {
  const policy = server.policy;
  const view = surface ?? toolSurfaceFor(server, tenant);
  if (!view.live) return null;

  let reachable = 0;
  let mutating = 0;

  for (const tool of view.entries) {
    // Switched off here is not reachable, whatever policy would have said, and
    // neither is a tool gateway policy hides from everyone.
    if (tool.disabled || tool.hiddenByPolicy) continue;

    const decision = decide({
      tool: tool.name,
      effect: tool.effect ?? undefined,
      argsUnknown: true,
      policy,
      ...(policy.tenant ? { tenant: { expected: server.tenantValue } } : {})
    });

    if (decision.kind === "deny") continue;
    // An approval nobody is able to give is not reach either — this is the
    // same condition `unreachable` reports on each row.
    if (decision.kind === "approve" && policy.approvals.mode === "deny") continue;

    reachable++;
    // The effective effect, so a rule that reclassifies a tool as a write is
    // counted as the write it is treated as rather than the read it was built.
    const effect = resolveEffect({ tool: tool.name, effect: tool.effect ?? undefined, policy });
    if (effect === "write" || effect === "destructive") mutating++;
  }

  if (reachable === 0) return "locked";
  return mutating > 0 ? "approve-writes" : "read-only";
}

/** The bounds a rule sets, for the Functions page to show alongside the verdict. */
function boundsView(rule: Rule | undefined): ToolProtection["bounds"] {
  if (!rule) return null;
  const paths = Object.keys(rule.args ?? {});
  if (paths.length === 0 && rule.unknown_args === "allow") return null;
  return {
    ruleId: rule.id,
    paths,
    /*
     * The values, not only the paths. Without them the console can say a tool
     * is bounded on `body` and not that the bound is 120 characters — which is
     * the thing a reviewer is deciding about, and what an editor has to
     * pre-fill so that opening it and saving does not silently change it.
     */
    constraints: rule.args ?? {},
    onViolation: rule.on_violation,
    unknownArgs: rule.unknown_args
  };
}

/** True when any of the rule's bounds reach into this top-level argument. */
function boundsArg(rule: Rule, name: string): boolean {
  for (const spec of Object.keys(rule.args ?? {})) {
    const parsed = parseArgPath(spec);
    if (!parsed.ok) continue;
    const first = parsed.segments[0];
    if (first && first.kind === "key" && first.name === name) return true;
  }
  return false;
}

type Segments = readonly PathSegment[];

const sameStep = (a: PathSegment, b: PathSegment) => a.kind === b.kind && (a.kind === "items" || a.name === (b as typeof a).name);
/** True when `inner` is `outer` or sits beneath it, compared as patterns. */
const atOrUnder = (inner: Segments, outer: Segments) =>
  outer.length <= inner.length && outer.every((step, i) => sameStep(step, inner[i]!));
const pathText = (at: Segments) =>
  at.map((s, i) => (s.kind === "items" ? "[]" : i === 0 ? s.name : `.${s.name}`)).join("");
const asNode = (raw: unknown) => (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {});

/**
 * What the matched rule's limits leave unlimited, walked through the input
 * schema the way `findUnknownArgs` walks a call.
 *
 * A bound claims its own path and everything under it, and nothing beside it:
 * `meta.tag` leaves `meta.other` unclaimed, and `items[].qty` leaves
 * `items[].sku`. So an input no bound touches is listed whole, one a bound
 * reaches into is walked, and one a bound claims is skipped. Where the schema
 * leaves room for inputs it doesn't name, the list cannot be complete, and
 * `unboundedOpen` says so. Only for a rule with limits that lets everything
 * else through, and not for one that blocks the tool anyway.
 */
function unboundedOf(rule: Rule | undefined, inputSchema: unknown): { unboundedInputs: string[]; unboundedOpen: boolean } {
  const none = { unboundedInputs: [], unboundedOpen: false };
  if (!rule || rule.decision === "deny" || rule.unknown_args !== "allow") return none;
  const specs: Segments[] = [];
  for (const spec of Object.keys(rule.args ?? {})) {
    const parsed = parseArgPath(spec);
    if (parsed.ok) specs.push(parsed.segments);
  }
  if (specs.length === 0) return none;

  const inputs: string[] = [];
  let open = false;
  const place = (at: Segments, node: unknown) => {
    if (specs.some((spec) => atOrUnder(at, spec))) return;
    if (specs.some((spec) => spec.length > at.length && atOrUnder(spec, at))) visit(at, node);
    else inputs.push(pathText(at));
  };
  // `at` is reached into by some bound but claimed by none.
  const visit = (at: Segments, raw: unknown) => {
    const node = asNode(raw);
    if (node["type"] === "array" || node["items"] !== undefined) {
      place([...at, { kind: "items" }], node["items"]);
      return;
    }
    const props = node["properties"];
    if (typeof props !== "object" || props === null || node["additionalProperties"] !== false) open = true;
    for (const [name, child] of Object.entries(asNode(props))) place([...at, { kind: "key", name }], child);
  };
  visit([], inputSchema);
  return { unboundedInputs: inputs, unboundedOpen: open };
}

export function toolProtection(
  server: LoadedServer,
  tool: ToolSurfaceEntry,
  grants: readonly StandingGrantRow[]
): ToolProtection {
  const policy = server.policy;
  const effect = tool.effect ?? undefined;
  const decision = decide({
    tool: tool.name,
    effect,
    argsUnknown: true,
    policy,
    ...(policy.tenant ? { tenant: { expected: server.tenantValue } } : {})
  });

  const effective = resolveEffect({ tool: tool.name, effect, policy });
  const matchedRule = policy.rules.find((r) => globMatch(r.match, tool.name));
  const schema = asObjectSchema(tool.inputSchema);
  const required = new Set(schema.required);

  return {
    name: tool.name,
    description: tool.description,
    rawDescription: tool.rawDescription,
    upstream: tool.upstream,
    effect: tool.effect,
    effectSource: tool.effectSource,
    hiddenByPolicy: tool.hiddenByPolicy,
    injection: tool.injection,
    verdict: { kind: decision.kind, ruleId: decision.ruleId, reason: decision.reason },
    bounds: boundsView(matchedRule),
    verdictStage: verdictStage(decision.ruleId),
    reclassifiedTo: effective && effective !== tool.effect ? effective : null,
    consoleRule:
      matchedRule && matchedRule.id === `console-${tool.name}` ? { ruleId: matchedRule.id } : null,
    boundsDrift: boundsDrift(policy, tool.name, matchedRule),
    requiresApproval: decision.kind === "approve",
    // Core spends a covering standing grant before it checks whether approvals are off, so a
    // pre-approved tool still runs its covered calls; only one nothing covers can never run.
    unreachable:
      decision.kind === "approve" &&
      policy.approvals.mode === "deny" &&
      !grants.some((grant) => grantCoversTool(grant, tool.name, decision.effect).matches),
    exposure: {
      disabled: tool.disabled !== null,
      setBy: tool.disabled?.setBy ?? null,
      setAt: tool.disabled?.setAt ?? null,
      reason: tool.disabled?.reason || null,
      policyWouldExpose: decision.kind !== "deny"
    },
    args: Object.entries(schema.properties).map(([name, node]) => ({
      name,
      type: node.type,
      required: required.has(name),
      description: node.description,
      // Matched on the path's first segment, not on the whole key: a bound
      // written as `transfer.amount` constrains the `transfer` argument, and a
      // flat lookup would report it as unconstrained.
      constrainedByRule: matchedRule && boundsArg(matchedRule, name) ? matchedRule.id : null,
      enumValues: node.enumValues ?? null,
      format: node.format,
      defaultValue: node.defaultValue ?? null,
      defaultIsUrl: isHttpUrl(node.defaultValue)
    })),
    schemaClosed:
      schema.additionalProperties === false ? true : schema.additionalProperties === true ? false : null,
    ...unboundedOf(matchedRule, tool.inputSchema),
    standingGrants: grants.map((grant) => {
      const match = grantCoversTool(grant, tool.name, decision.effect);
      return {
        grantId: grant.id,
        reason: grant.reason,
        covers: match.matches,
        why: match.reason,
        heldBounds: match.matches ? grantBoundGaps(grantConstraints(grant), matchedRule?.args) : [],
        uses: grant.uses,
        maxUses: grant.max_uses,
        expiresAt: grant.expires_at
      };
    }),
  };
}

/**
 * Reads an upstream `inputSchema` without trusting its shape.
 *
 * It is whatever a third-party server advertised, passed through verbatim
 * because converting it would mean either losing constraints or widening what
 * is accepted. So it may be any JSON at all, and this narrows it to the parts
 * the view needs without asserting a type it has not checked.
 */
function asObjectSchema(raw: unknown): {
  properties: Record<
    string,
    {
      type?: string;
      description?: string;
      format?: string;
      enumValues?: string[];
      defaultValue?: string;
    }
  >;
  required: string[];
  additionalProperties: unknown;
} {
  const schema = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const rawProps = schema["properties"];
  const properties: Record<
    string,
    { type?: string; description?: string; format?: string; enumValues?: string[]; defaultValue?: string }
  > = {};
  if (typeof rawProps === "object" && rawProps !== null) {
    for (const [name, node] of Object.entries(rawProps as Record<string, unknown>)) {
      const n = (typeof node === "object" && node !== null ? node : {}) as Record<string, unknown>;
      const enumValues = asEnumValues(n["enum"]);
      const defaultValue = asScalarText(n["default"]);
      properties[name] = {
        ...(typeof n["type"] === "string" ? { type: n["type"] } : {}),
        ...(typeof n["description"] === "string" ? { description: n["description"] } : {}),
        ...(typeof n["format"] === "string" ? { format: n["format"] } : {}),
        ...(enumValues ? { enumValues } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {})
      };
    }
  }
  const rawRequired = schema["required"];
  return {
    properties,
    required: Array.isArray(rawRequired) ? rawRequired.filter((r): r is string => typeof r === "string") : [],
    additionalProperties: schema["additionalProperties"]
  };
}

/**
 * An `enum` reduced to display strings, or undefined where there is nothing
 * to show. JSON Schema permits any value in an `enum`, so a non-scalar member
 * is rendered as its JSON rather than dropped: an argument bounded to one of
 * three objects is still bounded, and hiding that would overstate the freedom
 * the model has.
 */
function asEnumValues(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const values = raw.map((v) => asScalarText(v) ?? safeJson(v)).filter((v): v is string => v !== undefined);
  return values.length > 0 ? values : undefined;
}

/** A JSON scalar as text. Objects and arrays are not this function's business. */
function asScalarText(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (raw === null) return "null";
  return undefined;
}

function safeJson(raw: unknown): string | undefined {
  try {
    return JSON.stringify(raw);
  } catch {
    return undefined;
  }
}

/**
 * Whether a default is an absolute `http(s)` URL.
 *
 * Only those two schemes. A `data:` or `file:` default is a different problem
 * and saying "this argument defaults to a URL" about one would send a reviewer
 * looking for network traffic that is not there.
 */
function isHttpUrl(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  try {
    const protocol = new URL(raw).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Whether the bounds a console rule copied still match the rule it copied them
 * from.
 *
 * Answered from the policy alone: our rule, then the next rule after it that
 * also matches the tool. If that rule bounds the tool differently, the copy has
 * drifted. Nothing is stored, so there is no second piece of state to keep
 * right.
 */
function boundsDrift(
  policy: Policy,
  tool: string,
  matched: Rule | undefined
): ToolProtection["boundsDrift"] {
  if (!matched || matched.id !== `console-${tool}`) return null;
  const at = policy.rules.indexOf(matched);
  const source = policy.rules.slice(at + 1).find((r) => globMatch(r.match, tool));
  if (!source) return null;

  const differences: string[] = [];
  const ours = matched.args ?? {};
  const theirs = source.args ?? {};
  for (const path of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const a = ours[path];
    const b = theirs[path];
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    if (a === undefined) differences.push(`"${source.id}" bounds ${path} and this rule does not`);
    else if (b === undefined) differences.push(`this rule bounds ${path} and "${source.id}" no longer does`);
    else differences.push(`${path}: this rule says ${describeConstraint(a)}, "${source.id}" says ${describeConstraint(b)}`);
  }
  if (matched.unknown_args !== source.unknown_args) {
    differences.push(
      `an argument no bound claims: this rule ${matched.unknown_args}s it, "${source.id}" ${source.unknown_args}s it`
    );
  }
  if (matched.on_violation !== source.on_violation) {
    differences.push(
      `a call outside the bounds: this rule says ${matched.on_violation}, "${source.id}" says ${source.on_violation}`
    );
  }
  return differences.length > 0 ? { ruleId: source.id, differences } : null;
}

/** One constraint in a few words, for the drift list. */
function describeConstraint(c: ArgConstraint): string {
  const parts: string[] = [];
  if (c.min !== undefined) parts.push(`at least ${c.min}`);
  if (c.max !== undefined) parts.push(`at most ${c.max}`);
  if (c.maxLength !== undefined) parts.push(`at most ${c.maxLength} characters`);
  if (c.maxItems !== undefined) parts.push(`at most ${c.maxItems} items`);
  if (c.sum_max !== undefined) parts.push(`${c.sum_max} in total`);
  if (c.enum) parts.push(`one of ${c.enum.join(", ")}`);
  if (c.pattern) parts.push("matching a pattern");
  if (c.optional) parts.push("or absent");
  return parts.join(", ") || "bounded";
}

function ruleRows(policy: Policy, toolNames: readonly string[]): ServerProtection["rules"] {
  return policy.rules.map((rule, index) => {
    const matched = toolNames.filter((name) => globMatch(rule.match, name));
    /*
     * An earlier rule claims every tool *currently served* that this one
     * matches, so nothing reaches it today. Deliberately not "never fires":
     * for a glob, a tool that appears tomorrow and matches it but not the
     * earlier rule still would. That distinction used to be academic and is
     * not any more — a per-tool rule written from the console sits above the
     * glob that used to decide that tool, so this renders routinely, and a
     * reviewer told a live rule "never fires" would delete it.
     */
    const earlier = policy.rules.slice(0, index);
    const shadow =
      matched.length > 0
        ? earlier.find((prev) => matched.every((name) => globMatch(prev.match, name)))
        : undefined;
    return {
      id: rule.id,
      match: rule.match,
      decision: rule.decision,
      effect: rule.effect ?? null,
      reason: rule.reason ?? null,
      argConstraints: Object.keys(rule.args ?? {}),
      onViolation: rule.on_violation,
      unknownArgs: rule.unknown_args,
      matchedTools: matched,
      shadowedBy: shadow?.id ?? null
    };
  });
}

export function buildProtection(server: LoadedServer, tenant: string, explicit = false, registryPath?: string): ServerProtection {
  const policy = server.policy;
  const surface = toolSurfaceFor(server, tenant, registryPath);
  const toolNames = surface.entries.map((t) => t.name);
  const store = storeFor(server);
  const scoped = scopedFor(server, tenant);
  const grants = scoped.listGrants({ activeOnly: true });

  /*
   * One database commonly holds several servers' rows, so "waiting" has two
   * meanings and the console reports both. `own` is this component and this
   * tenant, which the database filters; `others` is the remainder of the file,
   * shown so that a queue someone else is responsible for is visible rather
   * than invisible. This used to be a tool-name heuristic, which could not
   * tell two tenants of the same server apart at all.
   */
  const ownPending = scoped.listPending(500);
  const allPending = store.listPendingAll(500);
  const pending = { own: ownPending.length, others: allPending.length - ownPending.length };

  const written = policy.audit.enabled && existsSync(server.auditPath);
  const verified = written
    ? verifyAuditLog(server.auditPath)
    : { ok: false, count: 0, problems: [] as readonly { line: number; message: string }[] };

  /*
   * Compare what a running server says it parsed against what was just read
   * from disk. The digests are of the *parsed* policies, so reformatting or a
   * changed comment is correctly silent and only a difference in what would be
   * enforced shows up.
   *
   * A row from a process that has stopped refreshing is ignored rather than
   * trusted: it describes a server that is no longer deciding anything, and
   * quoting it would be a second way of saying something untrue about what is
   * in force. Whether anything is running is the shared judgement
   * (`liveProcesses`): when only a twin process is, the page says running and
   * leaves the start time and policy unknown, as `status` does.
   */
  const live = store.liveRuntimeState(server.component);
  const runtime = {
    running: store.liveProcesses(server.component).length > 0,
    startedAt: live?.started_at ?? null,
    policyApplied: live ? live.policy_digest === policyDigest(policy) : null,
    policyPath: live?.policy_path || server.policyPath
  };

  return {
    id: server.entry.id,
    label: toolboxLabel(server.entry, server.gateway.config.name),
    kind: server.entry.kind,
    tenant_scope: tenant,
    explicitTenant: explicit,
    posture: policy.defaults.mode,
    reach: effectiveReach(server, tenant, surface),
    surface: {
      live: surface.live,
      stale: surface.stale,
      neverPublished: surface.neverPublished,
      publishedAt: surface.publishedAt,
      toolCount: surface.entries.length,
      injectionCount: surface.entries.filter((t) => t.injection && t.injection.length > 0).length,
      hiddenCount: surface.entries.filter((t) => t.hiddenByPolicy).length,
      unclassifiedCount: surface.entries.filter((t) => t.effect === null).length,
      provisional: surface.provisional
    },
    onUnclassified: policy.defaults.on_unclassified,
    enforcement: policy.enforcement,
    onToolChange: policy.on_tool_change,
    results: { onInjection: policy.results.on_injection, onSecret: policy.results.on_secret },
    defaults: { mode: policy.defaults.mode, onUnclassified: policy.defaults.on_unclassified },
    /*
     * Whether this gateway's policy file may be appended to, and the digest any
     * write must be given back. Carried on the view the page already loads, so
     * the posture control does not have to ask about a tool to find out whether
     * it can be offered at all.
     */
    policyWrite: {
      ok: server.policyWritable.ok,
      why: server.policyWritable.why,
      path: server.policyFile,
      digest: policyDigest(policy),
      /* Reversing an existing decision is a separate permission; see config. */
      overrides: server.policyOverrides
    },
    toolBudget: {
      budget: policy.tool_budget,
      enabled: surface.entries.length,
      ok: surface.entries.length <= policy.tool_budget
    },
    rules: ruleRows(policy, toolNames),
    tenant: policy.tenant
      ? {
          field: policy.tenant.field,
          aliases: policy.tenant.aliases,
          sourceKind: policy.tenant.source.kind,
          sourceName: "name" in policy.tenant.source ? policy.tenant.source.name : null,
          sourceProse: describeTenantSource(policy),
          inject: policy.tenant.inject,
          onMismatch: policy.tenant.on_mismatch,
          required: policy.tenant.required,
          resolved: server.tenantValue !== undefined,
          error: server.tenantError
        }
      : null,
    egress: {
      allow: policy.egress.allow,
      methods: policy.egress.methods,
      maxBodyBytes: policy.egress.max_body_bytes,
      maxRequestBodyBytes: policy.egress.max_request_body_bytes,
      timeoutMs: policy.egress.timeout_ms,
      maxRedirects: policy.egress.max_redirects,
      blockPrivateIps: policy.egress.block_private_ips,
      allowHttp: policy.egress.allow_http,
      allowIpLiterals: policy.egress.allow_ip_literals
    },
    approvals: {
      mode: policy.approvals.mode,
      ttlSeconds: policy.approvals.ttl_seconds,
      singleUse: policy.approvals.single_use,
      storePath: server.storePath,
      pendingCount: pending.own,
      pendingElsewhere: pending.others,
      activeGrantCount: grants.length
    },
    audit: {
      enabled: policy.audit.enabled,
      path: server.auditPath,
      hashChain: policy.audit.hash_chain,
      recordArgs: policy.audit.record_args,
      redact: policy.audit.redact,
      onFailure: policy.audit.on_failure,
      verify: { ok: verified.ok, written, count: verified.count, problemCount: verified.problems.length }
    },
    runtime,
    pipeline: ENFORCEMENT_PIPELINE,
    tools: surface.entries.map((tool) => toolProtection(server, tool, grants))
  };
}

/** The last few decisions recorded for one tool. */
export function recentActivity(server: LoadedServer, tool: string, limit = 10, otherComponents: readonly string[] = []) {
  if (!server.policy.audit.enabled) return [];
  return queryAuditLog(server.auditPath, { tool, limit, ...(otherComponents.length > 0 ? { excludeComponent: otherComponents } : {}) }).records;
}

