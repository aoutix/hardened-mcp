import { describe, expect, it } from "vitest";
import type { LiveConfigStateRow } from "hmcp-core";
import { applyStateFor, plainRefusal } from "../src/model/gateway-config.js";

/**
 * R3: after one change that needs a restart, every later "Save and turn on"
 * answered "pending" while the running gateway refused the whole file, so the
 * new server never appeared and nobody said why.
 */
const now = () => new Date().toISOString();
const row = (refusal: string | null, digest = "old"): LiveConfigStateRow => ({
  component: "gateway:main",
  pid: 1,
  config_digest: digest,
  applied_at: now(),
  refusal,
  upstreams: [],
  heartbeat_at: now()
});
const BLOCKING =
  "gateway.yaml changed connect_timeout_ms, which a running gateway cannot pick up. Nothing in that change was applied, including any change to the servers. Restart the AI app to apply it.";
const CARRIED =
  "gateway.yaml changed connect_timeout_ms, which a running gateway cannot pick up. The servers were updated, but that setting waits for a restart of the AI app.";
const base = { running: true, upstreamsOnly: true, upstreamReload: true, digest: "new" };

describe("applyStateFor", () => {
  it("is pending for a server change a live gateway can take", () => {
    expect(applyStateFor({ ...base, rows: [row(null)] })).toBe("pending");
  });
  it("needs a restart when a live gateway already refused an earlier change", () => {
    expect(applyStateFor({ ...base, rows: [row(BLOCKING)] })).toBe("needs-restart");
  });
  it("is pending when that gateway carries server changes past its refusal", () => {
    expect(applyStateFor({ ...base, rows: [row(CARRIED)] })).toBe("pending");
  });
  it("is pending when a setting waits and no server moved yet: the next server change is still carried (R3 NEW-2)", () => {
    const waits =
      "gateway.yaml changed connect_timeout_ms, which a running gateway cannot pick up. That setting waits for a restart of the AI app. Server changes are still applied straight away.";
    expect(applyStateFor({ ...base, rows: [row(waits)] })).toBe("pending");
    expect(plainRefusal(waits)).toMatch(/still reach the app straight away/);
  });
  it("is pending after a file that did not parse: the next good write clears it", () => {
    expect(applyStateFor({ ...base, rows: [row("gateway.yaml could not be used, so the servers already running were left as they are: bad")] })).toBe("pending");
  });
  it("is live once every gateway runs this digest", () => {
    expect(applyStateFor({ ...base, rows: [row(null, "new")] })).toBe("live");
  });
});

describe("plainRefusal", () => {
  it("says what to do, keeping the setting's name in brackets", () => {
    const words = plainRefusal(BLOCKING);
    expect(words).toMatch(/Quit the app completely and open it again/);
    expect(words).toContain("(connect_timeout_ms)");
    expect(words).not.toMatch(/gateway/i);
  });
  it("says servers still arrive when the gateway carries them", () => {
    expect(plainRefusal(CARRIED)).toMatch(/still reach the app straight away/);
  });
});

describe("removeRulesWrittenFor", () => {
  it("takes the console's note with the rule, so no stray 'run it without asking' is left (UT2)", async () => {
    const { removeRulesWrittenFor } = await import("../src/model/gateway-config.js");
    const policy = `version: 1
rules:
  # Set from the console by someone on 2026-11-25:
  # "it only reads or looks things up" → run it without asking.
  - id: console-brave__search
    match: brave__search
    effect: read
    decision: allow
`;
    const out = removeRulesWrittenFor(policy, "brave");
    expect(out.removed).toEqual(["console-brave__search"]);
    expect(out.text).not.toMatch(/run it without asking/);
    expect(out.text).not.toMatch(/Set from the console/);
  });
});
