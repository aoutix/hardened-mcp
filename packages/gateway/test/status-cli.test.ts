import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { ApprovalStore, AuditLog, newApprovalId, TOOL_CHANGED_RULE } from "hmcp-core";
import { openGateway } from "../src/open.js";
import { runStatusCommand } from "../src/status-cli.js";
import type { Gateway } from "../src/gateway.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * "Is it on, and what is it doing?" in one command, without starting anything.
 * It reads the config, the policy, and what a running gateway has published;
 * it does not connect to an upstream, so it answers in milliseconds and works
 * while the gateway is busy.
 */
let dir: string;
let gateway: Gateway | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-status-"));
});
afterEach(async () => {
  if (gateway) await gateway.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function write(enforcement: "observe" | "enforce"): string {
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      enforcement,
      defaults: { mode: "approve-writes" },
      approvals: { mode: "cli", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" }
    })
  );
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "demo",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
  return join(dir, "gateway.yaml");
}

async function status(config: string, json = false): Promise<string> {
  const lines: string[] = [];
  await runStatusCommand({ config, json, write: (line) => lines.push(line) });
  return lines.join("\n");
}

describe("hmcp-gateway status", () => {
  it("says a gateway that has never run has never run, and creates nothing", async () => {
    const config = write("enforce");
    const text = await status(config);
    expect(text).toMatch(/demo/);
    expect(text).toMatch(/not running/);
    expect(text).toMatch(/enforce/);
    expect(existsSync(join(dir, "approvals.sqlite"))).toBe(false);
  });

  it("puts observe mode where it cannot be missed", async () => {
    const text = await status(write("observe"));
    expect(text).toMatch(/OBSERVE/);
    expect(text).toMatch(/NOT ENFORCED/);
    // Before the details, not after them.
    expect(text.indexOf("NOT ENFORCED")).toBeLessThan(text.indexOf("upstreams"));
  });

  it("reports a running gateway, what it serves and what is waiting", async () => {
    const config = write("enforce");
    gateway = openGateway(config).gateway;
    await gateway.connectUpstreams();
    gateway.announceServing();

    const store = new ApprovalStore(join(dir, "approvals.sqlite"));
    const scoped = store.scoped({ component: "gateway:demo", tenant: "" });
    scoped.insertPending({
      id: newApprovalId(),
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
      tool: "notes__create_note",
      effect: "write",
      binding_hash: "f".repeat(64),
      args_redacted: "{}",
      reason: "r",
      actor: "agent",
      session: "s"
    });
    scoped.disableTool("notes__delete_note", "operator", "incident");
    store.close();

    const text = await status(config);
    expect(text).toMatch(/running/);
    expect(text).toMatch(new RegExp(`pid ${process.pid}`));
    expect(text).toMatch(/notes/);
    expect(text).toMatch(/1 call waiting for approval/);
    expect(text).toMatch(/hmcp pending/);
    expect(text).toMatch(/1 switched off/);

    const parsed = JSON.parse(await status(config, true)) as {
      enforcement: string;
      running: boolean;
      tools: { served: number; switchedOff: number } | null;
      waiting: number;
    };
    expect(parsed).toMatchObject({ enforcement: "enforce", running: true, waiting: 1 });
    expect(parsed.tools!.served).toBeGreaterThan(0);
    expect(parsed.tools!.switchedOff).toBe(1);
  });

  it("agrees with pin list: a change the store no longer holds is not reported as changed", async () => {
    // R3: right after adopt, status said 4 tools changed since pinned (from
    // old HMCP011 log lines) while pin list said every tool matched.
    const config = write("enforce");
    new ApprovalStore(join(dir, "approvals.sqlite")).close();
    new AuditLog({ config: { enabled: true, path: "./audit.jsonl", hash_chain: true } as never, cwd: dir, component: "gateway:demo" }).appendStrict({
      tool: "notes__get_note",
      effect: "read",
      decision: "allow",
      rule_id: TOOL_CHANGED_RULE,
      reason: "changed: effect",
      outcome: "completed",
      args_redacted: {}
    } as never);
    const text = await status(config);
    expect(text).not.toMatch(/advertised something different/);
  });
});
