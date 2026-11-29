import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { queryAuditLog, verifyAuditLog } from "hmcp-core";
import { GUARD_COMPONENT, guardDecision, guardOutcome, openGuard } from "hmcp-gateway";
import { failuresByServer } from "../ui/src/pages/home/words";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * "Guard every Claude Code tool with hmcp" from the console, and the guard's
 * held calls showing up in the toolbox's "Waiting for you".
 *
 * The routes are given their own home folder, so the Claude Code settings
 * they edit are this test's and never the real `~/.claude/settings.json`.
 */
const TOKEN = "test-token-guard-abcdefghijkl";

let dir: string;
let home: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let gw: GatewayFixture;

const settingsPath = () => join(home, ".claude", "settings.json");

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-guard-api-"));
  home = join(dir, "home");
  mkdirSync(home);
  gw = writeGatewayFixture(join(dir, "gw"), { id: "gw", name: "notes", audit: true, hashChain: true, mode: "approve-writes" });
  const registryPath = join(dir, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [gw.entry] }));
  const uiDir = join(dir, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");

  const make = (p: number) =>
    createConsoleServer({
      // A fixed cli.js outside any .claude/worktrees folder, which the installer refuses to point a hook into.
      routes: buildRoutes({ registryPath, home, guardCliPath: "/opt/hmcp/gateway/dist/cli.js" }),
      token: TOKEN,
      uiDir,
      port: p,
      actor: "tester"
    });
  server = make(0);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  server.close();
  server = make(port);
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ token: TOKEN })
  });
  const setCookie = res.headers.getSetCookie();
  cookies = setCookie.map((c) => c.split(";")[0]).join("; ");
  csrf = setCookie.find((c) => c.startsWith("hmcp_csrf="))!.split(";")[0]!.split("=")[1]!;
});

