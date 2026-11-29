import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProtection } from "../src/model/protection.js";
import { closeStores, loadServer, scopedFor } from "../src/model/server.js";
import { publishSurface, tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/*
 * "Can never run" for a tool that asks while approvals are switched off.
 *
 * Core checks a standing grant before it checks whether approvals are off
 * (approvals.ts: the grant is consumed first, then `mode === "deny"` refuses),
 * so a tool a pre-approval covers does run its covered calls. Calling it
 * unreachable told the reader a working pre-approval did nothing.
 */

let dir: string;
let fixture: GatewayFixture;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-unreachable-"));
  fixture = writeGatewayFixture(join(dir, "gw"), {
    id: "srv",
    approvalsMode: "deny",
    rules: [
      "- id: invoices-ask",
      '  match: "*_invoice"',
      "  effect: write",
      "  decision: approve"
    ]
  });
  publishSurface(fixture, [tool("create_invoice", { effect: "write" }), tool("void_invoice", { effect: "write" })]);
});

afterEach(() => {
  closeStores();
  rmSync(dir, { recursive: true, force: true });
});

describe("unreachable, with approvals switched off", () => {
  it("is true for a tool that asks and nothing pre-approves", () => {
    const p = buildProtection(loadServer(fixture.entry), "");
    const t = p.tools.find((x) => x.name === "create_invoice")!;
    expect(t.verdict.kind).toBe("approve");
    expect(t.unreachable).toBe(true);
  });

  it("is false once an active pre-approval covers the tool, and stays true for the others", () => {
    scopedFor(loadServer(fixture.entry), "").createGrant({
      tool_match: "create_invoice",
      effect: "write",
      expires_at: Date.now() + 3_600_000,
      reason: "month-end invoices",
      created_by: "test"
    });
    const p = buildProtection(loadServer(fixture.entry), "");
    const covered = p.tools.find((x) => x.name === "create_invoice")!;
    expect(covered.standingGrants.some((g) => g.covers)).toBe(true);
    expect(covered.unreachable).toBe(false);
    expect(p.tools.find((x) => x.name === "void_invoice")!.unreachable).toBe(true);
  });

  it("judges a pre-approval by the effect a rule gave the tool, as core does", () => {
    // Core matches a grant on the decision's effect (after any relabelling
    // rule), so a write-only pre-approval does not release a tool a rule calls
    // destructive. Reading the effect it arrived with said it did.
    const relabelled = writeGatewayFixture(join(dir, "gw-relabel"), {
      id: "srv2",
      approvalsMode: "deny",
      rules: ["- id: void-is-destructive", "  match: void_invoice", "  effect: destructive", "  decision: approve"]
    });
    publishSurface(relabelled, [tool("void_invoice", { effect: "write" })]);
    scopedFor(loadServer(relabelled.entry), "").createGrant({
      tool_match: "void_invoice",
      effect: "write",
      expires_at: Date.now() + 3_600_000,
      reason: "writes only",
      created_by: "test"
    });
    const t = buildProtection(loadServer(relabelled.entry), "").tools.find((x) => x.name === "void_invoice")!;
    expect(t.reclassifiedTo).toBe("destructive");
    expect(t.standingGrants.some((g) => g.covers)).toBe(false);
    expect(t.unreachable).toBe(true);
  });
});
