import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { expandPath, parsePolicy, SecretNameSchema, SecretValueSchema, type Policy } from "hmcp-core";

/** One MCP server the gateway sits in front of. */
/**
 * Relaying the caller's own credential to this upstream instead of holding
 * one for it.
 *
 * Off by default: forwarding a credential somewhere is a decision, and an
 * upstream that was configured with a static header should keep behaving the
 * way it does until someone says otherwise.
 */
export const CredentialPassthroughSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Where the caller's token is placed on the upstream request. */
    header: z.string().min(1).default("authorization"),
    /** Refuse the call rather than fall back to the static headers. */
    required: z.boolean().default(false),
    /**
     * `shared` keeps one upstream connection for the process and varies only
     * the credential, which is what nearly every HTTP API wants. `per-tenant`
     * is reserved for an upstream that binds its MCP session to whichever
     * token initialized it; it is not implemented yet and is rejected rather
     * than silently behaving like `shared`.
     */
    session: z.enum(["shared", "per-tenant"]).default("shared")
  })
  .strict()
  .refine((v) => v.session === "shared", {
    message: 'credential_passthrough.session "per-tenant" is not implemented yet'
  });
export type CredentialPassthrough = z.infer<typeof CredentialPassthroughSchema>;

export const UpstreamSchema = z.discriminatedUnion("transport", [
  z
    .object({
      name: z
        .string()
        .min(1)
        .regex(/^[a-z0-9_]+$/, "an upstream name must be lowercase letters, digits and underscores"),
      transport: z.literal("stdio"),
      /** Overrides the gateway-wide `on_injection` for this upstream alone. */
      on_injection: z.enum(["strip", "deny", "annotate"]).optional(),
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      /**
       * Environment for the child process. Nothing else is inherited. A value
       * is a literal string or `{ secret: name }`, resolved from the
       * locked-keys file (~/.hmcp/secrets.json) when the server starts.
       */
      env: z.record(z.string(), SecretValueSchema).default({}),
      /** Names to pass through from the gateway's own environment. */
      pass_env: z.array(z.string()).default([]),
      cwd: z.string().optional()
    })
    .strict(),
  z
    .object({
      name: z
        .string()
        .min(1)
        .regex(/^[a-z0-9_]+$/, "an upstream name must be lowercase letters, digits and underscores"),
      transport: z.literal("http"),
      /** Overrides the gateway-wide `on_injection` for this upstream alone. */
      on_injection: z.enum(["strip", "deny", "annotate"]).optional(),
      url: z.string().url(),
      /*
       * Static headers, sent on every request to this upstream. Note there is
       * no `${VAR}` expansion and deliberately none: a literal `${...}` here
       * used to be sent verbatim, so a config that looked like it was
       * interpolating a secret was actually shipping the word. It is rejected
       * rather than quietly honoured, and a per-caller credential belongs in
       * credential_passthrough anyway.
       */
      headers: z
        .record(z.string(), SecretValueSchema)
        .refine((h) => !Object.values(h).some((v) => typeof v === "string" && /\$\{[^}]*\}/.test(v)), {
          message:
            "a header value contains ${...}, which is not expanded. Use credential_passthrough for a " +
            "per-caller token, or put the literal value here."
        })
        .default({}),
      credential_passthrough: CredentialPassthroughSchema.default(() => CredentialPassthroughSchema.parse({})),
      /**
       * Sign in to this server (OAuth). The tokens live in the locked-keys
       * file under this name and the gateway refreshes them itself. Cannot be
       * combined with credential_passthrough or a hand-set authorization
       * header: a request carries one credential, and which one must be
       * obvious from the file.
       */
      oauth: z.object({ secret: SecretNameSchema }).strict().optional()
    })
    .strict()
    .superRefine((u, ctx) => {
      if (!u.oauth) return;
      if (u.credential_passthrough.enabled) {
        ctx.addIssue({ code: "custom", path: ["oauth"], message: "oauth cannot be combined with credential_passthrough" });
      }
      if (Object.keys(u.headers).some((h) => h.toLowerCase() === "authorization")) {
        ctx.addIssue({ code: "custom", path: ["oauth"], message: "oauth cannot be combined with an authorization header" });
      }
    })
]);
export type Upstream = z.infer<typeof UpstreamSchema>;

