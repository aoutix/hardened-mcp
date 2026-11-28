import { api, ApiError, type PolicyRule, type RulesPreview, type ToolRulePreview } from "../../api";
import { isGlob } from "./words";

/*
 * Applying a suggested rule, shared by the one-at-a-time dialog and "apply
 * all safe suggestions".
 *
 * A rule whose match is one tool goes through the tool-rule route: it places
 * the rule where it takes effect, carries bounds that govern the tool today,
 * and names the three things that need a person's say-so. A pattern goes
 * through the general rules route, whose only gate is "this loosens".
 * Both are previewed first, and the write is sent with the digest that
 * preview was computed against, so what was shown is what gets written.
 */

export type Plan =
  | { kind: "tool"; body: Record<string, unknown>; preview: ToolRulePreview }
  | { kind: "rules"; rule: PolicyRule; preview: RulesPreview };

export interface Needs {
  /** A written-down decision this reverses. */
  override: { ruleId: string; decision: string; reason: string } | null;
  /** Input limits that exist today and would be gone. */
  drop: string | null;
  /** Lets a tool that deletes run unasked. */
  destructive: boolean;
  /** Lets more through than today. */
  loosens: boolean;
  /** Why this cannot be written from here at all, or null. */
  refused: string | null;
}

const REASON = "Suggested from what watch-only mode recorded";

export async function planRule(serverId: string, tenant: string | null, rule: PolicyRule): Promise<Plan> {
  if (!isGlob(rule.match) && rule.effect) {
    const body: Record<string, unknown> = {
      tool: rule.match,
      effect: rule.effect,
      decision: rule.decision,
      ...(rule.args ? { args: rule.args } : {}),
      ...(rule.on_violation ? { on_violation: rule.on_violation } : {}),
      ...(rule.unknown_args ? { unknown_args: rule.unknown_args } : {}),
      reason: rule.reason ?? REASON
    };
    return { kind: "tool", body, preview: await api.toolRulePreview(serverId, body, tenant) };
  }
  const full: PolicyRule = { ...rule, reason: rule.reason ?? REASON };
  // At the top, as the suggestions are meant: below an existing rule that also matches, it would never be reached.
  return { kind: "rules", rule: full, preview: await api.previewRules(serverId, { op: "add", rule: full, index: 0 }, tenant) };
}

export function needsOf(plan: Plan): Needs {
  if (plan.kind === "tool") {
    const p = plan.preview;
    const override = p.overriddenReason;
    return {
      override,
      drop: p.dropsBounds,
      destructive: plan.body["effect"] === "destructive" && plan.body["decision"] === "allow",
      loosens: p.loosens,
      refused: !p.writable.ok
        ? (p.writable.why ?? "The protection settings file cannot be changed from here.")
        : override && !p.overridesAllowed
          ? `This toolbox does not let the console reverse rule ${override.ruleId}. Change it in the protection settings file instead.`
          : null
    };
  }
  const p = plan.preview;
  return {
    override: null,
    drop: null,
    destructive: false,
    loosens: p.loosens,
    refused: !p.writable.ok
      ? (p.writable.why ?? "The protection settings file cannot be changed from here.")
      : p.loosens && !p.overridesAllowed
        ? "This toolbox lets the console tighten its rules but not loosen them."
        : null
  };
}

/** Write the previewed rule. `acks` are the confirmations the person gave. */
export async function commitPlan(
  serverId: string,
  tenant: string | null,
  plan: Plan,
  acks: { override?: boolean; drop?: boolean; destructive?: boolean; loosens?: boolean }
): Promise<{ warning: string | null }> {
  if (plan.kind === "tool") {
    const p = plan.preview;
    const acknowledged = {
      ...(acks.override && p.overriddenReason ? { overrideDeny: p.overriddenReason.ruleId } : {}),
      ...(acks.drop && p.dropsBounds ? { dropBounds: true } : {}),
      ...(acks.destructive ? { destructiveAllow: true } : {})
    };
    const result = await api.setToolRule(
      serverId,
      {
        ...plan.body,
        expectedDigest: p.expectedDigest,
        ...(Object.keys(acknowledged).length > 0 ? { acknowledged } : {})
      },
      tenant
    );
    return { warning: result.warning };
  }
  const result = await api.addRule(
    serverId,
    plan.rule,
    plan.preview.expectedDigest,
    0,
    acks.loosens ? { loosens: true } : undefined,
    tenant
  );
  return { warning: result.warning };
}

export const needsLoosen = (err: unknown) => err instanceof ApiError && err.needsLoosenAck;
