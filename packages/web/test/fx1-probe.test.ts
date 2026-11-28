import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SecretStore, parsePolicy } from "hmcp-core";
import { UpstreamSchema, probeUpstream } from "hmcp-gateway";
import { runProbe, withProbeSlot } from "../src/model/probe.js";

/**
 * Test it's hard stop stops the test: the server it started is gone by the
 * time the answer comes back, and the slot is held until then.
 */

const HANG = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fx1-hang-after-connect.mjs");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-fx1-probe-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a test that runs past its hard stop", () => {
  it("is stopped, server and all, before the answer comes back", async () => {
    const pidFile = join(dir, "pid");
    const spec = UpstreamSchema.parse({ name: "hang", transport: "stdio", command: process.execPath, args: [HANG, pidFile] });
    const policy = parsePolicy({ version: 1 }, "policy.yaml");
    let slotFreed = false;
    const run = withProbeSlot(() =>
      runProbe(spec, {
        policy,
        secrets: new SecretStore(join(dir, "secrets.json")),
        cwd: dir,
        timeoutMs: 3_000,
        hardStopMs: 300
      })
    ).finally(() => {
      slotFreed = true;
    });
    // The server started and answered the handshake; the hard stop has fired.
    await new Promise((done) => setTimeout(done, 1_000));
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    // Still stopping: the slot is not given back while the server may run.
    if (alive(pid)) expect(slotFreed).toBe(false);

    const outcome = await run;
    expect(outcome.ok).toBe(false);
    // Gone by the time the answer came back (allowing the signal a moment to land).
    const deadline = Date.now() + 300;
    while (alive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
    expect(alive(pid)).toBe(false);
  });
});

describe("probeUpstream's stop signal", () => {
  it("starts nothing when already stopped", async () => {
    const pidFile = join(dir, "pid-never");
    const spec = UpstreamSchema.parse({ name: "hang", transport: "stdio", command: process.execPath, args: [HANG, pidFile] });
    const controller = new AbortController();
    controller.abort(new Error("stopped before it began"));
    const outcome = await probeUpstream(spec, { policy: parsePolicy({ version: 1 }, "policy.yaml"), cwd: dir, signal: controller.signal });
    expect(outcome.ok).toBe(false);
    expect(existsSync(pidFile)).toBe(false);
  });

  it("returns only once the server it started is gone", async () => {
    const pidFile = join(dir, "pid-signal");
    const spec = UpstreamSchema.parse({ name: "hang", transport: "stdio", command: process.execPath, args: [HANG, pidFile] });
    const controller = new AbortController();
    const probe = probeUpstream(spec, {
      policy: parsePolicy({ version: 1 }, "policy.yaml"),
      cwd: dir,
      timeoutMs: 2_000,
      signal: controller.signal
    });
    await new Promise((done) => setTimeout(done, 500));
    const pid = Number(readFileSync(pidFile, "utf8"));
    controller.abort(new Error("stopped"));
    const outcome = await probe;
    expect(outcome.ok).toBe(false);
    const deadline = Date.now() + 300;
    while (alive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
    expect(alive(pid)).toBe(false);
  });
});
