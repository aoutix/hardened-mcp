import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { RegistrySearch } from "../src/model/registry-cache.js";
import { catalogRoutes } from "../src/routes/catalog.js";

/**
 * The catalog routes, and the public list's privacy promise: the registry
 * learns the search words and a page cursor and nothing else -- no cookie,
 * no referer, nothing from the person's session.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "registry");
const TOKEN = "test-token-catalog-abcdefghijkl";

let root: string;
let settingsFile: string;
let server: Server;
let stub: Server;
let port: number;
let cookies = "";
let csrf = "";
let registry: RegistrySearch;
let failNext = false;
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
const saved = process.env["HMCP_CONSOLE_SETTINGS"];

const settings = (enabled: boolean) =>
  JSON.stringify({ version: 1, onboarding: { step: "welcome", done: [], dismissed: false }, registry: { enabled } });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-catalog-"));
  settingsFile = join(root, "console.json");
  writeFileSync(settingsFile, settings(true));
  process.env["HMCP_CONSOLE_SETTINGS"] = settingsFile;

  // A stand-in registry over real server.json items: `search` matches the name, as the real one does.
  const items = readdirSync(FIXTURES).map((f) => JSON.parse(readFileSync(join(FIXTURES, f), "utf8")));
  stub = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    if (failNext) {
      failNext = false;
      res.writeHead(503).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://stub");
    const term = url.searchParams.get("search")?.toLowerCase();
    const matching = term ? items.filter((i) => String(i.server.name).toLowerCase().includes(term)) : items;
    const start = url.searchParams.get("cursor") === "p2" ? 7 : 0;
    const servers = matching.slice(start, start + 7);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ servers, metadata: start + 7 < matching.length ? { nextCursor: "p2", count: servers.length } : { count: servers.length } }));
  });
  await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));
  const stubPort = (stub.address() as AddressInfo).port;
  registry = new RegistrySearch({
    baseUrl: `http://127.0.0.1:${stubPort}`,
    egress: { allow: [`127.0.0.1:${stubPort}`], allow_http: true, allow_ip_literals: true, block_private_ips: false }
  });

  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");
  const registryPath = join(root, "servers.json");
  const routes = [...catalogRoutes({ registryPath }, { registry }), ...buildRoutes({ registryPath })];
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
  await registry.close();
  await new Promise<void>((done) => server.close(() => done()));
  await new Promise<void>((done) => stub.close(() => done()));
  rmSync(root, { recursive: true, force: true });
  if (saved === undefined) delete process.env["HMCP_CONSOLE_SETTINGS"];
  else process.env["HMCP_CONSOLE_SETTINGS"] = saved;
});
async function api(path: string, method = "GET", body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies, Referer: `http://127.0.0.1:${port}/add` };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe("the catalog", () => {
  it("lists every entry", async () => {
    const r = await api("/api/v1/catalog");
    expect(r.status).toBe(200);
    expect(r.json.entries.length).toBeGreaterThanOrEqual(18);
    expect(r.json.entries.map((e: { id: string }) => e.id)).toContain("filesystem");
  });

  it("gives a draft for a variant, and a plain 404 for one that does not exist", async () => {
    const r = await api("/api/v1/catalog/github/draft?variant=local");
    expect(r.status).toBe(200);
    expect(r.json.draft.source).toEqual({ kind: "catalog", id: "github", variant: "local" });
    expect((await api("/api/v1/catalog/github/draft?variant=nope")).status).toBe(404);
    expect((await api("/api/v1/catalog/nope/draft")).status).toBe(404);
  });
});

describe("pasting instructions", () => {
  it("returns drafts, and the pasted key only in values", async () => {
    const key = "ghp_" + "z9Y8x7W6v5".repeat(4);
    const text = `{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"${key}"}}}}`;
    const r = await api("/api/v1/paste", "POST", { text });
    expect(r.status).toBe(200);
    expect(r.json.servers).toHaveLength(1);
    expect(JSON.stringify(r.json.servers[0].draft)).not.toContain(key);
    expect(Object.values(r.json.servers[0].values)).toEqual([key]);
  });

  it("refuses a body without text", async () => {
    expect((await api("/api/v1/paste", "POST", { nope: 1 })).status).toBe(400);
  });
});

describe("searching the public list", () => {
  it("asks the registry live and maps what comes back", async () => {
    const r = await api("/api/v1/registry/search?q=notion");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ loading: false, updatedAt: null });
    expect(r.json.hits[0]).toMatchObject({ name: "com.notion/mcp", catalogId: "notion" });

    const sse = await api("/api/v1/registry/search?q=agentra");
    expect(sse.json.hits[0].draft).toBeNull();
    expect(sse.json.hits[0].unsupported).toMatch(/SSE/);
  });

  it("gives a popular first page for an empty search, and pages with the cursor", async () => {
    const first = await api("/api/v1/registry/search?q=");
    expect(first.json.hits.length).toBe(7);
    expect(first.json.nextCursor).toBe("p2");
    const next = await api("/api/v1/registry/search?q=&cursor=p2");
    expect(next.json.hits.length).toBe(readdirSync(FIXTURES).length - 7);
    expect(next.json.nextCursor).toBeNull();
  });

  it("tries each word alone when several find nothing, as the list matches names only (UT2)", async () => {
    const before = seen.length;
    const r = await api("/api/v1/registry/search?q=notion%20workspace");
    expect(r.json.hits[0]).toMatchObject({ name: "com.notion/mcp" });
    const searched = seen.slice(before).map((x) => new URL(x.url, "http://stub").searchParams.get("search"));
    expect(searched).toEqual(["notion workspace", "workspace", "notion"]);
  });

  it("answers a repeated search from memory", async () => {
    const before = seen.length;
    await api("/api/v1/registry/search?q=notion");
    expect(seen.length).toBe(before);
  });

  it("sends only the search words and cursor: no cookie, referer or session data", () => {
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      expect(r.headers["cookie"]).toBeUndefined();
      expect(r.headers["referer"]).toBeUndefined();
      expect(r.headers["authorization"]).toBeUndefined();
      expect(r.headers["origin"]).toBeUndefined();
      expect(r.headers["user-agent"]).toBe("hardened-mcp-console");
      const all = `${r.url} ${JSON.stringify(r.headers)}`;
      expect(all).not.toContain(csrf);
      expect(all).not.toContain(TOKEN);
      const url = new URL(r.url, "http://stub");
      expect(url.pathname).toBe("/v0/servers");
      expect([...url.searchParams.keys()].sort()).toEqual(
        [...(url.searchParams.has("search") ? ["search"] : []), ...(url.searchParams.has("cursor") ? ["cursor"] : []), "limit", "version"].sort()
      );
      expect(url.searchParams.get("version")).toBe("latest");
      expect(url.searchParams.get("limit")).toBe("30");
    }
  });

  it("says plainly when the registry cannot be reached", async () => {
    failNext = true;
    const r = await api("/api/v1/registry/search?q=somethingnew");
    expect(r.status).toBe(200);
    expect(r.json.hits).toEqual([]);
    expect(r.json.problem).toMatch(/public server list/);
  });

  it("is a 404 registry-off when switched off in Settings, and sends nothing", async () => {
    writeFileSync(settingsFile, settings(false));
    const before = seen.length;
    const off = await api("/api/v1/registry/search?q=linear");
    expect(off.status).toBe(404);
    expect(off.json.error.code).toBe("registry-off");
    expect(seen.length).toBe(before);
    writeFileSync(settingsFile, settings(true));
    expect((await api("/api/v1/registry/search?q=linear")).status).toBe(200);
  });
});
