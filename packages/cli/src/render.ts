import { approvalViolations, type ApprovalRow, type AuditRecord } from "hmcp-core";

/**
 * Rendering a parked approval for a human.
 *
 * Its own module because `cli.ts` parses `process.argv` as soon as it is
 * imported, so nothing in it can be exercised without running the program.
 * What a reviewer is shown before they release a destructive call is worth
 * testing directly.
 */

/**
 * Which server and customer a row belongs to, for an operator reading a file
 * that holds several of both.
 *
 * A row written before scoping existed carries neither, and says so rather
 * than being quietly attributed to whoever is looking.
 */
export function scopeLabel(row: { component: string; tenant: string }): string {
  if (!row.component && !row.tenant) return "(unscoped, pre-upgrade)";
  const tenant = row.tenant ? `/${row.tenant}` : "";
  return `${row.component || "(none)"}${tenant}`;
}

export function describePending(row: ApprovalRow): string {
  let args = row.args_redacted;
  try {
    args = JSON.stringify(JSON.parse(row.args_redacted), null, 2);
  } catch {
    /* leave as stored */
  }
  const violations = approvalViolations(row);
  return [
    `  id:       ${row.id}`,
    `  scope:    ${scopeLabel(row)}`,
    `  tool:     ${row.tool}  (${row.effect ?? "unclassified"})`,
    `  asked by: ${row.actor}  session ${row.session.slice(0, 8)}`,
    `  because:  ${row.reason}`,
    `  expires:  ${new Date(row.expires_at).toISOString()}`,
    /*
     * Which bound was exceeded, and by how much. The arguments below are
     * redacted, truncated past 100 array elements and collapsed past depth
     * 12, so for a call held by an argument bound this can be the only place
     * the value being decided on is visible at all — and approving a binding
     * over a value the reviewer was never shown is the worst version of this.
     */
    ...(violations.length > 0
      ? [`  outside:  ${violations.join("\n            ")}`]
      : []),
    `  arguments (secrets redacted):`,
    args
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n")
  ].join("\n");
}

/**
 * One audit record, as lines for a listing.
 *
 * A record written in observe mode carries the decision policy *would* have
 * made and the outcome that actually happened, so "deny / completed" is not a
 * contradiction there: the call ran and enforcement would have refused it.
 * Printed as it stands that reads as a bug, so it is spelled out.
 */
export function describeAuditRecord(r: AuditRecord): string[] {
  const indent = " ".repeat(26);
  if (r.observe) {
    const ran = r.outcome === "error" ? "ran and failed" : "ran";
    const lines = [
      `${r.ts}  observe ${`would ${r.decision}`.padEnd(16)} ${r.tool.padEnd(30)} ` +
        `${(r.effect ?? "-").padEnd(12)} ${r.rule_id}`
    ];
    if (r.decision !== "allow" || r.outcome !== "completed") {
      lines.push(`${indent}not enforced: the call ${ran}. ${r.outcome === "error" ? (r.error ?? "") : r.reason}`.trimEnd());
    }
    return lines;
  }
  const lines = [
    `${r.ts}  ${r.decision.padEnd(7)} ${r.outcome.padEnd(16)} ${r.tool.padEnd(30)} ` +
      `${(r.effect ?? "-").padEnd(12)} ${r.rule_id}`
  ];
  // An error explains the outcome better than the rule that permitted it.
  const detail = r.outcome === "error" ? r.error || r.reason : r.reason || r.error;
  if (r.decision !== "allow" || r.outcome !== "completed") lines.push(`${indent}${detail ?? ""}`);
  return lines;
}
