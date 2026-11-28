import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";

const SILENT = resolve(import.meta.dirname, "./fixtures/silent-upstream.mjs");
const MOCK = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * One upstream that never answers.
 *
 * Startup is all-or-nothing: the gateway connects every upstream before it
 * serves anything. So a server that starts and never speaks -- waiting on a
 * credential prompt, a container still pulling, a command that exists and is
 * the wrong one -- took the whole gateway with it, for the SDK's full minute,
 * and then failed with a message that did not say which one.
 *
 * Waiting is defensible. Not being able to tell which upstream is at fault is
 * not.
 */
let dir: string;
let gateway: Gateway | undefined;

function build(upstreams: unknown[], timeout?: number): Gateway {
  return new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "slow-gateway",
      policy: { version: 1 },
      ...(timeout === undefined ? {} : { connect_timeout_ms: timeout }),
      upstreams
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    }),
    cwd: dir
  });
}

const silent = () => ({ name: "silent", transport: "stdio", command: process.execPath, args: [SILENT] });
const working = () => ({ name: "notes", transport: "stdio", command: process.execPath, args: [MOCK] });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-slow-"));
});
afterEach(async () => {
  if (gateway) await gateway.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("an upstream that never answers", () => {
  it("gives up in its own time rather than the SDK's", async () => {
    gateway = build([silent()], 1200);
    const started = Date.now();
    await expect(gateway.connectUpstreams()).rejects.toThrow();
    const elapsed = Date.now() - started;
    // Generous, because this is about not waiting a minute, not about
    // milliseconds.
    expect(elapsed).toBeLessThan(15_000);
  });

  it("says which upstream it was, and what to do about it", async () => {
    gateway = build([silent()], 1200);
    // The whole point: a message a person can act on without guessing which
    // of their servers is the broken one.
    await expect(gateway.connectUpstreams()).rejects.toThrow(/"silent"/);
    // A second gateway, so it needs closing too; it used to be left with its
    // silent child still running after the test.
    const second = build([silent()], 1200);
    try {
      await expect(second.connectUpstreams()).rejects.toThrow(/connect_timeout_ms/);
    } finally {
      await second.close();
    }
  });

  it("names the upstream when the command does not exist either", async () => {
    gateway = build(
      [{ name: "typo", transport: "stdio", command: "definitely-not-a-command-hmcp", args: [] }],
      2000
    );
    await expect(gateway.connectUpstreams()).rejects.toThrow(/"typo"/);
  });

  it("still connects a healthy set, with the timeout in force", async () => {
    // The timeout must not become a reason a working gateway fails to start.
    gateway = build([working(), { ...working(), name: "notes2" }], 20_000);
    await gateway.connectUpstreams();
    expect(gateway.inventory().length).toBeGreaterThan(0);
  });
});
