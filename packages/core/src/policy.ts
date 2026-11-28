import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, isAbsolute } from "node:path";
import { parseArgPath } from "./argpath.js";

/**
 * What a tool does to the world. Classification drives every default: a tool
 * with no effect is unclassified and therefore denied.
 */
export const EffectSchema = z.enum(["read", "write", "destructive"]);
export type Effect = z.infer<typeof EffectSchema>;

export const DecisionKindSchema = z.enum(["allow", "approve", "deny"]);
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

/**
 * Default posture when no rule matches. `read-only` is the shipped default:
 * reads pass, anything that mutates is refused outright.
 */
export const PostureSchema = z.enum(["read-only", "approve-writes", "locked"]);
export type Posture = z.infer<typeof PostureSchema>;

/**
 * Bounds on a single argument, checked before a rule's decision is honored.
 *
 * The key a constraint is written under is an argument *path*, so a bound can
 * reach a nested or repeated value: `amount`, `transfer.amount`, `items[].qty`.
 * See `argpath.ts`.
 *
 * A constraint that bounds a value also requires that value to be *present*.
 * An absent argument used to satisfy every bound written about it, which meant
 * `amount: { max: 500 }` was satisfied by a call that simply omitted `amount`
 * and let the upstream apply its own default -- the unbounded value the bound
 * existed to prevent. `optional: true` restores that leniency where a tool
 * genuinely has a safe default. A path that fans out is exempt: having no
 * elements to bound is not an absence, and `maxItems` is how a count is
 * bounded.
 */
/**
 * What happens to what a tool returns.
 *
 * The scan on a tool's *description* protects against the server. This
 * protects against what the server was asked to fetch: an issue body, a web
 * page, a row someone else can write to. The server can be behaving
 * perfectly.
 *
 * `label` is the default for injected text because a result is data the agent
 * asked for: replacing it would break the call, and telling the model where
 * the text came from is the honest minimum. `quarantine` withholds the
 * content and says why, for a deployment that would rather lose a result than
 * pass one on.
 *
 * A secret found in a result is `warn` by default: recorded, and the result
 * passed on. By the time it is seen the value has already been through this
 * process, so withholding it protects the transcript and not the secret --
 * worth choosing deliberately rather than by default.
 */
export const ResultScanConfigSchema = z
  .object({
    on_injection: z.enum(["allow", "label", "quarantine"]).default("label"),
    on_secret: z.enum(["allow", "warn", "quarantine"]).default("warn")
  })
  .strict();

/** One directory a `within` bound admits. */
const WithinPath = z
  .string()
  .min(1)
  .refine((v) => v.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(v), {
    message:
      "within must be an absolute path: a gateway is started from whatever directory its client " +
      "happens to be in, so a relative bound would mean somewhere different on every machine"
  });

export const ArgConstraintSchema = z
  .object({
    max: z.number().optional(),
    min: z.number().optional(),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    pattern: z.string().optional(),
    /** String length, or array length. `maxItems` is the unambiguous spelling. */
    maxLength: z.number().int().positive().optional(),
    /** Length of an array. */
    maxItems: z.number().int().nonnegative().optional(),
    /**
     * Ceiling on the total across every match of a fanned-out path. Without
     * it, `items[].qty: { max: 10 }` is satisfied by a thousand items of ten.
     */
    sum_max: z.number().optional(),
    /** Ceiling on how many places a fanned-out path matched. */
    count_max: z.number().int().nonnegative().optional(),
    /**
     * The value must be a path under this directory, or under one of these
     * directories. Compared after resolution, so `..` cannot climb out and a
     * sibling that merely starts with the same letters is not admitted. Where
     * the gateway runs (Node), both sides are compared as real paths: a folder
     * reached through a symlink is the same folder under either spelling, and
     * a symlink inside the directory that points out of it is outside.
     */
    within: z.union([WithinPath, z.array(WithinPath).nonempty()]).optional(),
    /**
     * The value must be an http or https URL whose host is one of these. An
     * entry beginning with a dot (`.example.com`) means the domain and every
     * host under it.
     */
    host: z.array(z.string().min(1)).nonempty().optional(),
    required: z.boolean().optional(),
    /** Absence satisfies this constraint. */
    optional: z.boolean().optional(),
    /**
     * Accept a value that is not a number for `min`/`max` by converting it.
     * Off by default: `Number("500")`, `Number(true)` and `Number([500])` all
     * produce a number that satisfies a bound while the upstream may parse the
     * value as something else entirely.
     */
    coerce: z.boolean().optional(),
    /** `null` pins an argument that was sent as null (a remembered approval). */
    const: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    /**
     * The list must hold exactly these items (a remembered approval). Each
     * item is compared whole -- the same keys, values and types -- and each
     * approved item counts once per time it was approved, so items cannot be
     * re-paired, repeated or left out. A list of objects or lists may come in
     * any order; a list holding plain values (`["cp", "a", "b"]`) is
     * positional and must keep its order. See `sameItems` in decide.ts.
     */
    same_items: z.array(z.unknown()).optional()
  })
  .strict();
