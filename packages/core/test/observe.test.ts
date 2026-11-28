import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore, type ScopedApprovals } from "../src/approvals.js";
import { AuditLog, readAuditLog, verifyAuditLog } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { exposureDeniedReason } from "../src/exposure.js";
import { parsePolicy, type Policy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * Observe mode: every call runs, and the record of it says what policy would
 * have decided had it been enforcing.
 *
 * It exists so that someone can put the gateway in front of their servers
 * without anything breaking, and find out what their agent actually does
 * before deciding what to allow. It is not protection, and three things keep
 * it from being mistaken for protection: it is off unless asked for, every
 * record it writes is marked, and the one control an operator reaches for in
 * an emergency -- switching a tool off -- still works.
 */
let dir: string;
let store: ApprovalStore;
let scoped: ScopedApprovals;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-observe-"));
  store = new ApprovalStore(join(dir, "approvals.sqlite"));
  scoped = store.scoped(componentScope("gateway:test"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function policyWith(overrides: Record<string, unknown> = {}): Policy {
  return parsePolicy({
    version: 1,
    enforcement: "observe",
    defaults: { mode: "approve-writes" },
    rules: [
      { id: "reads", match: "get_*", effect: "read", decision: "allow" },
      { id: "never", match: "delete_*", effect: "destructive", decision: "deny", reason: "no deletes here" },
      {
        id: "small",
        match: "transfer",
        effect: "write",
        decision: "allow",
        on_violation: "approve",
        args: { amount: { max: 500 } }
      }
    ],
    approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
    audit: { path: join(dir, "audit.jsonl") },
    ...overrides
  });
}

async function call(
  policy: Policy,
  tool: string,
  args: Record<string, unknown> = {},
  extra: { effect?: "read" | "write" | "destructive"; disabled?: { reason: string } } = {}
) {
  const audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
  let ran = false;
  const outcome = await enforceCall(
    { policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: scoped }), actor: "agent", session: "s" },
    {
      tool,
      effect: extra.effect,
      args,
      ...(extra.disabled ? { disabled: extra.disabled } : {}),
      run: async () => {
        ran = true;
        return { result: "ran" };
      }
    }
  );
  const record = readAuditLog(join(dir, "audit.jsonl")).at(-1)!;
  return { ran, outcome, record };
}

describe("the default", () => {
  it("is to enforce: a policy that does not ask for observe mode does not get it", async () => {
    const policy = policyWith({ enforcement: undefined });
    expect(policy.enforcement).toBe("enforce");
    const { ran, record } = await call(policy, "delete_note");
    expect(ran).toBe(false);
    expect(record.observe).toBeUndefined();
  });
});

describe("observe mode", () => {
  it("runs a call policy would have refused, and records that it would have", async () => {
    const { ran, outcome, record } = await call(policyWith(), "delete_note", { id: "n1" });
    expect(ran).toBe(true);
    expect(outcome.kind).toBe("ok");
    expect(record).toMatchObject({
      observe: true,
      decision: "deny",
      rule_id: "never",
      outcome: "completed",
      tool: "delete_note"
    });
    expect(record.reason).toMatch(/no deletes here/);
  });

  it("runs a call policy would have held, without asking anyone or parking anything", async () => {
    const { ran, record } = await call(policyWith(), "create_note", { body: "x" }, { effect: "write" });
    expect(ran).toBe(true);
    expect(record).toMatchObject({ observe: true, decision: "approve", outcome: "completed", approval_id: null });
    expect(scoped.listPending()).toHaveLength(0);
  });

  it("records which bound a call broke, so a suggestion can be made from it", async () => {
    const { ran, record } = await call(policyWith(), "transfer", { amount: 9000 });
    expect(ran).toBe(true);
    expect(record).toMatchObject({ observe: true, decision: "approve", rule_id: "small" });
    expect(record.reason).toMatch(/9000 exceeds the policy maximum of 500/);
  });

  it("runs an unclassified tool and says nothing classified it", async () => {
    const { ran, record } = await call(policyWith(), "frobnicate");
    expect(ran).toBe(true);
    expect(record).toMatchObject({ observe: true, decision: "deny", rule_id: "defaults.on_unclassified" });
  });

  it("marks a call policy allows as well, so the whole record is unambiguous", async () => {
    const { ran, record } = await call(policyWith(), "get_note", { id: "n1" });
    expect(ran).toBe(true);
    expect(record).toMatchObject({ observe: true, decision: "allow", rule_id: "reads" });
  });

  it("does not spend a standing grant or an approval on a call it was going to run anyway", async () => {
    const grant = scoped.createGrant({
      tool_match: "create_note",
      expires_at: Date.now() + 60_000,
      max_uses: 3,
      reason: "r",
      created_by: "reviewer"
    });
    await call(policyWith(), "create_note", { body: "x" }, { effect: "write" });
    expect(scoped.getGrant(grant.id)!.uses).toBe(0);
  });

  it("still refuses a tool an operator has switched off", async () => {
    const row = scoped.disableTool("get_note", "operator", "incident 42");
    const { ran, outcome, record } = await call(
      policyWith(),
      "get_note",
      { id: "n1" },
      { disabled: { reason: exposureDeniedReason(row) } }
    );
    expect(ran).toBe(false);
    expect(outcome.kind).toBe("refused");
    expect(record).toMatchObject({ decision: "deny", rule_id: "exposure.disabled", outcome: "denied" });
    // A refusal that really happened is not an observation.
    expect(record.observe).toBeUndefined();
  });

  it("still will not run a call it cannot record, since recording is all it does", async () => {
    const unwritable = join(dir, "is-a-directory.jsonl");
    mkdirSync(unwritable);
    const policy = policyWith({ audit: { path: unwritable } });
    const audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
    let ran = false;
    const outcome = await enforceCall(
      { policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: scoped }) },
      { tool: "get_note", effect: "read", args: {}, run: async () => ((ran = true), { result: "x" }) }
    );
    expect(ran).toBe(false);
    expect(outcome.kind).toBe("refused");
  });

  it("writes records the hash chain still verifies", async () => {
    await call(policyWith(), "get_note");
    await call(policyWith(), "delete_note");
    await call(policyWith({ enforcement: "enforce" }), "get_note");
    expect(verifyAuditLog(join(dir, "audit.jsonl"))).toMatchObject({ ok: true, count: 3 });
    const records = readAuditLog(join(dir, "audit.jsonl"));
    expect(records.map((r) => r.observe)).toEqual([true, true, undefined]);
  });
});
