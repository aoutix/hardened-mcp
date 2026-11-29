import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  ApprovalBroker,
  ApprovalStore,
  AuditLog,
  enforceCall,
  loadPolicy,
  readAuditLog,
  type ApprovalRow,
  type ScopedApprovals
} from "hmcp-core";
import { listGrants, parseDuration, rememberOnApprove, revokeGrant } from "../src/grants.js";

/**
 * `hmcp approve <id> --remember`, and the two commands that go with it.
 *
 * A grant made from a terminal has to be visible and reversible from a
 * terminal: until now a standing grant could only be seen or withdrawn in the
 * console.
 */
let dir: string;
let store: ApprovalStore;
let scoped: ScopedApprovals;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-cli-remember-"));
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules: [
        {
          id: "transfers",
          match: "pay__transfer",
          effect: "write",
          decision: "allow",
          on_violation: "approve",
          args: { amount: { max: 500 } }
        }
      ],
      approvals: { mode: "cli", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" }
    })
  );
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "demo",
      policy: "./policy.yaml",
      upstreams: [{ name: "pay", transport: "stdio", command: "node", args: ["x.mjs"] }]
    })
  );
  store = new ApprovalStore(join(dir, "approvals.sqlite"));
  scoped = store.scoped({ component: "gateway:demo", tenant: "" });
  store.recordRuntimeState({
    component: "gateway:demo",
    pid: 1,
    started_at: Date.now(),
    policy_digest: "d",
    policy_path: join(dir, "gateway.yaml")
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs a call through the real pipeline, as the gateway would. */
async function call(tool: string, effect: "write" | "destructive", args: Record<string, unknown>): Promise<boolean> {
  const policy = loadPolicy(join(dir, "policy.yaml"));
  const audit = new AuditLog({ config: policy.audit, component: "gateway:demo", actor: "agent", cwd: dir });
  let ran = false;
  await enforceCall(
    { policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: scoped }), actor: "agent", session: "s" },
    { tool, effect, args, run: async () => ((ran = true), { result: "ok" }) }
  );
  return ran;
}
const pending = (): ApprovalRow => scoped.listPending().at(-1)!;

describe("hmcp approve --remember for a Claude Code call", () => {
  it("is refused for a call the Claude Code guard held, in the console's words", () => {
    const guard = store.scoped({ component: "guard:claude-code", tenant: "" });
    const row = guard.insertPending({
      id: "apr_guard1",
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
      tool: "claude-code__Write",
      effect: "write",
      binding_hash: "x",
      args_redacted: JSON.stringify({ file_path: "/a", content: "b" }),
      reason: "r",
      actor: "claude-code",
      session: "s",
      rule_id: "defaults.mode",
      held_args: []
    });
    expect(() => rememberOnApprove({ store, row, ttlSeconds: 600, maxUses: 5, actor: "ada" })).toThrow(
      /"Approve and remember" is not offered for Claude Code's own tools/
    );
    expect(guard.listGrants()).toHaveLength(0);
  });
});

describe("hmcp approve --remember", () => {
  it("remembers a call held by the posture, for the time and the number of calls asked for", async () => {
    await call("notes__create_note", "write", { body: "hi" });
    const grant = rememberOnApprove({ store, row: pending(), ttlSeconds: 600, maxUses: 5, actor: "ada" });
    expect(grant).toMatchObject({ tool_match: "notes__create_note", effect: "write", max_uses: 5, created_by: "ada" });
    expect(grant.expires_at - Date.now()).toBeGreaterThan(590_000);
    expect(grant.expires_at - Date.now()).toBeLessThanOrEqual(600_000);
    expect(await call("notes__create_note", "write", { body: "hi" })).toBe(true);
    // The grant covers what was approved, not any inputs: a different note asks again.
    expect(await call("notes__create_note", "write", { body: "something else" })).toBe(false);
  });

  it("reads the rule's bounds from the gateway's policy, and stretches the broken one only to this call", async () => {
    await call("pay__transfer", "write", { amount: 3000 });
    const grant = rememberOnApprove({ store, row: pending(), ttlSeconds: 3600, maxUses: 20, actor: "ada" });
    expect(JSON.parse(grant.constraints)).toEqual({ amount: { max: 3000 } });
    expect(await call("pay__transfer", "write", { amount: 2000 })).toBe(true);
    expect(await call("pay__transfer", "write", { amount: 3001 })).toBe(false);
  });

  it("records it in that gateway's audit log, under the operator's name", async () => {
    await call("notes__create_note", "write", { body: "hi" });
    const row = pending();
    const grant = rememberOnApprove({ store, row, ttlSeconds: 600, maxUses: 5, actor: "ada" });
    const record = readAuditLog(join(dir, "audit.jsonl")).at(-1)!;
    expect(record).toMatchObject({ actor: "ada", rule_id: "standing_grant.create", grant_id: grant.id });
    expect(record.reason).toContain(row.id);
    expect(record.reason).toMatch(/hmcp approve/);
  });

  it("refuses a destructive call, and creates nothing", async () => {
    await call("notes__delete_note", "destructive", { id: "n1" });
    expect(() => rememberOnApprove({ store, row: pending(), ttlSeconds: 600, maxUses: 5, actor: "ada" })).toThrow(
      /destructive/
    );
    expect(scoped.listGrants()).toHaveLength(0);
  });
});