export type ArgConstraint = z.infer<typeof ArgConstraintSchema>;

export const RuleSchema = z
  .object({
    /** Stable identifier recorded in the audit log for every decision. */
    id: z.string().min(1),
    /** Glob over the agent-facing tool name. */
    match: z.string().min(1),
    /** Reclassifies the tool's effect when set. */
    effect: EffectSchema.optional(),
    decision: DecisionKindSchema,
    /** Bounds, keyed by argument path. See `ArgConstraintSchema`. */
    args: z.record(z.string(), ArgConstraintSchema).optional(),
    /**
     * What an out-of-bounds call gets. `deny` refuses it outright; `approve`
     * holds it for a human, bound to those exact arguments and single-use.
     *
     * `deny` is the default because it is what this rule has always meant, so
     * no policy already written changes behaviour on upgrade. A rule that
     * wants the middle state -- inside the bounds it runs, outside them a human
     * decides -- says so.
     */
    on_violation: DecisionKindSchema.exclude(["allow"]).default("deny"),
    /**
     * What to do with an argument no constraint in `args` claims. `allow`
     * leaves it unbounded, which is an open world: `amount` bounded while
     * `amount_cents` or `force: true` passes freely. Defaults to `allow` so an
     * existing policy is unchanged; new policies should set `deny`.
     */
    unknown_args: z.enum(["allow", "deny", "approve"]).default("allow"),
    reason: z.string().optional()
  })
  .strict();
export type Rule = z.infer<typeof RuleSchema>;

/**
 * A tenant read out of a signature-verified bearer token.
 *
 * The only source kind safe to use when the token arrives per request from
 * the caller, which is the hosted-gateway case. The others take their value
 * from the deployment -- an env var, a static string, a credential the
 * operator placed -- and are trustworthy precisely because nothing the caller
 * controls reaches them.
 *
 * Kept separate from `jwt-claim` rather than added to it as a flag. There is
 * no setting here that turns verification off, and `jwt-claim` keeps meaning
 * what it has always meant instead of quietly becoming unsafe.
 */
export const JwtVerifiedSourceSchema = z
  .object({
    kind: z.literal("jwt-verified"),
    /** The claim carrying the tenant, e.g. "org_id". */
    claim: z.string().min(1),
    /** Where to fetch the signing keys. Dialled through the egress guard. */
    jwks_uri: z.string().url().optional(),
    /** A pinned PEM public key, for a deployment with no JWKS endpoint. */
    public_key: z.string().min(1).optional(),
    /** Both required: a token valid for somewhere else is not valid here. */
    issuer: z.string().min(1),
    audience: z.string().min(1),
    /** Header carrying the token. */
    header_name: z.string().min(1).default("authorization")
  })
  .strict()
  .refine((v) => (v.jwks_uri === undefined) !== (v.public_key === undefined), {
    message: "exactly one of tenant.source.jwks_uri or tenant.source.public_key is required"
  });
export type JwtVerifiedSource = z.infer<typeof JwtVerifiedSourceSchema>;

/**
 * Who may change this deployment's configuration through an API.
 *
 * Deliberately its own block rather than a field on `tenant.source`.
 * `tenant.source` answers "which customer is this", which is a tenancy
 * question; this answers "may they flip a switch", which is an authorization
 * one. Folding them together would also make an admin surface appear the
 * moment anyone configured JWT tenancy, and the common case is multi-tenant
 * hosting with no admin surface at all.
 *
 * One field on purpose. A list of privileged subjects here would be
 * operational state wearing the clothes of reviewed policy.
 */
export const AdminConfigSchema = z
  .object({
    /**
     * The scope a token must carry, compared with exact string equality.
     *
     * Pick one only this deployment's authorization server grants. A scope
     * some other resource server hands out would otherwise let its tokens
     * administer this one — `aud` is verified too, which limits the damage,
     * but the rule should not have to lean on that.
     */
    scope: z.string().min(1)
  })
  .strict();
export type AdminConfig = z.infer<typeof AdminConfigSchema>;

export const TenantSourceSchema = z.union([
  z.object({ kind: z.literal("env"), name: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("header"), name: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("jwt-claim"), name: z.string().min(1), token_env: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("static"), value: z.string().min(1) }).strict(),
  JwtVerifiedSourceSchema
]);
export type TenantSource = z.infer<typeof TenantSourceSchema>;

