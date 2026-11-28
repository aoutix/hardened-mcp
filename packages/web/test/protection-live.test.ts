import { describe, expect, it } from "vitest";
import { LIVE_POLICY_FIELDS } from "hmcp-core";

/**
 * UT5: the Protection page said "Applies after a restart" on every network
 * limit, while the running toolbox applied them within a second.
 */
describe("which protection settings apply without a restart", () => {
  it("network limits do, as core re-reads them", async () => {
    const { appliesLive } = await import("../ui/src/pages/protection/writer");
    expect(LIVE_POLICY_FIELDS).toContain("egress");
    for (const path of ["egress.allow", "egress.methods", "egress.block_private_ips", "egress.max_response_bytes"]) expect(appliesLive(path), path).toBe(true);
    expect(appliesLive("enforcement")).toBe(true);
    expect(appliesLive("audit.path")).toBe(false);
  });
});