export const GatewayConfigSchema = z
  .object({
    version: z.literal(1),
    name: z.string().default("hmcp-gateway"),
    /** Inline policy, or a path to one. */
    policy: z.union([z.string(), z.record(z.string(), z.unknown())]),
    upstreams: z.array(UpstreamSchema).min(1),
    /**
     * How long one upstream has to finish connecting and answer the first
     * request.
     *
     * Startup is all-or-nothing -- every upstream is connected before
     * anything is served -- so a server that starts and never speaks took the
     * whole gateway with it for as long as the SDK's own request timeout, and
     * then failed with a message that did not name it. Waiting is
     * defensible; not knowing which server to go and look at is not.
     *
     * 20 seconds, because the slow cases are real and legitimate: a container
     * image being pulled, a cold interpreter, a server that reads a large
     * index at startup. Set it higher for an upstream known to be slow, or
     * lower on a machine where a hang should fail fast.
     */
    connect_timeout_ms: z.number().int().positive().default(20_000),
    /**
     * `degraded` (the default): serve with whichever servers connected, keep
     * retrying the rest, and report each one's state to the console. One
     * broken server no longer takes every other server's tools with it.
     * `strict`: the old behaviour -- every server connects, or nothing is
     * served.
     */
    startup: z.enum(["degraded", "strict"]).default("degraded"),
    /**
     * Apply changes to `upstreams` in this file while running: connect what
     * was added, disconnect what was removed, and tell the AI app its tool
     * list changed. Any other change to this file still needs a restart.
     */
    upstream_reload: z.boolean().default(true),
    /**
     * What to do with a tool whose description contains an injection attempt.
     * `strip` replaces the description and keeps the tool usable; `deny` hides
     * the tool; `annotate` leaves the text but prefixes a warning.
     *
     * The default for every upstream, overridable per upstream and then per
     * tool. One setting for a whole gateway made a false positive expensive:
     * `strip` replaces a description wholesale, so a legitimate tool caught by
     * a fuzzy pattern loses the text the model needs and gets misused rather
     * than failing — and the only escape was to weaken the setting everywhere.
     */
    on_injection: z.enum(["strip", "deny", "annotate"]).default("strip"),
    /**
     * Per-tool overrides, keyed by the name the gateway exposes — so
     * `<server>__<tool>` when `namespace` is on.
     *
     * For the reviewed false positive. Written in the config and read in a
     * diff, which is the point: a decision to treat a specific finding on a
     * specific tool as noise should be as visible as any other policy edit.
     *
     * `accept` is available here and *only* here — not as the gateway default
     * and not per upstream. It keeps the upstream's text exactly as written,
     * which is the honest answer for a pattern that fired on a legitimate
     * description: `annotate` would tell the model to treat a real instruction
     * as data, which makes it distrust a tool it should be using.
     *
     * It is safe to offer because a description cannot reach a decision —
     * nothing in `decide()` or `classify()` reads one — so accepting text
     * widens no permission. What it must never do is make the finding
     * disappear, and it does not: the audit record is written either way and
     * the console still shows which patterns matched. The reason it is
     * per-tool only is that a blanket `accept` would simply be injection
     * handling switched off, and then nobody reviewed anything.
     */
    injection_overrides: z.record(z.string(), z.enum(["strip", "deny", "annotate", "accept"])).default({}),
    /** Prefix upstream tool names with `<server>__`. */
    namespace: z.boolean().default(true),
    /**
     * Adopt a change to `policy.yaml` without a restart.
     *
     * On by default, and only for a policy kept in its own file. The
     * asymmetry it removes: the console's exposure switch took effect on the
     * next call because it is a database row both processes read, while
     * tightening an argument bound meant an edit and a restart. The fastest
     * control was the blunt one and the precise one was the slow one, which is
     * backwards for anyone reacting to something in production.
     *
     * It is safe to default on because it is all-or-nothing and fails closed:
     * a file that does not parse or does not validate leaves the previous
     * policy enforcing, and a change to anything this process consumed at
     * startup -- `audit`, `tenant`, `approvals.store_path` -- is refused in
     * full rather than partly applied. `egress` is live: the guard is
     * reconfigured in place, so adding a server's address needs no restart. Every outcome is logged and
     * written to the audit log, adopted or not. See `PolicySource`.
     *
     * Set `false` where policy must only ever change with a deployment.
     */
    policy_reload: z.boolean().default(true),
    /**
     * Whether a reviewer may set a tool's rule from the console or the CLI,
     * which writes one per-tool rule into `policy.yaml`.
     *
     * On by default, because the thing it replaces was a dead end: an upstream
     * that added a tool got it refused, and the only remedy was hand-writing
     * YAML with a trap in it (a rule with no `effect:` silently classifies
     * nothing). A control that has to be found and switched on first would
     * leave that dead end in place for everyone who did not find it.
     *
     * What it opens is bounded in `policy-write.ts` rather than described
     * here: one rule per tool, naming that tool literally, carrying an effect,
     * a decision and argument bounds — and nothing else in the file changes,
     * including the position of every other rule. See `policy_overrides` below
     * for the narrower setting.
     *
     * Set `false` where policy must only ever change with a deployment -- the
     * same reason to set `policy_reload: false`, and usually set together with
     * it. An inline policy is never writable regardless, because this file
     * configures child processes and transports that an edit cannot touch.
     */
    policy_writes: z.boolean().default(true),
    /**
     * The longest agent-facing tool name this gateway will serve. A tool whose
     * name is longer is withheld, like one whose name cannot be read.
     *
     * A model API rejects a request carrying any tool name over 64 characters,
     * which takes down every tool rather than the one. The client adds its own
     * prefix on top of the name served here, so the room left depends on what
     * the gateway's entry is called in that client; `adopt` works it out and
     * writes it here. Unset means no limit, for a client that adds no prefix.
     */
    max_tool_name_length: z.number().int().positive().optional(),
    /**
     * Show a desktop notification when a call is parked for approval.
     *
     * Unset, a gateway serving one client over stdio does and one serving many
     * over HTTP does not: the first is on someone's own machine, the second
     * usually is not. The `HMCP_NOTIFY` environment variable (`0` or `1`)
     * overrides either.
     */
    notify: z.boolean().optional(),
    /**
     * Whether the console and the CLI may *reverse* a decision the policy
     * already makes, as against classifying a tool nothing classified.
     *
     * The distinction is the whole safety story of this feature. Classifying
     * an unclassified tool is additive but uncontroversial: nobody had decided
     * anything, and the gateway was refusing by default. Turning a
     * human-written `deny` — with a reason somebody typed — into `allow` is a
     * different act, and it is the one that ends this product's "the console
     * can only narrow" posture.
     *
     * On by default, because the owner's requirement is that every function be
     * settable from the console, and a capability nobody can find is the thing
     * being fixed. Set `false` to keep the narrower behaviour: the console then
     * still classifies unclassified tools and still tightens anything, but
     * explains rather than offering the control when a change would reverse an
     * existing decision.
     *
     * `policy_writes: false` is the stronger setting and overrides this one —
     * it stops all policy writing, including classification.
     */
    policy_overrides: z.boolean().default(true)
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.upstreams.forEach((upstream, i) => {
      if (seen.has(upstream.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["upstreams", i, "name"],
          message: `duplicate upstream name "${upstream.name}"`
        });
      }
      seen.add(upstream.name);
    });
  });

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;