export const TenantConfigSchema = z
  .object({
    /** Canonical parameter name, e.g. `org_id`. */
    field: z.string().min(1),
    /** Other spellings the same identifier appears under. */
    aliases: z.array(z.string().min(1)).default([]),
    source: TenantSourceSchema,
    /** Where the value is injected into the upstream request. */
    inject: z.array(z.enum(["path", "query", "body", "header"])).default(["path", "query", "body"]),
    /** Header name when `inject` includes "header". */
    header_name: z.string().optional(),
    /**
     * What to do when the agent supplies a tenant value that differs from the
     * one bound to the credential. `deny` refuses the call; `override` silently
     * replaces it. `deny` is the default because a mismatch is a signal.
     */
    on_mismatch: z.enum(["deny", "override"]).default("deny"),
    /** Refuse to start when the source yields no value. */
    required: z.boolean().default(true)
  })
  .strict();
export type TenantConfig = z.infer<typeof TenantConfigSchema>;

export const EgressConfigSchema = z
  .object({
    /** Hostnames, optionally `*.` prefixed and optionally `:port` suffixed. */
    allow: z.array(z.string().min(1)).default([]),
    methods: z.array(z.string().min(1)).default(["GET", "HEAD"]),
    max_body_bytes: z.number().int().positive().default(1_048_576),
    max_request_body_bytes: z.number().int().positive().default(262_144),
    timeout_ms: z.number().int().positive().default(10_000),
    max_redirects: z.number().int().min(0).default(0),
    /** Refuse targets that resolve to loopback, link-local or RFC1918 space. */
    block_private_ips: z.boolean().default(true),
    /** Permit plaintext HTTP. Off by default. */
    allow_http: z.boolean().default(false),
    /** Permit bare IP literals as targets. Off by default. */
    allow_ip_literals: z.boolean().default(false)
  })
  .strict();
export type EgressConfig = z.infer<typeof EgressConfigSchema>;

export const ApprovalsConfigSchema = z
  .object({
    /**
     * `elicit` asks the MCP host; `cli` parks the request for out-of-band
     * review; `both` tries elicitation and falls back to the CLI, which is the
     * only option that works across clients with and without the capability.
     */
    mode: z.enum(["elicit", "cli", "both", "deny"]).default("both"),
    ttl_seconds: z.number().int().positive().default(300),
    /** A grant releases exactly one call. */
    single_use: z.boolean().default(true),
    /**
     * How long a held call stays open waiting for a person to decide in the
     * console, before it is handed back as "waiting for approval". 0 hands it
     * back at once. Kept under a minute, because AI apps give up on a tool
     * call that takes longer than that; a decision made after it is still
     * picked up by the AI's retry of the same call.
     */
    wait_seconds: z.number().int().min(0).max(55).default(0),
    store_path: z.string().default("~/.hmcp/approvals.sqlite")
  })
  .strict();
export type ApprovalsConfig = z.infer<typeof ApprovalsConfigSchema>;

export const AuditConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    path: z.string().default("~/.hmcp/audit.jsonl"),
    /** Tamper-evident chaining. Disabling it is a scanner finding. */
    hash_chain: z.boolean().default(true),
    /** Extra argument names to redact beyond the built-in denylist. */
    redact: z.array(z.string().min(1)).default([]),
    /** Record redacted arguments alongside their hash. */
    record_args: z.boolean().default(true),
    /**
     * What happens to a call policy *permits* when the log cannot take its
     * record: `refuse` does not run it, `continue` runs it unrecorded.
     *
     * `refuse` is the default because "every decision is recorded" is
     * otherwise only true while the disk is healthy. A refusal is never
     * affected either way -- a broken log must not become a way to switch
     * enforcement off.
     */
    on_failure: z.enum(["refuse", "continue"]).default("refuse")
  })
  .strict();
export type AuditConfig = z.infer<typeof AuditConfigSchema>;

export const DefaultsSchema = z
  .object({
    mode: PostureSchema.default("read-only"),
    /** Tools whose effect is unknown. Denying is the whole point. */
    on_unclassified: z.enum(["deny", "approve"]).default("deny")
  })
  .strict();

