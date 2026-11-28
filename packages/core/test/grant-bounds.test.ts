import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore, type ScopedApprovals } from "../src/approvals.js";
import { AuditLog } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parseGrantDraft } from "../src/grants.js";
import { parsePolicy, type Policy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * A rule can say "this runs inside these bounds, and outside them a human
 * decides". A standing grant exists to spare a human from being asked the
 * same question twice -- and it was consulted for every held call alike, so a
 * grant somebody made to stop being asked about ordinary transfers also
 * released the one transfer the bound existed to put in front of a person.
 *
 * A grant now releases a call held by a bound only when the grant itself
 * bounds the argument that broke it: the person who wrote the grant has then
 * said, in the grant, how far past the rule they meant to go.
 */
let dir: string;
let store: ApprovalStore;
let scoped: ScopedApprovals;
let policy: Policy;
let audit: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-grantbounds-"));
  store = new ApprovalStore(join(dir, "approvals.sqlite"));
  scoped = store.scoped(componentScope("gateway:test"));
  policy = parsePolicy({
    version: 1,
    defaults: { mode: "approve-writes" },
    rules: [
      {
        id: "transfers",
        match: "transfer",
        effect: "write",
        decision: "allow",
        on_violation: "approve",
        args: { amount: { max: 500 }, to: { optional: true }, "items[].qty": { max: 10, optional: true } }
      }
    ],
    approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
    audit: { path: join(dir, "audit.jsonl") }
  });
  audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: string, args: Record<string, unknown>) {
  const sent: unknown[] = [];
  const outcome = await enforceCall(
    { policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: scoped }), actor: "agent", session: "s" },
    {
      tool,
      effect: "write",
      args,
      run: async () => {
        sent.push(args);
        return { result: "sent" };
      }
    }
  );
  return { ran: sent.length === 1, kind: outcome.kind };
}

const grant = (draft: Record<string, unknown>) =>
  scoped.createGrant(
    parseGrantDraft({ expires_at: Date.now() + 3_600_000, reason: "test", created_by: "reviewer", ...draft })
  );

describe("a standing grant and a call held because it broke a rule's bound", () => {
  it("does not release it when the grant says nothing about that argument", async () => {
    grant({ tool_match: "transfer", max_uses: 5 });
    expect((await call("transfer", { amount: 1_000_000, to: "mallory" })).ran).toBe(false);
  });

  it("does not release it when the grant bounds a different argument", async () => {
    grant({ tool_match: "transfer", constraints: { to: { enum: ["alice"] } } });
    expect((await call("transfer", { amount: 1_000_000, to: "alice" })).ran).toBe(false);
  });

  it("releases it when the grant bounds the argument that broke the rule, and the call is inside that", async () => {
    grant({ tool_match: "transfer", constraints: { amount: { max: 5000 } } });
    expect((await call("transfer", { amount: 3000 })).ran).toBe(true);
    // Past the grant's own bound it is no longer covered, and goes to a human.
    expect((await call("transfer", { amount: 1_000_000 })).ran).toBe(false);
  });

  it("follows a path into a list, and names the element that broke the bound", async () => {
    grant({ tool_match: "transfer", constraints: { amount: { max: 500 }, "items[].qty": { max: 100 } } });
    expect((await call("transfer", { amount: 10, items: [{ qty: 1 }, { qty: 50 }] })).ran).toBe(true);
    expect((await call("transfer", { amount: 10, items: [{ qty: 1 }, { qty: 500 }] })).ran).toBe(false);
  });

  /*
   * `required: true` says the argument must be sent. It says nothing about
   * what it may be, so it is not the grant's author saying how far past the
   * rule they meant to go -- which is the whole basis on which a grant is
   * allowed to release a held call. A grant bounding `amount` only by its
   * presence must leave a transfer of a million in front of a person.
   */
  it("does not release it when the grant only requires that argument to be present", async () => {
    grant({ tool_match: "transfer", constraints: { amount: { required: true } } });
    expect((await call("transfer", { amount: 1_000_000 })).ran).toBe(false);
  });

  it("does not release it when presence is all the grant says about a list's elements", async () => {
    grant({ tool_match: "transfer", constraints: { "items[].qty": { required: true } } });
    expect((await call("transfer", { amount: 10, items: [{ qty: 5000 }] })).ran).toBe(false);
  });

  it("is not charged a use for a call it did not release", async () => {
    const row = grant({ tool_match: "transfer", max_uses: 5 });
    await call("transfer", { amount: 1_000_000 });
    expect(scoped.getGrant(row.id)!.uses).toBe(0);
  });
});

describe("a standing grant and a call held only by the posture", () => {
  it("still releases it, which is what a grant is for", async () => {
    grant({ tool_match: "create_note", max_uses: 5 });
    expect((await call("create_note", { body: "hello" })).ran).toBe(true);
  });
});

describe("a grant over a set of tools written with braces", () => {
  it("is a family of tools, and needs a second bound like any other wildcard", () => {
    const draft = { expires_at: Date.now() + 3_600_000, reason: "x", created_by: "reviewer" };
    expect(() => parseGrantDraft({ ...draft, tool_match: "{delete_all,drop_db,wipe}" })).toThrow(/family of tools/);
    expect(() => parseGrantDraft({ ...draft, tool_match: "{delete_all,drop_db}", max_uses: 2 })).not.toThrow();
    expect(() => parseGrantDraft({ ...draft, tool_match: "delete_all" })).not.toThrow();
  });
});
