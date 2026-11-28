import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { AuditLog } from "hmcp-core";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { publishSurface, tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * Several toolboxes, one audit log (UT5 round 4).
 *
 * Every toolbox writes to ~/.hmcp/audit.jsonl unless told otherwise, so one
 * toolbox's Home listed and counted its neighbours' calls as its own. Its
 * counts, its recent activity and a tool's history now leave out the records
 * another registered toolbox wrote there, and keep the console's own.
 *
 * And a call to a tool the toolbox doesn't have is not "Blocked": it is
 * counted on its own.
 */

const TOKEN = "shared-log-test-token-0123456789";

let dir: string;
let server: Server;
let port: number;
let cookies = "";
let cursor: GatewayFixture;
let vscode: GatewayFixture;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-sharedlog-"));
  const auditPath = join(dir, "audit.jsonl");
  cursor = writeGatewayFixture(join(dir, "cursor"), { id: "cursor", name: "cursor", audit: true, auditPath, mode: "approve-writes", policyLines: ["enforcement: observe"] });
  vscode = writeGatewayFixture(join(dir, "vscode"), { id: "vscode", name: "vscode", audit: true, auditPath });

  const write = (component: string, record: Parameters<AuditLog["append"]>[0]) =>
    new AuditLog({ config: { enabled: true, path: auditPath, hash_chain: false, record_args: true, redact: [] }, actor: "agent", component, cwd: dir }).append(record);
  const call = (tool: string, decision: "allow" | "deny", rule_id = "allow-reads") =>
    ({ tool, effect: "read" as const, decision, rule_id, reason: "r", outcome: decision === "allow" ? ("completed" as const) : ("denied" as const), duration_ms: 3 });

  publishSurface(vscode, [tool("get_forecast", { effect: "read" })]);
  write(cursor.component, call("get_note", "allow"));
  // The same tool name in the other toolbox.
  write(cursor.component, call("get_forecast", "allow"));
  write(cursor.component, { ...call("no_such_tool", "deny", "gateway.unknown-tool"), effect: null, duration_ms: null });
  write(vscode.component, call("get_forecast", "allow"));
  write(vscode.component, call("get_forecast", "allow"));
  write(vscode.component, call("delete_all", "deny", "no-deletes"));
  // A change made in the console, written to the log of the toolbox it changed.
  write("hmcp-web", { tool: "(policy)", effect: null, decision: "allow", rule_id: "policy.mode", reason: "turned protection on", outcome: "completed", duration_ms: null });

  const registryPath = join(dir, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [cursor.entry, vscode.entry] }));

  const make = (p: number) => createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir: join(dir, "ui"), port: p, actor: "reviewer" });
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
  cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
});

afterAll(async () => {
  closeStores();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string) =>
  (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookies } })).json();

describe("one toolbox's view of a shared log", () => {
  it("counts only its own calls", async () => {
    const c = await get("/api/v1/servers/cursor/metrics?window=24h");
    expect(c.decisions).toEqual({ allow: 2, approve: 0, deny: 0 });
    expect(c.busiestTools.map((t: { tool: string }) => t.tool).sort()).toEqual(["get_forecast", "get_note"]);
    const v = await get("/api/v1/servers/vscode/metrics?window=24h");
    expect(v.decisions).toEqual({ allow: 2, approve: 0, deny: 1 });
    expect(v.unknownTool).toBe(0);
  });

  it("lists only its own calls, and the console's changes, as recent activity", async () => {
    const c = await get("/api/v1/servers/cursor/audit?limit=10");
    const tools = c.records.map((r: { tool: string }) => r.tool).sort();
    expect(tools).toEqual(["(policy)", "get_forecast", "get_note", "no_such_tool"]);
    // Asked for by name, another toolbox's records are still there.
    const named = await get(`/api/v1/servers/cursor/audit?limit=10&component=${encodeURIComponent(vscode.component)}`);
    expect(named.records).toHaveLength(3);
  });

  it("keeps another toolbox's calls out of a tool's own history", async () => {
    const t = await get("/api/v1/servers/vscode/tools/get_forecast");
    expect(t.activity).toHaveLength(2);
    expect(t.activity.every((r: { component: string }) => r.component === vscode.component)).toBe(true);
  });
});

describe("a call to a tool that doesn't exist", () => {
  it("is counted on its own, not as blocked, in watch-only mode", async () => {
    const c = await get("/api/v1/servers/cursor/metrics?window=24h");
    expect(c.decisions.deny).toBe(0);
    expect(c.unknownTool).toBe(1);
    expect(c.refusedTools).toEqual([]);
  });
});