describe("a duration on the command line", () => {
  it.each([
    ["10m", 600],
    ["1h", 3600],
    ["8h", 28800],
    ["2d", 172800],
    ["90s", 90],
    ["900", 900]
  ])("reads %s as %d seconds", (text, seconds) => {
    expect(parseDuration(text)).toBe(seconds);
  });

  it.each(["", "soon", "-5m", "1.5h", "0", "10 minutes"])("refuses %j", (text) => {
    expect(() => parseDuration(text)).toThrow(/10m|1h/);
  });
});

describe("hmcp grant list and hmcp grant revoke", () => {
  it("lists what is live, in every scope the database holds, with what bounds it", async () => {
    await call("notes__create_note", "write", { body: "hi" });
    const grant = rememberOnApprove({ store, row: pending(), ttlSeconds: 600, maxUses: 5, actor: "ada" });
    store.scoped({ component: "gateway:other", tenant: "acme" }).createGrant({
      tool_match: "x__y",
      expires_at: Date.now() + 60_000,
      reason: "r",
      created_by: "bob"
    });

    const rows = listGrants(store);
    expect(rows.map((g) => g.tool_match).sort()).toEqual(["notes__create_note", "x__y"]);
    const mine = rows.find((g) => g.id === grant.id)!;
    expect(mine).toMatchObject({ component: "gateway:demo", uses: 0, max_uses: 5, state: "active" });
  });

  it("leaves out what has been used up or revoked unless asked for all of it", async () => {
    await call("notes__create_note", "write", { body: "hi" });
    const grant = rememberOnApprove({ store, row: pending(), ttlSeconds: 600, maxUses: 5, actor: "ada" });
    revokeGrant({ store, id: grant.id, actor: "ada" });
    expect(listGrants(store)).toHaveLength(0);
    expect(listGrants(store, { all: true }).map((g) => g.state)).toEqual(["revoked"]);
  });

  it("revokes by id, so the next call asks again, and records who did it", async () => {
    await call("notes__create_note", "write", { body: "hi" });
    const grant = rememberOnApprove({ store, row: pending(), ttlSeconds: 600, maxUses: 5, actor: "ada" });
    expect(await call("notes__create_note", "write", { body: "hi" })).toBe(true);

    const revoked = revokeGrant({ store, id: grant.id, actor: "bob" });
    expect(revoked).toMatchObject({ state: "revoked", revoked_by: "bob" });
    expect(await call("notes__create_note", "write", { body: "two" })).toBe(false);

    const record = readAuditLog(join(dir, "audit.jsonl")).find((r) => r.rule_id === "standing_grant.revoke")!;
    expect(record).toMatchObject({ actor: "bob", grant_id: grant.id });
  });

  it("says so when there is no such grant, or it is no longer live", async () => {
    expect(() => revokeGrant({ store, id: "sg_nope", actor: "ada" })).toThrow(/no standing grant/);
    await call("notes__create_note", "write", { body: "hi" });
    const grant = rememberOnApprove({ store, row: pending(), ttlSeconds: 600, maxUses: 5, actor: "ada" });
    revokeGrant({ store, id: grant.id, actor: "ada" });
    expect(() => revokeGrant({ store, id: grant.id, actor: "ada" })).toThrow(/already revoked/);
  });
});
