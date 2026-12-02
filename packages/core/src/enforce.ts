import { policyDigest } from "./runtime-state.js";
import { decide } from "./decide.js";
import { EgressDenied } from "./egress.js";
import { EXPOSURE_RULE } from "./exposure.js";
import type { ApprovalBroker } from "./approvals.js";
import type { AuditClient, AuditLog, AuditVia } from "./audit.js";
import type { Decision } from "./decide.js";
import type { Effect, Policy } from "./policy.js";

/**
 * The enforcement pipeline the gateway runs every upstream call through:
 * classify, decide, obtain approval if the decision calls for it, run the call,
 * and record the outcome either way. Both halves of this project call it so the
 * two cannot drift apart.
 */

export interface CallResult {
  readonly ok: boolean;
  /** Text handed back to the agent. */
  readonly message: string;
  readonly decision: Decision;
  readonly approvalId: string | null;
  readonly upstream?: {
    host: string | null;
    method: string | null;
    path: string | null;
    status: number | null;
    bytes: number | null;
  } | null;
}

export interface EnforceOptions {
  readonly policy: Policy;
  readonly audit: AuditLog;
  readonly approvals: ApprovalBroker;
  readonly tenantValue?: string | undefined;
  readonly actor?: string;
  readonly session?: string;
  /**
   * The app that made the call, as it reports itself. Written to the audit
   * records and nowhere else: it is unverified, so it never reaches
   * `decide()`, the approval request, or a grant.
   */
  readonly client?: AuditClient | undefined;
  /** The sign-in connection and app the call came through. Written to the audit records only. */
  readonly via?: AuditVia | undefined;
}

export interface EnforceCall<T> {
  readonly tool: string;
  readonly effect: Effect | undefined;
  readonly args: Record<string, unknown>;
  /**
   * Set when an exposure override has switched this tool off. Resolved by the
   * caller, which is the half that knows the server's identity and owns the
   * approvals database handle.
   */
  readonly disabled?: { readonly reason: string } | undefined;
  /** Shown to a human in the approval prompt. */
  readonly target?: string;
  /** Runs only after the decision permits it. */
  readonly run: () => Promise<{
    result: T;
    upstream?: CallResult["upstream"];
  }>;
}

export type EnforceOutcome<T> =
  | { readonly kind: "ok"; readonly result: T; readonly decision: Decision; readonly approvalId: string | null }
  | {
      readonly kind: "refused";
      readonly message: string;
      readonly decision: Decision;
      /** Set when the call was not refused but parked for a person to approve. */
      readonly pending?: { readonly approvalId: string; readonly isNew: boolean };
    };

/**
 * Runs one tool call under policy. `run` is invoked only on a permitting
 * decision; a refusal never reaches it, so there is no path where the upstream
 * is touched before the decision is made.
 */
