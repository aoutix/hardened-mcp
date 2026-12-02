import { dirname } from "node:path";
import { expandPath, type Policy } from "hmcp-core";
import { DEFAULT_CONFIG_PATH, loadGatewayConfig, type GatewayConfig } from "./config.js";
import { Gateway, type GatewayOptions } from "./gateway.js";

export interface OpenedGateway {
  readonly gateway: Gateway;
  readonly config: GatewayConfig;
  readonly policy: Policy;
  /** The directory every relative path in the config and policy is resolved against. */
  readonly base: string;
}

/**
 * Builds a gateway from a config file, the way every command should.
 *
 * The one thing this adds to `new Gateway(...)` is the base directory. A
 * gateway is launched by an MCP client from wherever that client happens to
 * be, and `policy: ./policy.yaml` or `audit.path: ./audit.jsonl` mean "beside
 * this config", not "in whatever directory the process started in". The
 * config loader already read the policy from beside the config; without the
 * same base here the gateway then *watched* a different path for edits and
 * opened its log and database somewhere else -- so it never adopted a policy
 * change, and the console, which resolves against the config's directory,
 * read a log the gateway was not writing.
 */
export function openGateway(configPath: string, options: Pick<GatewayOptions, "notify"> = {}): OpenedGateway {
  const { config, policy, base, full } = readGatewayFiles(configPath);
  // `configPath` is what a running gateway watches for servers being added or removed.
  return {
    gateway: new Gateway({ config, policy, cwd: base, policyPath: full, configPath: full, ...options }),
    config,
    policy,
    base
  };
}

/**
 * The config and policy, and the directory relative paths in them are read
 * against, exactly as `openGateway` reads them, without building a gateway.
 * For commands that only need a setting from the policy.
 */
export function readGatewayFiles(configPath: string): Omit<OpenedGateway, "gateway"> & { readonly full: string } {
  const full = expandPath(configPath);
  const base = dirname(full);
  // Judged on the path as given, before expansion flattened the difference
  // between the fallback and one somebody typed.
  const { config, policy } = loadGatewayConfig(full, { typed: configPath !== DEFAULT_CONFIG_PATH });
  return { config, policy, base, full };
}
