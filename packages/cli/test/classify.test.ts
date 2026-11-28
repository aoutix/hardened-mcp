import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { ApprovalStore, UNCLASSIFIED_RULE, loadPolicy, newApprovalId, readAuditLog, type ApprovalRow } from "hmcp-core";
import { classifyOnApprove } from "../src/classify.js";

/**
 * `hmcp approve <id> --classify <effect>`: release the call that is waiting
 * and say what the tool does, in one command.
 *
 * `hmcp` is pointed at an approvals database, not at a gateway, so it has to
 * find the policy file itself. The gateway that held the call recorded which
 * config it was started from; that is followed to the policy beside it.
 */
let dir: string;
let store: ApprovalStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-cli-classify-"));
  store = new ApprovalStore(join(dir, "approvals.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function gateway(options: { inline?: boolean; policyWrites?: boolean; posture?: string } = {}): void {
  const policy = {
    version: 1,
    defaults: { mode: options.posture ?? "approve-writes", on_unclassified: "approve" },
    rules: [],
    approvals: { mode: "cli", store_path: "./approvals.sqlite" },
    audit: { path: "./audit.jsonl" }
  };
  if (!options.inline) writeFileSync(join(dir, "policy.yaml"), stringifyYaml(policy));
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "demo",
      policy: options.inline ? policy : "./policy.yaml",
      ...(options.policyWrites === false ? { policy_writes: false } : {}),
      upstreams: [{ name: "notes", transport: "stdio", command: "node", args: ["x.mjs"] }]
    })
  );
  store.recordRuntimeState({
    component: "gateway:demo",
    pid: 4242,
    started_at: Date.now(),
    policy_digest: "d",
    policy_path: join(dir, "gateway.yaml")
  });
}

function held(ruleId = UNCLASSIFIED_RULE): ApprovalRow {
  return store.scoped({ component: "gateway:demo", tenant: "" }).insertPending({
    id: newApprovalId(),
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
    tool: "notes__frobnicate",
    effect: null,
    binding_hash: "f".repeat(64),
    args_redacted: "{}",
    reason: "nothing classifies it",
    actor: "agent",
    session: "s",
    rule_id: ruleId
  });
}

describe("hmcp approve --classify", () => {
  it("lets a tool classified as a read run from then on", () => {
    gateway();
    const result = classifyOnApprove({ store, row: held(), effect: "read", actor: "ada" });
    const rule = loadPolicy(join(dir, "policy.yaml")).rules[0]!;
    expect(rule).toMatchObject({ match: "notes__frobnicate", effect: "read", decision: "allow" });
    expect(result.decision).toBe("allow");
    expect(result.policyPath).toBe(join(dir, "policy.yaml"));
  });

  it("keeps a tool classified as a write or a delete in front of a person", () => {
    gateway();
    expect(classifyOnApprove({ store, row: held(), effect: "write", actor: "ada" }).decision).toBe("approve");
    expect(loadPolicy(join(dir, "policy.yaml")).rules[0]).toMatchObject({ effect: "write", decision: "approve" });
  });

  it("keeps even a read in front of a person under a locked posture", () => {
    gateway({ posture: "locked" });
    expect(classifyOnApprove({ store, row: held(), effect: "read", actor: "ada" }).decision).toBe("approve");
  });

  it("records the change in that gateway's audit log, under the operator's name", () => {
    gateway();
    classifyOnApprove({ store, row: held(), effect: "write", actor: "ada" });
    const record = readAuditLog(join(dir, "audit.jsonl")).at(-1)!;
    expect(record).toMatchObject({ actor: "ada", component: "gateway:demo", rule_id: "policy.tool-rule.set" });
    expect(record.reason).toMatch(/hmcp approve/);
  });

  it("says what to do instead when the policy is inline in the gateway's config", () => {
    gateway({ inline: true });
    expect(() => classifyOnApprove({ store, row: held(), effect: "read", actor: "ada" })).toThrow(/inline/);
  });

  it("refuses where the gateway's config forbids writing policy", () => {
    gateway({ policyWrites: false });
    expect(() => classifyOnApprove({ store, row: held(), effect: "read", actor: "ada" })).toThrow(/policy_writes/);
  });

  it("refuses for a call that was held for another reason", () => {
    gateway();
    expect(() => classifyOnApprove({ store, row: held("defaults.mode"), effect: "read", actor: "ada" })).toThrow(
      /not for want of a classification/
    );
  });

  it("says so when no gateway has recorded where its config is", () => {
    const row = held();
    expect(() => classifyOnApprove({ store, row, effect: "read", actor: "ada" })).toThrow(/hmcp-gateway rule/);
  });
});
