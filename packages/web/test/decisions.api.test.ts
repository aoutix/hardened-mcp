import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ApprovalStore, MAX_GRANT_TTL_SECONDS, queryAuditLog, verifyAuditLog } from "hmcp-core";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { publishSurface, tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * What used to be CLI-only around decisions: approve-and-remember, the saved
 * log fingerprint, the SARIF report, `suggest` and `status`.
 */
const TOKEN = "test-token-abcdefghijklmnop";

let dir: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let gw: GatewayFixture;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-decisions-"));
  gw = writeGatewayFixture(join(dir, "gw"), { id: "gw", name: "notes", audit: true, hashChain: true, mode: "approve-writes" });
  publishSurface(gw, [tool("create_note", { effect: "write" }), tool("delete_note", { effect: "destructive" })]);

  const registryPath = join(dir, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [gw.entry] }));
  const uiDir = join(dir, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");

  server = createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir, port: 0, actor: "tester" });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  server.close();
  server = createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir, port, actor: "tester" });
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

async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function hold(toolName: string, effect: string | null): string {
  const store = new ApprovalStore(gw.storePath);
  const row = store.scoped({ component: gw.component, tenant: "" }).insertPending({
    id: `apr_${Math.random().toString(16).slice(2, 10)}`,
    created_at: Date.now(),
    expires_at: Date.now() + 300_000,
    tool: toolName,
    effect,
    binding_hash: "deadbeef",
    args_redacted: "{}",
    reason: "held",
    actor: "agent",
    session: "s1",
    violations: null,
    rule_id: "defaults.mode",
    policy_digest: "x",
    binding_version: 1,
    held_args: []
  });
  store.close();
  return row.id;
}

const stateOf = (id: string) => {
  const store = new ApprovalStore(gw.storePath);
  const row = store.getAny(id);
  store.close();
  return row?.state;
};

describe("approve and remember", () => {
  it("serves the defaults, and says per request whether remembering can be offered", async () => {
    const meta = await call("GET", "/api/v1/meta/redaction");
    expect(meta.body["rememberDefaults"]).toEqual({ ttlSeconds: 3600, maxUses: 20 });
    const write = hold("create_note", "write");
    const del = hold("delete_note", "destructive");
    const pending = (await call("GET", "/api/v1/servers/gw/approvals/pending")).body as unknown as Record<string, unknown>[];
    expect(pending.find((a) => a["id"] === write)!["rememberAllowed"]).toBe(true);
    expect(pending.find((a) => a["id"] === del)!["rememberAllowed"]).toBe(false);
  });

  it("creates the grant, then approves, and records both", async () => {
    const id = hold("create_note", "write");
    const res = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, {
      state: "granted",
      note: "",
      remember: { ttlSeconds: 600, maxUses: 5 }
    });
    expect(res.status).toBe(200);
    expect(res.body["state"]).toBe("granted");
    expect(res.body["remembered"]).toMatchObject({ toolMatch: "create_note", maxUses: 5, state: "active" });
    const ids = queryAuditLog(gw.auditPath, { limit: 50 }).records.map((r) => r.rule_id);
    expect(ids).toContain("standing_grant.create");
    expect(ids).toContain("approval.decide");
  });

  it("returns remembered: null when nothing was asked to be remembered", async () => {
    const id = hold("create_note", "write");
    const res = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, { state: "granted", note: "" });
    expect(res.body["remembered"]).toBeNull();
  });

  it("refuses to remember a destructive call with 422, and leaves it undecided", async () => {
    const id = hold("delete_note", "destructive");
    const res = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, {
      state: "granted",
      note: "",
      remember: { ttlSeconds: 600, maxUses: 5 }
    });
    expect(res.status).toBe(422);
    expect(res.body["error"]["message"]).toContain("destructive");
    expect(stateOf(id)).toBe("pending");
  });

  it("refuses to remember an unclassified call with 422", async () => {
    const id = hold("mystery", null);
    const res = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, {
      state: "granted",
      note: "",
      remember: { ttlSeconds: 600, maxUses: null }
    });
    expect(res.status).toBe(422);
    expect(stateOf(id)).toBe("pending");
  });

  it("refuses remember with a denial (400) and a time past the grant maximum (422)", async () => {
    const id = hold("create_note", "write");
    const denied = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, {
      state: "denied",
      note: "",
      remember: { ttlSeconds: 600, maxUses: 5 }
    });
    expect(denied.status).toBe(400);
    const long = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, {
      state: "granted",
      note: "",
      remember: { ttlSeconds: MAX_GRANT_TTL_SECONDS + 1, maxUses: 5 }
    });
    expect(long.status).toBe(422);
    const shape = await call("POST", `/api/v1/servers/gw/approvals/${id}/decide`, {
      state: "granted",
      note: "",
      remember: { ttlSeconds: 600 }
    });
    expect(shape.status).toBe(400);
    expect(stateOf(id)).toBe("pending");
  });
});

describe("log integrity against a saved fingerprint", () => {
  it("finds a head that is still in the log", async () => {
    const head = verifyAuditLog(gw.auditPath).head!;
    const res = await call("GET", `/api/v1/servers/gw/audit/verify?expectHead=${head}`);
    expect(res.body["ok"]).toBe(true);
    expect(typeof res.body["headPosition"]).toBe("number");
  });

  it("reports a head that is not", async () => {
    const res = await call("GET", `/api/v1/servers/gw/audit/verify?expectHead=${"ab".repeat(32)}`);
    expect(res.body["ok"]).toBe(false);
    expect(res.body["problems"][0]["message"]).toContain("is not in this log");
  });

  it("refuses something that is not a hash", async () => {
    expect((await call("GET", "/api/v1/servers/gw/audit/verify?expectHead=nothex!")).status).toBe(400);
  });
});

describe("reports and views from the CLI", () => {
  it("serves the scan as SARIF", async () => {
    const res = await call("GET", "/api/v1/servers/gw/scan?format=sarif");
    expect(res.status).toBe(200);
    expect(res.body["version"]).toBe("2.1.0");
    expect(res.body["runs"][0]["tool"]["driver"]["name"]).toBe("hmcp-scan");
    expect((await call("GET", "/api/v1/servers/gw/scan?format=xml")).status).toBe(400);
  });

  it("serves suggestions, and refuses a since that is not a date", async () => {
    const res = await call("GET", "/api/v1/servers/gw/suggestions?since=2026-01-01T00:00:00Z");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ gateway: "notes", calls: 0, rules: [] });
    expect((await call("GET", "/api/v1/servers/gw/suggestions?since=yesterday-ish")).status).toBe(400);
  });

  it("serves the gateway's status", async () => {
    const res = await call("GET", "/api/v1/servers/gw/status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "notes", enforcement: "enforce", posture: "approve-writes", running: true });
  });
});
