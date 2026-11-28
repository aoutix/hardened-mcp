import { describe, expect, it } from "vitest";
import type { ApprovalRow } from "hmcp-core";
import { describePending, scopeLabel } from "../src/render.js";

/**
 * What a reviewer is shown before they release a call.
 *
 * Worth testing directly rather than through the command, because the failure
 * mode is not an error: it is a human approving a destructive call having been
 * shown less than they needed to decide.
 */

function row(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: "apr_a1b2c3d4",
    component: "gateway:billing",
    tenant: "org_acme",
    created_at: 1_700_000_000_000,
    expires_at: 1_700_000_300_000,
    tool: "transfer_funds",
    effect: "write",
    binding_hash: "f".repeat(64),
    args_redacted: JSON.stringify({ transfer: { amount: 5000 } }),
    reason: 'argument constraints from rule "transfers" not satisfied',
    actor: "agent",
    session: "sess-0123456789abcdef",
    state: "pending",
    decided_at: null,
    decided_by: null,
    decision_note: null,
    violations: null,
    rule_id: null,
    policy_digest: null,
    binding_version: 2,
    ...overrides
  };
}

describe("a parked approval", () => {
  it("names the bound it exceeded and by how much", () => {
    /*
     * The arguments printed below it are redacted, truncated past 100 array
     * elements and collapsed past depth 12, so for a call held by an argument
     * bound this can be the only place the value being decided on appears.
     */
    const text = describePending(
      row({ violations: JSON.stringify(["transfer.amount=5000 exceeds the policy maximum of 500"]) })
    );
    expect(text).toContain("outside:  transfer.amount=5000 exceeds the policy maximum of 500");
  });

  it("lists every bound that failed, one per line", () => {
    const text = describePending(
      row({ violations: JSON.stringify(["a exceeds 1", "b is below 2"]) })
    );
    const lines = text.split("\n").map((l) => l.trim());
    expect(lines).toContain("outside:  a exceeds 1");
    expect(lines).toContain("b is below 2");
  });

  it("says nothing about bounds for a call held by a posture instead", () => {
    expect(describePending(row())).not.toContain("outside:");
  });

  it("still renders when the recorded violations are unreadable", () => {
    // Free text written by another build must not take a reviewer's queue down.
    const text = describePending(row({ violations: "not json" }));
    expect(text).toContain("transfer_funds");
    expect(text).not.toContain("outside:");
  });

  it("carries the fields a reviewer decides on", () => {
    const text = describePending(row());
    expect(text).toContain("id:       apr_a1b2c3d4");
    expect(text).toContain("tool:     transfer_funds  (write)");
    expect(text).toContain("because:  argument constraints");
    // Truncated: the whole session id is noise in a queue.
    expect(text).toContain("session sess-012");
    expect(text).toContain("expires:  2023-11-14T22:18:20.000Z");
  });

  it("pretty-prints the arguments, and leaves them alone when they will not parse", () => {
    expect(describePending(row())).toContain('"amount": 5000');
    expect(describePending(row({ args_redacted: "<unparseable>" }))).toContain("<unparseable>");
  });

  it("renders an unclassified tool as such rather than as a blank", () => {
    expect(describePending(row({ effect: null }))).toContain("(unclassified)");
  });
});

describe("which server and customer a row belongs to", () => {
  it("names both", () => {
    expect(scopeLabel({ component: "gateway:billing", tenant: "org_acme" })).toBe(
      "gateway:billing/org_acme"
    );
  });

  it("omits the tenant when there is none configured", () => {
    expect(scopeLabel({ component: "gateway:billing", tenant: "" })).toBe("gateway:billing");
  });

  it("says a pre-upgrade row is unscoped rather than attributing it to whoever is looking", () => {
    expect(scopeLabel({ component: "", tenant: "" })).toBe("(unscoped, pre-upgrade)");
  });
});

describe("an audit record in a listing", () => {
  const base = {
    ts: "2026-11-15T10:00:00.000Z",
    seq: 4,
    id: "x",
    actor: "agent",
    session: "s",
    component: "gateway:demo",
    tool: "notes__delete_note",
    effect: "destructive" as const,
    decision: "deny" as const,
    rule_id: "refuse-deletes",
    reason: "destructive operations are not available through this gateway",
    tenant: null,
    args_hash: "0".repeat(64),
    args_redacted: null,
    upstream: null,
    outcome: "completed" as const,
    error: null,
    duration_ms: 3,
    approval_id: null,
    grant_id: null,
    prev_hash: "0".repeat(64),
    hash: "1".repeat(64)
  };

  it("says an observed call ran, and what policy would have done with it", async () => {
    const { describeAuditRecord } = await import("../src/render.js");
    const text = describeAuditRecord({ ...base, observe: true }).join("\n");
    // "deny / completed" on its own reads as a contradiction. It is not one:
    // the call ran, and enforcement would have refused it.
    expect(text).toMatch(/observe/i);
    expect(text).toMatch(/would deny/);
    expect(text).toMatch(/ran/);
    expect(text).toContain("destructive operations are not available");
  });

  it("is unchanged for a record written under enforcement", async () => {
    const { describeAuditRecord } = await import("../src/render.js");
    const lines = describeAuditRecord({ ...base, outcome: "denied" });
    expect(lines[0]).toContain("deny    denied");
    expect(lines.join("\n")).not.toMatch(/observe/i);
  });
});

describe("pointing a command at a store that is not there", () => {
  it("says so, rather than reporting an empty one", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { storeAt } = await import("../src/store.js");

    const dir = mkdtempSync(join(tmpdir(), "hmcp-nostore-"));
    try {
      /*
       * A typo in --store used to create an empty database at the typo and
       * report "Nothing is waiting for approval", which reads as "all clear"
       * and means "I looked in the wrong place". The one place a reviewer
       * checks before deciding nothing needs their attention must not be
       * able to say that.
       */
      expect(() => storeAt(join(dir, "typo.sqlite"), true)).toThrow(/does not exist/);
      // Without the explicit flag, creating it is right: that is a gateway or
      // a CLI opening its own store for the first time.
      const created = storeAt(join(dir, "default.sqlite"), false);
      created.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
