import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { readAuditLog } from "hmcp-core";
import { loadGatewayConfig } from "../src/config.js";
import { Gateway } from "../src/gateway.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * Observe mode enforces nothing, so the one way it can do harm is by being
 * left on by someone who thinks they are protected. Every place an operator
 * looks has to say so, starting with the first thing the process prints.
 */
let dir: string;
let gateway: Gateway | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-observe-notice-"));
});
afterEach(async () => {
  if (gateway) await gateway.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function writePolicy(enforcement: "observe" | "enforce" | undefined): void {
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      ...(enforcement ? { enforcement } : {}),
      defaults: { mode: "approve-writes" },
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    })
  );
}

function build(enforcement: "observe" | "enforce" | undefined): Gateway {
  writePolicy(enforcement);
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "notice",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
  const { config, policy } = loadGatewayConfig(join(dir, "gateway.yaml"));
  gateway = new Gateway({ config, policy, cwd: dir });
  return gateway;
}

describe("what a gateway says about itself when it starts", () => {
  it("is a banner nobody can read past, in observe mode", () => {
    const lines = build("observe").notices();
    const text = lines.join("\n");
    expect(text).toMatch(/OBSERVE MODE/);
    expect(text).toMatch(/NOT ENFORCED|not enforced/);
    // What still holds, and how to turn enforcement on, in the same breath.
    expect(text).toMatch(/switched off/);
    expect(text).toMatch(/enforcement: enforce/);
    // A banner, not a line: it has to survive a screen of other startup output.
    expect(lines.length).toBeGreaterThanOrEqual(5);
  });

  it("is nothing extra when the policy is enforced", () => {
    expect(build("enforce").notices()).toEqual([]);
    expect(build(undefined).notices()).toEqual([]);
  });

  it("reports the mode it is in", () => {
    expect(build("observe").enforcement).toBe("observe");
    expect(build(undefined).enforcement).toBe("enforce");
  });
});

describe("a policy edit that changes the mode of a running gateway", () => {
  it("prints the banner when enforcement is switched off, and records it", () => {
    const g = build("enforce");
    writePolicy("observe");
    const logged: string[] = [];
    const result = g.reloadPolicy((line) => logged.push(line));
    expect(result.kind).toBe("applied");
    expect(logged.join("\n")).toMatch(/OBSERVE MODE/);
    expect(g.enforcement).toBe("observe");
    const record = readAuditLog(join(dir, "audit.jsonl")).find((r) => r.rule_id === "policy.reload");
    expect(record?.reason).toMatch(/ENFORCEMENT OFF/);
  });

  it("says so plainly when enforcement is switched on", () => {
    const g = build("observe");
    writePolicy("enforce");
    const logged: string[] = [];
    g.reloadPolicy((line) => logged.push(line));
    expect(logged.join("\n")).toMatch(/enforcement on/i);
    expect(logged.join("\n")).not.toMatch(/OBSERVE MODE/);
    expect(g.enforcement).toBe("enforce");
  });
});
