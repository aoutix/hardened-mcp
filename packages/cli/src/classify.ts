import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AuditLog,
  classifyHeldTool,
  expandPath,
  loadPolicy,
  type ApprovalRow,
  type ApprovalStore,
  type Effect
} from "hmcp-core";

/**
 * `hmcp approve <id> --classify <effect>`.
 *
 * Its own module because `cli.ts` parses `process.argv` as soon as it is
 * imported, so nothing in it can be exercised without running the program.
 *
 * `hmcp` is pointed at an approvals database, not at a gateway, so it has to
 * find the policy file for the call it is approving. The gateway that held
 * the call publishes the config it was started from; this follows that to the
 * `policy:` file beside it. It reads two keys out of that config and nothing
 * else, so this package does not have to depend on the gateway's.
 */

export class ClassifyError extends Error {}

export interface ClassifyOnApprove {
  readonly store: ApprovalStore;
  readonly row: ApprovalRow;
  readonly effect: Effect;
  readonly actor: string;
}

/**
 * The policy file of the gateway a row belongs to, and whether it may be
 * written. `fallback` is what to tell the operator to do instead when it
 * cannot be found.
 */
export function policyFor(
  store: ApprovalStore,
  row: { readonly component: string; readonly tool?: string },
  fallback = `Classify it with the gateway's own command instead: hmcp-gateway rule ${row.tool ?? "<tool>"}`
): { policyPath: string; writesAllowed: boolean } {
  const state = store.runtimeState(row.component);
  if (!state || !state.policy_path) {
    throw new ClassifyError(
      `no gateway has recorded where the config for "${row.component}" is, so the policy to write cannot be found. ` +
        fallback
    );
  }
  const configPath = expandPath(state.policy_path);
  if (!existsSync(configPath)) {
    throw new ClassifyError(`the gateway config recorded for "${row.component}" is not at ${configPath}. ${fallback}`);
  }
  const config = parseYaml(readFileSync(configPath, "utf8")) as { policy?: unknown; policy_writes?: unknown } | null;
  if (typeof config?.policy !== "string") {
    throw new ClassifyError(
      `the policy for "${row.component}" is inline in ${configPath}, which is not edited from here. ` +
        fallback
    );
  }
  return {
    policyPath: expandPath(config.policy, dirname(configPath)),
    writesAllowed: config.policy_writes !== false
  };
}

/**
 * Writes the rule. Does not decide the approval: the caller does that next,
 * so a classification that cannot be written stops before anything changes.
 */
export function classifyOnApprove(options: ClassifyOnApprove): {
  ruleId: string;
  decision: "allow" | "approve";
  policyPath: string;
} {
  const { store, row, effect, actor } = options;
  const { policyPath, writesAllowed } = policyFor(store, row);
  const policy = loadPolicy(policyPath);

  /*
   * What calls get from now on follows the posture rather than being asked
   * for: a read runs, anything that mutates keeps waiting for a person. That
   * is what the gateway would have done had the tool been classified from the
   * start, so saying what the tool *is* does not also become a way of
   * granting it more than the policy grants its kind.
   */
  const decision = effect === "read" && policy.defaults.mode !== "locked" ? "allow" : "approve";

  try {
    const { ruleId } = classifyHeldTool({
      policyPath,
      row,
      effect,
      decision,
      actor,
      writesAllowed,
      audit: new AuditLog({ config: policy.audit, component: row.component, actor, cwd: dirname(policyPath) }),
      tenant: row.tenant || null,
      via: "hmcp approve"
    });
    return { ruleId, decision, policyPath };
  } catch (err) {
    throw new ClassifyError((err as Error).message);
  }
}
