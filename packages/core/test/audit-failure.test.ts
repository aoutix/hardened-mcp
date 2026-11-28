import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { AuditLog, readAuditLog } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * "Every decision is recorded" was best effort: a failed append was printed
 * to stderr and the call went ahead. That is the right trade for a refusal --
 * a broken log must not become a way to switch enforcement off -- and the
 * wrong one for a call that is about to be *allowed*, which then reaches the
 * upstream with nothing written down. By default a permitted call now runs
 * only if the log can take its record.
 */
let dir: string;
let store: ApprovalStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-auditfail-"));
  store = new ApprovalStore(join(dir, "approvals.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function run(auditPath: string, audit: Record<string, unknown> = {}) {
  const policy = parsePolicy({
    version: 1,
    rules: [
      { id: "reads", match: "get_x", effect: "read", decision: "allow" },
      { id: "never", match: "delete_x", effect: "destructive", decision: "deny" }
    ],
    approvals: { store_path: join(dir, "approvals.sqlite") },
    audit: { path: auditPath, ...audit }
  });
  const log = new AuditLog({ config: policy.audit, component: "c", actor: "agent" });
  const attempt = async (tool: string) => {
    let ran = false;
    const outcome = await enforceCall(
      { policy, audit: log, approvals: new ApprovalBroker({ config: policy.approvals, store: store.scoped(componentScope("c")) }) },
      {
        tool,
        effect: tool === "get_x" ? "read" : "destructive",
        args: {},
        run: async () => {
          ran = true;
          return { result: "ok" };
        }
      }
    );
    return { ran, outcome };
  };
  return { attempt, policy };
}

describe("a permitted call when the audit log cannot be written", () => {
  it("does not run by default, and says why", async () => {
    const unwritable = join(dir, "audit-is-a-directory.jsonl");
    mkdirSync(unwritable);
    const { attempt, policy } = await run(unwritable);
    expect(policy.audit.on_failure).toBe("refuse");

    const { ran, outcome } = await attempt("get_x");
    expect(ran).toBe(false);
    expect(outcome.kind).toBe("refused");
    expect(outcome.kind === "refused" && outcome.message).toMatch(/audit log/);
    expect(outcome.kind === "refused" && outcome.message).toMatch(/audit\.on_failure/);
  });

  it("runs when policy says to carry on without a record", async () => {
    const unwritable = join(dir, "audit-is-a-directory.jsonl");
    mkdirSync(unwritable);
    const { attempt } = await run(unwritable, { on_failure: "continue" });
    expect((await attempt("get_x")).ran).toBe(true);
  });

  it("runs, unrecorded, when auditing is switched off altogether", async () => {
    const unwritable = join(dir, "audit-is-a-directory.jsonl");
    mkdirSync(unwritable);
    const { attempt } = await run(unwritable, { enabled: false });
    expect((await attempt("get_x")).ran).toBe(true);
  });
});

describe("a refusal when the audit log cannot be written", () => {
  it("is still a refusal: a broken log does not switch enforcement off", async () => {
    const unwritable = join(dir, "audit-is-a-directory.jsonl");
    mkdirSync(unwritable);
    const { attempt } = await run(unwritable);
    const { ran, outcome } = await attempt("delete_x");
    expect(ran).toBe(false);
    expect(outcome.kind === "refused" && outcome.message).toMatch(/Refused by policy \(never\)/);
  });
});

describe("a healthy audit log", () => {
  it("is unaffected: the call runs and is recorded once", async () => {
    const path = join(dir, "audit.jsonl");
    const { attempt } = await run(path);
    expect((await attempt("get_x")).ran).toBe(true);
    expect(readAuditLog(path)).toHaveLength(1);
  });
});