export const PolicySchema = z
  .object({
    version: z.literal(1),
    name: z.string().optional(),
    /**
     * Whether this policy is applied or only reported.
     *
     * `enforce` is what the rest of this file describes. Under `observe` every
     * call runs, and the audit record of it says what the policy would have
     * decided: the way to put a gateway in front of real work without breaking
     * it, and learn what the agent does before choosing what to allow.
     *
     * Observe mode protects nothing, with one exception: a tool an operator
     * has switched off stays off. It is never the default, so a file that does
     * not ask for it is enforced.
     */
    enforcement: z.enum(["enforce", "observe"]).default("enforce"),
    /**
     * What happens when a tool's advertised contract has changed since this
     * gateway last looked: its description, its schema, its annotations or
     * what it classifies as.
     *
     * `warn` records the finding and goes on serving the tool. It is the
     * default because an upstream rewording its own description is the common
     * case by far, and a gateway that withheld a tool every time its server
     * was upgraded is a gateway people turn off -- which protects nothing at
     * all. The finding is in the audit log, in `status` and in the console.
     *
     * `deny` withholds the tool until someone accepts the change
     * (`hmcp-gateway pin accept <tool>`). That is the right setting wherever
     * the tool list is supposed to be stable, and the wrong one on a laptop
     * that updates its servers weekly.
     */
    on_tool_change: z.enum(["warn", "deny"]).default("warn"),
    results: ResultScanConfigSchema.default(() => ResultScanConfigSchema.parse({})),
    defaults: DefaultsSchema.default(() => DefaultsSchema.parse({})),
    rules: z.array(RuleSchema).default([]),
    tenant: TenantConfigSchema.optional(),
    admin: AdminConfigSchema.optional(),
    egress: EgressConfigSchema.default(() => EgressConfigSchema.parse({})),
    approvals: ApprovalsConfigSchema.default(() => ApprovalsConfigSchema.parse({})),
    audit: AuditConfigSchema.default(() => AuditConfigSchema.parse({})),
    /** Cap on how many tools may be exposed at once. */
    tool_budget: z.number().int().positive().default(40)
  })
  .strict()
  .superRefine((policy, ctx) => {
    const seen = new Set<string>();
    policy.rules.forEach((rule, i) => {
      if (seen.has(rule.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", i, "id"],
          message: `duplicate rule id "${rule.id}" - ids appear in the audit log and must be unique`
        });
      }
      seen.add(rule.id);
      if (rule.args) {
        for (const [arg, c] of Object.entries(rule.args)) {
          // An unwritable path is a startup failure, not a silent no-match
          // that would read as a satisfied bound.
          const parsed = parseArgPath(arg);
          if (!parsed.ok) {
            ctx.addIssue({
              code: "custom",
              path: ["rules", i, "args", arg],
              message: `not a usable argument path: ${parsed.error}`
            });
          }
          if (c.pattern) {
            try {
              new RegExp(c.pattern);
            } catch {
              ctx.addIssue({
                code: "custom",
                path: ["rules", i, "args", arg, "pattern"],
                message: `invalid regular expression: ${c.pattern}`
              });
            }
          }
          if (c.required && c.optional) {
            ctx.addIssue({
              code: "custom",
              path: ["rules", i, "args", arg],
              message: "required and optional cannot both be set"
            });
          }
        }
      }
    });
    if (policy.tenant?.inject.includes("header") && !policy.tenant.header_name) {
      ctx.addIssue({
        code: "custom",
        path: ["tenant", "header_name"],
        message: 'tenant.header_name is required when inject includes "header"'
      });
    }
  });

export type Policy = z.infer<typeof PolicySchema>;

/** Expands a leading `~` and resolves against `base`. */
export function expandPath(p: string, base = process.cwd()): string {
  const expanded = p.startsWith("~/") || p === "~" ? resolve(homedir(), p.slice(1).replace(/^\//, "")) : p;
  return isAbsolute(expanded) ? expanded : resolve(base, expanded);
}

export class PolicyError extends Error {
  constructor(message: string, readonly issues?: readonly { path: string; message: string }[]) {
    super(message);
    this.name = "PolicyError";
  }
}

export function parsePolicy(raw: unknown, source = "<inline>"): Policy {
  const result = PolicySchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message
    }));
    const detail = issues.map((i) => `  ${i.path || "(root)"}: ${i.message}`).join("\n");
    throw new PolicyError(`invalid policy in ${source}:\n${detail}`, issues);
  }
  return result.data;
}

export function loadPolicy(path: string): Policy {
  const full = expandPath(path);
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch (err) {
    throw new PolicyError(`cannot read policy at ${full}: ${(err as Error).message}`);
  }
  return parsePolicy(parseYaml(text), full);
}

/**
 * The posture this project ships: reads allowed, writes and deletes refused,
 * nothing leaves the machine, everything logged.
 */
export function defaultPolicy(): Policy {
  return parsePolicy({ version: 1, name: "default-read-only" });
}