afterAll(async () => {
  closeStores();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, withCsrf = true) {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    if (withCsrf) headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const guardRecords = (rule: string) =>
  queryAuditLog(gw.auditPath, { limit: 100 }).records.filter((r) => r.rule_id === rule);

describe("POST /api/v1/guard/claude-code", () => {
  it("refuses without the CSRF header, and without confirm", async () => {
    expect((await call("POST", "/api/v1/guard/claude-code", { scope: "user", install: true, confirm: true }, false)).status).toBe(403);
    expect((await call("POST", "/api/v1/guard/claude-code", { scope: "user", install: true })).status).toBe(400);
    expect(existsSync(settingsPath())).toBe(false);
  });

  it("turns the guard on, names files rather than echoing them, records it, and reports it on", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsPath(), JSON.stringify({ env: { SECRET_TOKEN: "do-not-echo-me" } }, null, 2));

    const res = await call("POST", "/api/v1/guard/claude-code", { scope: "user", install: true, confirm: true });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ installed: true, changed: true, settingsPath: settingsPath(), serverId: "gw" });
    expect(res.json.restartHint).toMatch(/Restart Claude Code/);
    expect(JSON.stringify(res.json)).not.toContain("do-not-echo-me");

    const written = JSON.parse(readFileSync(settingsPath(), "utf8"));
    expect(written.env).toEqual({ SECRET_TOKEN: "do-not-echo-me" });
    expect(written.hooks.PreToolUse[0].hooks[0].command).toContain(`guard --config ${gw.configPath}`);
    expect(guardRecords("guard.install")).toHaveLength(1);
    expect(guardRecords("guard.install")[0]).toMatchObject({ component: "hmcp-web", actor: "tester" });

    const status = await call("GET", "/api/v1/guard/claude-code?scope=user");
    expect(status.json).toMatchObject({ installed: true, configPath: gw.configPath, serverId: "gw" });
  });

  it("shows a held Claude Code call in the toolbox's queue, and deciding it there releases it", async () => {
    const opened = openGuard(gw.configPath);
    try {
      const ctx = opened.context({ waitSeconds: 0 });
      const event = { hook_event_name: "PreToolUse", session_id: "s", tool_name: "Edit", tool_input: { file_path: "/a" } };
      expect((await guardDecision(event, ctx)).kind).toBe("deny");

      const pending = await call("GET", "/api/v1/servers/gw/approvals/pending");
      expect(pending.status).toBe(200);
      const row = pending.json.find((a: { tool: string }) => a.tool === "claude-code__Edit");
      expect(row).toBeDefined();
      expect((await call("GET", "/api/v1/servers/gw/approvals")).json.some((a: { id: string }) => a.id === row.id)).toBe(true);

      const decided = await call("POST", `/api/v1/servers/gw/approvals/${row.id}/decide`, { state: "granted", note: "" });
      expect(decided.status).toBe(200);
      expect(ctx.store.scoped({ component: GUARD_COMPONENT, tenant: "" }).get(row.id)?.state).toBe("granted");
      expect(await guardDecision(event, ctx)).toEqual({ kind: "pass" });
    } finally {
      opened.close();
    }
    expect(verifyAuditLog(gw.auditPath).ok).toBe(true);
  });

  it("turns the guard off, taking out only its own hooks, and records that too", async () => {
    const res = await call("POST", "/api/v1/guard/claude-code", { scope: "user", install: false, confirm: true });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ installed: false, changed: true });
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ env: { SECRET_TOKEN: "do-not-echo-me" } });
    expect(guardRecords("guard.uninstall")).toHaveLength(1);
    expect((await call("GET", "/api/v1/guard/claude-code?scope=user")).json.installed).toBe(false);
  });

  it("refuses a settings file that is not JSON with a 422, and leaves it alone", async () => {
    writeFileSync(settingsPath(), "{ nope");
    const res = await call("POST", "/api/v1/guard/claude-code", { scope: "user", install: true, confirm: true });
    expect(res.status).toBe(422);
    expect(res.json.error.message).toMatch(/not valid JSON/);
    expect(readFileSync(settingsPath(), "utf8")).toBe("{ nope");
  });

  it("does not offer, and refuses, 'remember' for a held Claude Code call", async () => {
    const opened = openGuard(gw.configPath);
    try {
      const ctx = opened.context({ waitSeconds: 0, home });
      await guardDecision({ hook_event_name: "PreToolUse", session_id: "s", tool_name: "Write", tool_input: { file_path: "/r", content: "x" } }, ctx);
    } finally {
      opened.close();
    }
    const row = (await call("GET", "/api/v1/servers/gw/approvals/pending")).json.find((a: { tool: string }) => a.tool === "claude-code__Write");
    expect(row.rememberAllowed).toBe(false);
    const res = await call("POST", `/api/v1/servers/gw/approvals/${row.id}/decide`, {
      state: "granted",
      note: "",
      remember: { ttlSeconds: 600, maxUses: 3 }
    });
    expect(res.status).toBe(422);
    expect(res.json.error.message).toMatch(/Claude Code/);
  });

  it("counts a guarded call once in the toolbox's numbers, not once before and once after", async () => {
    const before = (await call("GET", "/api/v1/servers/gw/metrics?window=24h")).json;
    const opened = openGuard(gw.configPath);
    try {
      const ctx = opened.context({ waitSeconds: 0, home });
      const event = { hook_event_name: "PreToolUse", session_id: "s", tool_name: "Read", tool_input: { file_path: "/m" } };
      expect(await guardDecision(event, ctx)).toEqual({ kind: "pass" });
      guardOutcome({ ...event, hook_event_name: "PostToolUse", tool_response: { ok: true } }, ctx);
    } finally {
      opened.close();
    }
    const after = (await call("GET", "/api/v1/servers/gw/metrics?window=24h")).json;
    expect(after.decisions.allow - before.decisions.allow).toBe(1);
    // The tool is counted once too (the percentile figures are withheld below a minimum of samples, so not those).
    const reads = (m: { busiestTools: { tool: string; count: number }[] }) =>
      m.busiestTools.find((t) => t.tool === "claude-code__Read")?.count ?? 0;
    expect(reads(after) - reads(before)).toBe(1);
    expect((after.outcomes.completed ?? 0) - (before.outcomes.completed ?? 0)).toBe(1);
  });

  it("Home does not report a Claude Code command that failed as a failing server", () => {
    const rec = (over: Record<string, unknown>) =>
      ({ tool: "claude-code__Bash", component: GUARD_COMPONENT, decision: "allow", outcome: "error", rule_id: "guard.outcome", error: null, ...over }) as never;
    expect(failuresByServer([rec({})])).toEqual([]);
  });

  it("refuses a project install with no plain, absolute project folder", async () => {
    expect((await call("POST", "/api/v1/guard/claude-code", { scope: "project", install: true, confirm: true })).status).toBe(422);
    expect(
      (await call("POST", "/api/v1/guard/claude-code", { scope: "project", projectDir: "../x", install: true, confirm: true })).status
    ).toBe(422);
  });
});
