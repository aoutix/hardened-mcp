import type { AuditLog } from "./audit.js";
import { UNCLASSIFIED_RULE } from "./decide.js";
import { loadPolicy, type Effect } from "./policy.js";
import { TOOL_RULE_SET, parseToolRuleDraft, writeToolRule } from "./policy-write.js";
import { policyDigest } from "./runtime-state.js";

/**
 * Saying what a tool does, at the moment a call to it is waiting.
 *
 * A tool nothing classified is held for a person on every call. Classifying
 * it is the thing that stops that, and the natural time to do it is while the
 * question is already in front of someone -- so this is callable from the
 * approval itself, by `hmcp approve --classify` and by the approval prompt,
 * and writes the same rule `hmcp-gateway rule` would.
 *
 * It is deliberately narrow, so that approving calls cannot turn into a
 * quieter way of editing policy:
 *
 * - only for a call held *because* nothing classified the tool. A call held
 *   by a rule or by the posture already has a classification, and changing
 *   it is a decision that belongs in the open;
 * - never a refusal. The person is approving this call; a rule written as a
 *   side effect of that must not be what blocks the retry;
 * - only where the gateway's config allows policy to be written at all.
 */
export interface ClassifyHeldOptions {
  /** The policy file the gateway that held the call is enforcing. */
  readonly policyPath: string;
  /** The held call: which tool, and which rule held it. */
  readonly row: { readonly tool: string; readonly rule_id: string | null };
  readonly effect: Effect;
  /**
   * What calls to the tool get from now on. `approve` keeps every call in
   * front of a person and only removes "unknown"; `allow` lets them run.
   */
  readonly decision: "allow" | "approve";
  readonly actor: string;
  /** `false` where the gateway's `policy_writes` is off. */
  readonly writesAllowed?: boolean | undefined;
  /** Where to record the change, when the caller has a log to hand. */
  readonly audit?: AuditLog | undefined;
  readonly tenant?: string | null | undefined;
  /** How this was asked for, in prose: "hmcp approve", "the approval prompt". */
  readonly via?: string | undefined;
}

export function classifyHeldTool(options: ClassifyHeldOptions): { ruleId: string } {
  const { row, effect, decision, actor } = options;
  if (decision !== "allow" && decision !== "approve") {
    throw new Error(
      `a tool can be classified from an approval as allow or approve, not ${JSON.stringify(decision)}: ` +
        `approving a call must not be what blocks it`
    );
  }
  if (row.rule_id !== UNCLASSIFIED_RULE) {
    throw new Error(
      `this call was held by rule "${row.rule_id}", not for want of a classification, so classifying ` +
        `the tool would not change what happens to the next one`
    );
  }
  if (options.writesAllowed === false) {
    throw new Error(
      `this gateway's config sets policy_writes: false, so its policy is only changed by editing ` +
        `${options.policyPath} by hand`
    );
  }

  const via = options.via ?? "an approval";
  const policy = loadPolicy(options.policyPath);
  const draft = parseToolRuleDraft({
    tool: row.tool,
    effect,
    decision,
    reason: `classified as ${effect} while approving a held call`,
    actor,
    via
  });
  const result = writeToolRule({
    policyPath: options.policyPath,
    draft,
    expectedDigest: policyDigest(policy),
    // A call to it was just held, so a gateway was serving it.
    knownToLiveSurface: true,
    writesAllowed: true
  });
  if (result.kind !== "written") throw new Error(result.why);

  options.audit?.append({
    tool: draft.tool,
    effect: draft.effect,
    decision,
    tenant: options.tenant ?? null,
    rule_id: TOOL_RULE_SET,
    reason:
      `${draft.tool} classified as ${draft.effect} by ${actor} via ${via}; rule "${result.rule!.id}" ` +
      `written to ${options.policyPath}. ` +
      (decision === "approve" ? "Calls still wait for a person." : "Calls now run without asking."),
    outcome: "completed",
    args_redacted: {
      tool: draft.tool,
      effect: draft.effect,
      decision,
      rule_id: result.rule!.id,
      origin: via,
      policy_digest_before: result.previousDigest,
      policy_digest_after: result.digest
    }
  });
  return { ruleId: result.rule!.id };
}
