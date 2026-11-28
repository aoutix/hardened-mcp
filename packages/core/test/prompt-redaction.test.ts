import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * `audit.redact` names arguments whose values must stay out of the record.
 * The stored approval row honoured it. The prompt sent to the client for an
 * elicited approval did not: it used the built-in list only, so a value the
 * operator had asked to keep out of every record was sent to the MCP host in
 * full.
 */
describe("the approval prompt shown through elicitation", () => {
  let dir: string;
  let store: ApprovalStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-prompt-"));
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a policy-redacted argument out of the prompt, as it does out of the row", async () => {
    let prompt = "";
    const broker = new ApprovalBroker({
      config: parsePolicy({ version: 1, approvals: { mode: "elicit" } }).approvals,
      store: store.scoped(componentScope("gateway:test")),
      redactKeys: ["memo"],
      elicit: async (request) => {
        prompt = request.message;
        return { action: "cancel" };
      }
    });
    await broker.request({
      tool: "notify",
      effect: "write",
      args: { memo: "patient 4411 result: positive", to: "ward-3" },
      reason: "writes need approval",
      actor: "agent",
      session: "s"
    });

    expect(prompt).toContain("ward-3");
    expect(prompt).not.toContain("patient 4411");
    expect(prompt).toContain("[redacted:key]");
  });
});
