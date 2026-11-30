import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApprovalStore, policyDigest, type Policy, type ToolInventoryInput } from "hmcp-core";
import type { RegistryEntry } from "hmcp-core";

/**
 * A registered gateway, for the console's tests.
 *
 * The console never connects a gateway's upstreams, so the upstream command
 * here is never run and does not need to exist. What the console *does* read is
 * the config, and whatever the gateway published into the approvals database —
 * so a test stands in for a running gateway by publishing, exactly as
 * `announceServing` does, rather than by writing a file the console parses.
 */
export interface GatewayFixture {
  readonly dir: string;
  readonly configPath: string;
  readonly storePath: string;
  readonly auditPath: string;
  readonly component: string;
  readonly entry: RegistryEntry;
  /**
   * The standalone policy file, when `policyFile` was asked for. `null` for the
   * inline policy every other fixture writes — which is the shape that cannot
   * be classified from the console, and so is the fixture the refusal cases
   * come free from.
   */
  readonly policyPath: string | null;
}

export interface GatewayFixtureOptions {
  readonly name?: string;
  readonly id?: string;
  /** Extra keys inside the policy's `egress:` block. */
  readonly egressLines?: readonly string[];
  /** Extra keys at the top level of the inline `policy:` block. */
  readonly policyLines?: readonly string[];
  readonly hashChain?: boolean;
  readonly tenant?: readonly string[];
  /**
   * An extra HTTP upstream carrying this static header value, for asserting the
   * console never echoes an upstream's credential.
   */
  readonly upstreamSecret?: string;
  readonly mode?: string;
  readonly approvalsMode?: string;
  readonly audit?: boolean;
  /** Where the audit log goes; defaults to the fixture's own folder. Two fixtures can share one. */
  readonly auditPath?: string;
  readonly rules?: readonly string[];
  /**
   * Write the policy to its own `policy.yaml` and point `gateway.yaml` at it,
   * rather than inlining it.
   *
   * Needed because a classification is appended to a policy *file*: an inline
   * policy is deliberately not reloadable and is refused. Off by default, so
   * every existing fixture keeps the shape it had.
   */
  readonly policyFile?: boolean;
  /** `policy_writes` in `gateway.yaml`. Defaults to the schema's `true`. */
  readonly policyWrites?: boolean;
  /** `policy_reload` in `gateway.yaml`. Defaults to the schema's `true`. */
  readonly policyReload?: boolean;
}

export function writeGatewayFixture(dir: string, options: GatewayFixtureOptions = {}): GatewayFixture {
  const name = options.name ?? "notes";
  const id = options.id ?? "gw";
  const storePath = join(dir, "approvals.sqlite");
  const auditPath = options.auditPath ?? join(dir, "audit.jsonl");
  const configPath = join(dir, "gateway.yaml");
  mkdirSync(dir, { recursive: true });

  const rules =
    options.rules ?? ["- id: allow-reads", '  match: "get_*"', "  effect: read", "  decision: allow"];

  /*
   * The policy body, written once and then either inlined under `policy:` with
   * two spaces of extra indentation or dropped into its own file. Built as one
   * list so the two shapes cannot drift into describing different policies.
   */
  const policyBody = [
    "version: 1",
    "defaults:",
    `  mode: ${options.mode ?? "read-only"}`,
    ...(options.policyLines ?? []),
    "rules:",
    ...rules.map((line) => `  ${line}`),
    ...(options.tenant ?? []),
    "egress:",
    '  allow: ["api.example.com"]',
    ...(options.egressLines ?? []).map((line) => `  ${line}`),
    "approvals:",
    `  mode: ${options.approvalsMode ?? "cli"}`,
    `  store_path: ${storePath}`,
    "audit:",
    `  enabled: ${options.audit ?? false}`,
    `  path: ${auditPath}`,
    ...(options.hashChain ? ["  hash_chain: true"] : [])
  ];

  const policyPath = options.policyFile ? join(dir, "policy.yaml") : null;
  if (policyPath) writeFileSync(policyPath, policyBody.join("\n") + "\n");

  writeFileSync(
    configPath,
    [
      "version: 1",
      `name: ${name}`,
      ...(options.policyWrites === undefined ? [] : [`policy_writes: ${options.policyWrites}`]),
      ...(options.policyReload === undefined ? [] : [`policy_reload: ${options.policyReload}`]),
      "upstreams:",
      "  - name: notes",
      "    transport: stdio",
      "    command: node",
      '    args: ["--version"]',
      ...(options.upstreamSecret
        ? [
            "  - name: billing",
            "    transport: http",
            "    url: https://api.example.com/mcp",
            "    headers:",
            `      authorization: "Bearer ${options.upstreamSecret}"`
          ]
        : []),
      "on_injection: strip",
      "namespace: false",
      ...(policyPath ? [`policy: ${policyPath}`] : ["policy:", ...policyBody.map((line) => `  ${line}`)]),
      ""
    ].join("\n")
  );

  return {
    dir,
    configPath,
    storePath,
    auditPath,
    policyPath,
    component: `gateway:${name}`,
    entry: {
      id,
      kind: "gateway",
      label: "Notes gateway",
      config_path: configPath,
      added_at: new Date().toISOString()
    }
  };
}

/** One upstream tool, in the shape a gateway publishes. */
export function tool(name: string, over: Partial<ToolInventoryInput> = {}): ToolInventoryInput {
  return {
    tool: name,
    upstream: "notes",
    effect: "read",
    effectSource: "policy",
    description: `${name} does a thing.`,
    rawDescription: `${name} does a thing.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    hidden: false,
    injection: null,
    ...over
  };
}

/**
 * The made-up pid a published surface uses by default. No machine can be running
 * it (above Linux's highest pid, 4,194,304, and macOS's, 99,999; odd, which
 * Windows never uses), so whether it counts as running depends only on what
 * the test wrote, never on what else happens to run on the test machine.
 */
export const FIXTURE_PID = 4_194_313;

/**
 * Stands in for a running gateway: publishes a surface and announces liveness.
 *
 * Every part matters. A console trusts an inventory only while the pid that
 * wrote it is a running process, so a test that published without announcing
 * would be testing the stale path. A running gateway beats a heartbeat row as
 * well as announcing, and the heartbeat is what proves a made-up pid like this
 * one is running: a `runtime_state` row on its own is believed only for a pid
 * that exists on this machine.
 */
export function publishSurface(
  fixture: GatewayFixture,
  tools: readonly ToolInventoryInput[],
  options: { pid?: number; policy?: Policy; lastSeen?: number; digest?: string } = {}
): void {
  const store = new ApprovalStore(fixture.storePath);
  const pid = options.pid ?? FIXTURE_PID;
  const lastSeen = options.lastSeen ?? Date.now();
  store.publishInventory(fixture.component, pid, tools);
  store.recordRuntimeState({
    component: fixture.component,
    pid,
    started_at: lastSeen,
    last_seen: lastSeen,
    policy_digest: options.digest ?? (options.policy ? policyDigest(options.policy) : "unknown"),
    policy_path: fixture.configPath
  });
  store.writeLiveState({
    component: fixture.component,
    pid,
    config_digest: "fixture",
    applied_at: new Date(lastSeen).toISOString(),
    refusal: null,
    upstreams: [],
    heartbeat_at: new Date(lastSeen).toISOString()
  });
  store.close();
}
