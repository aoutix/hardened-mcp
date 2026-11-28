import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { AuditLog, readAuditLog } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/*
 * A tool that answers with `isError: true` failed, even though nothing threw.
 * Brave's "the provided API key is invalid" was recorded as completed, so the
 * console said nothing needed a look while every search failed.
 */
describe("a call whose tool reports an error", () => {
  let dir: string;
  let store: ApprovalStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-toolerr-"));
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = async (result: unknown) => {
    const policy = parsePolicy({
      version: 1,
      enforcement: "enforce",
      defaults: { mode: "read-only" },
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    });
    const audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
    const approvals = new ApprovalBroker({ config: policy.approvals, store: store.scoped(componentScope("gateway:test")) });
    const out = await enforceCall(
      { policy, audit, approvals, actor: "agent", session: "s" },
      { tool: "brave__search", effect: "read", args: { q: "x" }, run: async () => ({ result }) }
    );
    return { out, rows: readAuditLog(join(dir, "audit.jsonl")) };
  };

  it("is recorded as an error, with what the tool said", async () => {
    const { out, rows } = await run({ isError: true, content: [{ type: "text", text: "Brave API error: 422 The provided API key is invalid." }] });
    expect(out.kind).toBe("ok"); // the AI still gets the tool's own answer
    const last = rows.at(-1)!;
    expect(last.outcome).toBe("error");
    expect(last.error).toContain("API key is invalid");
  });

  it("is still recorded as completed when it did not fail", async () => {
    const { rows } = await run({ content: [{ type: "text", text: "results" }] });
    expect(rows.at(-1)!.outcome).toBe("completed");
  });
});
