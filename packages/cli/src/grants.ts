import { dirname } from "node:path";
import {
  AuditLog,
  RememberError,
  hasLooseListItems,
  isOlderRemembered,
  loadPolicy,
  rememberOnApprove as rememberShared,
  type ApprovalRow,
  type ApprovalStore,
  type StandingGrantRow
} from "hmcp-core";
import { ClassifyError, policyFor } from "./classify.js";

/**
 * Standing grants from the terminal: making one while approving a call
 * (`hmcp approve <id> --remember`), and seeing and withdrawing them
 * (`hmcp grant list`, `hmcp grant revoke`).
 *
 * Its own module because `cli.ts` parses `process.argv` as soon as it is
 * imported. A grant made from a terminal has to be visible and reversible
 * from one, which is why the last two exist: before them a standing grant
 * could only be seen or withdrawn in the console.
 */

export class GrantCommandError extends Error {}

/** `10m`, `1h`, `8h`, `2d`, `90s`, or a bare number of seconds. */
export function parseDuration(text: string): number {
  const match = /^(\d+)([smhd])?$/.exec(text.trim());
  const seconds = match ? Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2] ?? "s"]! : 0;
  if (!match || seconds <= 0) {
    throw new GrantCommandError(`"${text}" is not a length of time. Write it like 10m, 1h, 8h or 2d.`);
  }
  return seconds;
}

const INSTEAD = "Approve this call on its own, or write the pre-approval in the console.";

/** The audit log of the gateway a row belongs to, written under the operator's name. */
function auditFor(store: ApprovalStore, component: string, actor: string): { audit: AuditLog; policyPath: string } {
  const { policyPath } = policyFor(store, { component }, INSTEAD);
  const policy = loadPolicy(policyPath);
  return {
    policyPath,
    audit: new AuditLog({ config: policy.audit, component, actor, cwd: dirname(policyPath) })
  };
}

export interface RememberOnApprove {
  readonly store: ApprovalStore;
  readonly row: ApprovalRow;
  readonly ttlSeconds: number;
  readonly maxUses: number | null;
  readonly actor: string;
}

/**
 * Creates the grant. Does not decide the approval: the caller does that
 * next, so a grant that cannot be written stops before anything changes.
 *
 * The rules for what may be remembered live in core, shared with the
 * console; this only finds the policy and the log from a terminal.
 */
export function rememberOnApprove(options: RememberOnApprove): StandingGrantRow {
  const { store, row, actor } = options;
  /*
   * Not for a call the Claude Code guard held (its component, written out:
   * this package does not depend on the gateway's). Refused for the same
   * reason and in the same words as in the console: a grant would be bounded
   * by whichever policy is found here, not necessarily the one the guard
   * checks calls against.
   */
  if (row.component === "guard:claude-code") {
    throw new GrantCommandError(
      `"Approve and remember" is not offered for Claude Code's own tools. Approve this call on its own, or add a ` +
        `rule for this tool (claude-code__…) to the toolbox's policy. Nothing was approved.`
    );
  }
  try {
    const { audit, policyPath } = auditFor(store, row.component, actor);
    return rememberShared({
      scoped: store.scoped({ component: row.component, tenant: row.tenant }),
      audit,
      row,
      policy: loadPolicy(policyPath),
      ttlSeconds: options.ttlSeconds,
      maxUses: options.maxUses,
      actor,
      via: "hmcp approve"
    });
  } catch (err) {
    if (err instanceof RememberError || err instanceof ClassifyError) throw new GrantCommandError(err.message);
    throw err;
  }
}

/** Every grant in the file, newest first. Live ones only unless asked for all. */
export function listGrants(store: ApprovalStore, options: { all?: boolean } = {}): StandingGrantRow[] {
  const rows: StandingGrantRow[] = [];
  for (const scope of store.listScopes()) {
    rows.push(...store.scoped(scope).listGrants({ activeOnly: !options.all, limit: 1000 }));
  }
  return rows.sort((a, b) => b.created_at - a.created_at);
}

/**
 * Withdraws one grant, wherever in the file it is.
 *
 * Revoking only ever tightens, so it is kept even when the audit record
 * cannot be written; the failure is reported instead of undoing the fix.
 */
export function revokeGrant(options: {
  readonly store: ApprovalStore;
  readonly id: string;
  readonly actor: string;
}): StandingGrantRow & { warning?: string } {
  const { store, id, actor } = options;
  for (const scope of store.listScopes()) {
    const scoped = store.scoped(scope);
    const existing = scoped.getGrant(id);
    if (!existing) continue;
    const revoked = scoped.revokeGrant(id, actor);
    if (!revoked) throw new GrantCommandError(`standing grant ${id} is already ${existing.state}.`);
    try {
      auditFor(store, revoked.component, actor).audit.appendStrict({
        tool: revoked.tool_match,
        decision: "deny",
        tenant: revoked.tenant || null,
        rule_id: "standing_grant.revoke",
        reason: `standing grant ${revoked.id} revoked by ${actor} via hmcp grant revoke after ${revoked.uses} use(s)`,
        outcome: "completed",
        grant_id: revoked.id
      });
    } catch (err) {
      return { ...revoked, warning: `the grant was revoked but the audit record failed: ${(err as Error).message}` };
    }
    return revoked;
  }
  throw new GrantCommandError(`no standing grant with id "${id}". Run "hmcp grant list" to see what is live.`);
}

/** One grant, as lines for a listing. */
export function describeGrant(grant: StandingGrantRow, now = Date.now()): string[] {
  const left = Math.max(0, grant.expires_at - now);
  const remaining =
    left >= 5_400_000 ? `${Math.round(left / 3_600_000)}h` : left >= 90_000 ? `${Math.round(left / 60_000)}m` : `${Math.round(left / 1000)}s`;
  const uses = grant.max_uses === null ? `${grant.uses} used, no cap` : `${grant.uses} of ${grant.max_uses} used`;
  const older = isOlderRemembered(grant);
  let bounds = older ? "none named: only a call with no arguments at all" : "none: any arguments";
  try {
    const constraints = JSON.parse(grant.constraints) as Record<string, unknown>;
    const parts = Object.entries(constraints).map(([path, c]) => `${path} ${JSON.stringify(c)}`);
    if (parts.length > 0) bounds = older ? `only these arguments: ${parts.join("; ")}` : parts.join("; ");
  } catch {
    bounds = "unreadable, so this grant matches nothing";
  }
  const loose = hasLooseListItems(grant);
  const state =
    loose && grant.state === "active"
      ? "active, needs approving again: made by an older version, which did not keep list items together, it releases nothing"
      : older && grant.state === "active"
        ? "active, needs approving again: made by an older version, it releases only what it names"
        : grant.state;
  return [
    `  id:       ${grant.id}  (${state})`,
    `  scope:    ${grant.component || "(none)"}${grant.tenant ? `/${grant.tenant}` : ""}`,
    `  tool:     ${grant.tool_match}${grant.effect ? `  (${grant.effect})` : ""}`,
    `  bounds:   ${bounds}`,
    `  calls:    ${uses}`,
    grant.state === "active"
      ? `  expires:  in ${remaining}  (${new Date(grant.expires_at).toISOString()})`
      : `  expired:  ${new Date(grant.expires_at).toISOString()}`,
    `  made by:  ${grant.created_by}: ${grant.reason}`
  ];
}