export async function enforceCall<T>(options: EnforceOptions, call: EnforceCall<T>): Promise<EnforceOutcome<T>> {
  const { policy, audit, approvals } = options;
  const started = Date.now();
  const { args_hash, args_redacted } = audit.prepareArgs(call.args);

  const base = {
    tool: call.tool,
    args_hash,
    args_redacted,
    tenant: options.tenantValue ?? null,
    actor: options.actor,
    session: options.session,
    client: options.client,
    via: options.via
  };

  const decision = decide({
    tool: call.tool,
    effect: call.effect,
    args: call.args,
    policy,
    tenant: policy.tenant ? { expected: options.tenantValue } : undefined,
    ...(call.disabled ? { disabled: true, disabledReason: call.disabled.reason } : {})
  });

  let approvalId: string | null = null;
  let grantId: string | null = null;

  /*
   * Observe mode: the decision above is recorded and not applied. The call
   * runs whatever it says, nobody is asked, and no approval or grant is spent
   * on it.
   *
   * One decision is still applied. A tool an operator has switched off is an
   * explicit act by a person, usually in a hurry, and "it was only observing"
   * is not something they should have to remember at that moment. So the kill
   * switch works in both modes, and its refusal is recorded as the real
   * refusal it is.
   */
  const observing = policy.enforcement === "observe" && decision.ruleId !== EXPOSURE_RULE;
  const mark = observing ? ({ observe: true } as const) : {};

  if (!observing && decision.kind === "deny") {
    audit.append({
      ...base,
      effect: decision.effect,
      decision: "deny",
      rule_id: decision.ruleId,
      reason: decision.reason,
      outcome: "denied",
      duration_ms: Date.now() - started
    });
    return {
      kind: "refused",
      decision,
      // `agentReason` where the decision drew a line between what the record
      // should say and what the caller should be told; `reason` otherwise.
      message:
        `Refused by policy (${decision.ruleId}): ${decision.agentReason ?? decision.reason}. ` +
        `The person's protection settings block this, so it cannot be approved; trying again will not help. ` +
        `Tell them it was blocked.`
    };
  }

  if (!observing && decision.kind === "approve") {
    const outcome = await approvals.request({
      tool: call.tool,
      effect: decision.effect,
      args: call.args,
      reason: decision.reason,
      actor: options.actor ?? "agent",
      session: options.session ?? "unknown",
      target: call.target,
      ruleId: decision.ruleId,
      // Recorded on the row so an auditor reading a past grant can say which
      // bounds it was judged against, not only what the bounds are now.
      policyDigest: policyDigest(policy),
      ...(decision.violations ? { violations: decision.violations } : {}),
      ...(decision.heldArgs ? { heldArgs: decision.heldArgs } : {})
    });

    if (!outcome.granted) {
      audit.append({
        ...base,
        effect: decision.effect,
        decision: "approve",
        rule_id: decision.ruleId,
        /*
         * Both halves: what policy decided, and what became of the approval.
         * For a call held by an argument bound the first half is the only
         * place the log says *which* bound was exceeded, and a log that
         * records a hold without recording why is the half of this feature
         * nobody can audit. Values under a redacted key are already
         * `<redacted>` by the time they reach here.
         */
        reason: decision.violations?.length
          ? `${outcome.reason} — ${decision.reason}`
          : outcome.reason,
        outcome: outcome.refusedByPerson ? "denied" : "pending-approval",
        approval_id: outcome.approvalId,
        duration_ms: Date.now() - started
      });
      const message = [
        outcome.refusedByPerson
          ? `Refused by the person: ${outcome.reason}`
          : `Approval required (${decision.ruleId}): ${outcome.reason}`,
        outcome.instructions
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        kind: "refused",
        decision,
        message,
        ...(outcome.parked && outcome.approvalId
          ? { pending: { approvalId: outcome.approvalId, isNew: outcome.parked === "new" } }
          : {})
      };
    }
    approvalId = outcome.approvalId;
    grantId = outcome.via === "standing" ? (outcome.grantId ?? null) : null;

    if (grantId) {
      // Recorded before the call runs, and separately from the call's own
      // record, so that spending a pre-approval is auditable even if the
      // upstream request then fails. This is the "every pre-approval is in the
      // log" guarantee for the use half; create and revoke are written by
      // whoever manages the grant.
      audit.append({
        ...base,
        effect: decision.effect,
        decision: "approve",
        rule_id: "standing_grant.use",
        reason: `released by standing grant ${grantId} without asking a human: ${decision.reason}`,
        outcome: "completed",
        approval_id: approvalId,
        grant_id: grantId,
        duration_ms: Date.now() - started
      });
    }
  }

  /*
   * The call is permitted. Before it touches the upstream, check that the
   * record of it can be written: once the upstream has acted there is no
   * taking it back, and a call that ran with nothing written down is the one
   * outcome an audit log exists to rule out. Refusals above never pass
   * through here, so a broken log cannot be used to switch enforcement off.
   */
  if (policy.audit.enabled && policy.audit.on_failure === "refuse") {
    try {
      audit.assertWritable();
    } catch (err) {
      const why = (err as Error).message;
      process.stderr.write(`[hmcp] refusing ${call.tool}: the audit log at ${audit.path} cannot be written: ${why}\n`);
      return {
        kind: "refused",
        decision,
        message:
          `Refused: this call was permitted, but the audit log cannot be written (${why}) and policy ` +
          `(audit.on_failure: refuse) does not let a call run unrecorded. This is a fault in the gateway's ` +
          `own storage, not in the request; whoever runs the gateway needs to fix it.`
      };
    }
  }

  try {
    const { result, upstream } = await call.run();
    /*
     * An MCP tool reports its own failure in the result (`isError: true`),
     * not by throwing: a key the service refused, a file it could not write.
     * Recorded as completed, that call read as fine everywhere -- Activity,
     * Home, "nothing needs a look" -- while every use of the tool failed.
     */
    const toolError = toolErrorText(result);
    audit.append({
      ...base,
      ...mark,
      effect: decision.effect,
      decision: decision.kind,
      rule_id: decision.ruleId,
      reason: decision.reason,
      outcome: toolError === null ? "completed" : "error",
      ...(toolError === null ? {} : { error: audit.prepareText(toolError, call.args) }),
      approval_id: approvalId,
      grant_id: grantId,
      upstream: upstream ?? null,
      duration_ms: Date.now() - started
    });
    return { kind: "ok", result, decision, approvalId };
  } catch (err) {
    // Written by the upstream, so it is untrusted text on its way to disk: a
    // validation error that quotes the value it rejected would otherwise put
    // back the secret `args_redacted` has just taken out.
    const message = audit.prepareText(describeError(err), call.args);
    audit.append({
      ...base,
      ...mark,
      effect: decision.effect,
      decision: decision.kind,
      rule_id: decision.ruleId,
      reason: decision.reason,
      outcome: "error",
      error: message,
      approval_id: approvalId,
      grant_id: grantId,
      duration_ms: Date.now() - started
    });
    return { kind: "refused", decision, message };
  }
}

function describeError(err: unknown): string {
  if (err instanceof EgressDenied) return `Egress refused (${err.code}): ${err.message}`;
  return (err as Error)?.message ?? String(err);
}

/**
 * The text of a tool result that reports its own failure, or null for one
 * that does not. Cut short: it is a pointer for a person, not a transcript.
 */
export function toolErrorText(result: unknown): string | null {
  if (result === null || typeof result !== "object") return null;
  const r = result as { isError?: unknown; content?: unknown };
  if (r.isError !== true) return null;
  const parts = Array.isArray(r.content)
    ? r.content
        .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
        .filter((t) => t !== "")
    : [];
  const text = parts.join(" ").replace(/\s+/g, " ").trim() || "the tool reported an error";
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}
