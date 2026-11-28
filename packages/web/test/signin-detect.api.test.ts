import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { DraftServer } from "hmcp-gateway";
import { startMockOAuthServer, type MockOAuthServer } from "../../gateway/test/fixtures/mock-oauth-server.js";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { clearProbes } from "../src/model/probe.js";
import { serversAddRoutes } from "../src/routes/servers-add.js";

/**
 * A server from the public list or a pasted address does not say it wants a
 * sign-in. Test it finds out: a 401 from a server that publishes OAuth
 * metadata is "needs sign-in", with `signInAvailable`, rather than "key not
 * accepted" -- and a 401 from one that does not stays what it was.
 */

let root: string;
let mock: MockOAuthServer;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
const saved = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"], HMCP_SECRETS_FILE: process.env["HMCP_SECRETS_FILE"] };
const TOKEN = "test-token-signin-detect-abcdefgh";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-signin-detect-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env["HMCP_SECRETS_FILE"] = join(home, ".hmcp", "secrets.json");
  mock = await startMockOAuthServer();

  const registryPath = join(root, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [] }));
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");
  const routes = [...serversAddRoutes({ registryPath, oauthAllowLoopbackForTests: true }), ...buildRoutes({ registryPath })];
  const make = (p: number) => createConsoleServer({ routes, token: TOKEN, uiDir, port: p, actor: "tester" });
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
  clearProbes();
  await new Promise<void>((done) => server.close(() => done()));
  await mock.close();
  rmSync(root, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function testServer(draft: DraftServer, values: Record<string, unknown> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/test-server`, {
    method: "POST",
    headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookies, "Content-Type": "application/json", "X-HMCP-CSRF": csrf },
    // The mock lives on this computer, so the person's "this is on my own computer" tick goes with every test.
    body: JSON.stringify({ draft, values: { __local_ok: true, ...values } })
  });
  return { status: res.status, json: (await res.json()) as any };
}

const draftFor = (url: string, headers?: Record<string, unknown>): DraftServer => ({
  source: { kind: "registry", name: "test.example/notes" },
  name: "notes",
  displayName: "Notes",
  launch: { transport: "http", url, ...(headers ? { headers: headers as never } : {}) },
  fields: headers ? [{ id: "authorization", kind: "secret", label: "Key", required: false }] : [],
  guide: [],
  requires: [],
  warnings: []
});

describe("finding out that a server wants a sign-in", () => {
  it("asks for the person's say-so before testing a public-list server on this computer (R2)", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/test-server`, {
      method: "POST",
      headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookies, "Content-Type": "application/json", "X-HMCP-CSRF": csrf },
      body: JSON.stringify({ draft: draftFor(mock.mcpUrl), values: {} })
    });
    const json = (await res.json()) as any;
    expect(json.problems.__local_ok).toMatch(/on this computer/);
    expect(json.probeId).toBe("");
  });

  it("turns a 401 from a server with sign-in details into needs-sign-in", async () => {
    const r = await testServer(draftFor(mock.mcpUrl));
    expect(r.status).toBe(200);
    expect(r.json.outcome.ok).toBe(false);
    expect(r.json.outcome.problem.code).toBe("needs-sign-in");
    expect(r.json.signInAvailable).toBe(true);
  }, 30_000);

  it("keeps 'key not accepted' when a key was sent, but still offers the sign-in", async () => {
    const r = await testServer(draftFor(mock.mcpUrl, { Authorization: { field: "authorization", prefix: "Bearer " } }), {
      authorization: "wrong-key-123"
    });
    expect(r.json.outcome.problem.code).toBe("auth-rejected");
    expect(r.json.signInAvailable).toBe(true);
    expect(JSON.stringify(r.json)).not.toContain("wrong-key-123");
  }, 30_000);

  it("does not offer a sign-in a server does not have", async () => {
    // A plain 401 with no OAuth metadata anywhere.
    const { createServer } = await import("node:http");
    const plain = createServer((_req, res) => res.writeHead(401, { "content-type": "text/plain" }).end("no"));
    await new Promise<void>((done) => plain.listen(0, "127.0.0.1", done));
    try {
      const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/mcp`;
      const r = await testServer(draftFor(url));
      expect(r.json.outcome.ok).toBe(false);
      expect(r.json.outcome.problem.code).not.toBe("needs-sign-in");
      expect(r.json.signInAvailable).toBeUndefined();
    } finally {
      await new Promise<void>((done) => plain.close(() => done()));
    }
  }, 30_000);
});
