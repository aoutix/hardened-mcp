import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { AuditLog, readAuditLog } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * Arguments are redacted before they reach the audit log. The *error* a
 * failed call produced was not, and it is written by the upstream: a
 * validation message that quotes the value it rejected put that value in the
 * log in clear, one field over from where it had just been redacted.
 */
describe("the error text recorded for a failed call", () => {
  let dir: string;
  let store: ApprovalStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-err-"));
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function failWith(message: string, args: Record<string, unknown>) {
    const policy = parsePolicy({
      version: 1,
      rules: [{ id: "r", match: "get_x", effect: "read", decision: "allow" }],
      approvals: { store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl"), redact: ["memo"] }
    });
    const audit = new AuditLog({ config: policy.audit, component: "c", actor: "agent" });
    const outcome = await enforceCall(
      { policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: store.scoped(componentScope("c")) }) },
      {
        tool: "get_x",
        effect: "read",
        args,
        run: async () => {
          throw new Error(message);
        }
      }
    );
    const record = readAuditLog(join(dir, "audit.jsonl")).at(-1)!;
    return { outcome, record };
  }

  it("does not contain the value of an argument the record redacts", async () => {
    const { record } = await failWith(
      'Invalid arguments for tool get_x: password "correct-horse-battery" is too short; memo "patient 4411" rejected',
      { password: "correct-horse-battery", memo: "patient 4411", id: "n1" }
    );
    expect(record.outcome).toBe("error");
    expect(record.error).not.toContain("correct-horse-battery");
    expect(record.error).not.toContain("patient 4411");
    // The rest of the message is what makes the record useful, and is kept.
    expect(record.error).toContain("Invalid arguments for tool get_x");
    expect(record.error).toContain("is too short");
  });

  it("does not contain a secret-shaped value wherever it came from", async () => {
    const { record } = await failWith(
      "upstream said: unauthorized for key sk_live_abcdefghijklmnop1234 at https://user:hunter2@db.internal/x",
      { id: "n1" }
    );
    expect(record.error).not.toContain("sk_live_abcdefghijklmnop1234");
    expect(record.error).not.toContain("hunter2");
    expect(record.error).toContain("upstream said: unauthorized");
  });

  it("is capped, so an upstream cannot write a megabyte into every record", async () => {
    const { record } = await failWith("x".repeat(50_000), { id: "n1" });
    expect(record.error!.length).toBeLessThan(2_500);
  });

  it("leaves an ordinary message exactly as it was", async () => {
    const { record, outcome } = await failWith("note n1 not found", { id: "n1" });
    expect(record.error).toBe("note n1 not found");
    expect(outcome.kind).toBe("refused");
  });
});
