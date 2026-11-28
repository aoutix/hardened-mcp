import { describe, expect, it } from "vitest";
import { describeGrant } from "../src/grants.js";

/*
 * R3 round 3: a grant "don't ask again" made in an older build was listed as
 * "active ... bounds: none: any arguments", though it now releases only a call
 * with no arguments. It says so instead.
 */
describe("hmcp grant list", () => {
  const row = {
    id: "sg_old", component: "", tenant: "", created_at: 0, expires_at: Date.now() + 3_600_000,
    tool_match: "notes__add", effect: "write", constraints: "{}", max_uses: null, uses: 0,
    reason: "remembered while approving apr_1", created_by: "ada", state: "active" as const,
    revoked_at: null, revoked_by: null, closed: 0
  };

  it("shows an older remembered grant as needing approval again, not as any arguments", () => {
    const text = describeGrant(row).join("\n");
    expect(text).not.toMatch(/any arguments/);
    expect(text).toMatch(/needs approving again/);
    expect(text).toMatch(/only a call with no arguments/);
  });

  it("leaves a grant written by hand as it was", () => {
    const text = describeGrant({ ...row, reason: "deploy window" }).join("\n");
    expect(text).toMatch(/none: any arguments/);
    expect(text).toMatch(/\(active\)/);
  });
});