export interface LoadedGatewayConfig {
  readonly config: GatewayConfig;
  readonly policy: Policy;
}

/**
 * The path every command falls back to when `-c` is not given. Compared
 * against so a missing config can tell "there is nothing here yet" from "the
 * path you typed is wrong" -- two mistakes with different remedies, which both
 * arrived as the same `ENOENT`.
 */
export const DEFAULT_CONFIG_PATH = "gateway.yaml";

/** A config or policy file that is not there. Reported as a message. */
export class ConfigNotFound extends Error {}

/**
 * Turns a failure to read a config file into something that says what to do.
 *
 * `ENOENT: no such file or directory, open '/some/dir/gateway.yaml'` is the
 * first thing a new user sees, and it mentions neither `adopt`, which writes
 * that file, nor `-c`, which points at one elsewhere.
 */
function readConfigFile(full: string, what: "gateway config" | "policy", typed: boolean): string {
  try {
    return readFileSync(full, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
    if (what === "policy") {
      throw new ConfigNotFound(
        `the policy file ${full} does not exist. The gateway config points at it, so either ` +
          `create it or correct the \`policy:\` path in the config.`
      );
    }
    if (typed) {
      throw new ConfigNotFound(`the gateway config ${full} does not exist. Check the path given to -c.`);
    }
    throw new ConfigNotFound(
      `no gateway config here: ${full} does not exist. Run \`hmcp-gateway adopt\` to write one for ` +
        `the servers a client is already using, or pass -c with the path to a config you have.`
    );
  }
}

export function loadGatewayConfig(
  path: string,
  options: {
    /**
     * Whether this path came from `-c` rather than the fallback. A path
     * somebody typed that is missing is a typo; the fallback being missing
     * means there is no config here yet, and `adopt` is what writes one.
     * Decided by the caller, because by this point the path has been
     * expanded and the two look identical.
     */
    readonly typed?: boolean;
  } = {}
): LoadedGatewayConfig {
  const full = expandPath(path);
  const typed = options.typed ?? path !== DEFAULT_CONFIG_PATH;
  const raw = parseYaml(readConfigFile(full, "gateway config", typed)) as unknown;
  const result = GatewayConfigSchema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`invalid gateway config ${full}:\n${detail}`);
  }
  const config = result.data;

  // A relative policy path is relative to the config file's directory, which is
  // what someone writing `policy: ./policy.yaml` means.
  const policy =
    typeof config.policy === "string"
      ? parsePolicy(
          parseYaml(readConfigFile(expandPath(config.policy, dirname(full)), "policy", true)),
          config.policy
        )
      : parsePolicy(config.policy, `${full}#/policy`);

  return { config, policy };
}
