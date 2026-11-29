import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { loadPolicy, readRegistry } from "hmcp-core";
import { loadGatewayConfig } from "hmcp-gateway";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";

/**
 * Connecting an app to a toolbox made in the console (attach), apps with no
 * servers being offered at all, and a toolbox made from nothing reaching an
 * HTTP server -- on this computer or out on the internet.
 *
 * Every test runs in its own HOME, so the real `~/.claude.json`, Claude
 * Desktop config and `~/.hmcp` are never read or written, and the upstream
 * is the gateway package's own mock server, started for real by the probe.
 */

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "mock-upstream.mjs");
const TOKEN = "test-token-attach-abcdefghijklm";

let root: string;
let home: string;
let project: string;
let registryPath: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
const savedEnv = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"] };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-attach-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  registryPath = join(root, "servers.json");
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");

  // Listen once to learn a port, then again with the Host check built for it.
  const make = (p: number) => createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir, port: p, actor: "tester" });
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
  rmSync(root, { recursive: true, force: true });
  process.env["HOME"] = savedEnv.HOME;
  process.env["USERPROFILE"] = savedEnv.USERPROFILE;
});

beforeEach(() => {
  project = mkdtempSync(join(root, "project-"));
});

async function api(path: string, method = "GET", body?: unknown): Promise<{ status: number; json: any }> {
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
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

let made = 0;
async function makeGateway(upstreams: unknown[], extra: Record<string, unknown> = {}) {
  const name = `tb${++made}`;
  return api("/api/v1/gateways", "POST", { name, upstreams, ...extra });
}

const desktop = () => join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
const windsurf = () => join(home, ".codeium", "windsurf", "mcp_config.json");

describe("GET /connect/clients", () => {
  it("offers every app, with no servers needed, and says which look installed", async () => {
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
    const res = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`);
    expect(res.status).toBe(200);
    const byScope = Object.fromEntries(res.json.clients.map((c: any) => [c.scope, c]));
    expect(byScope["windsurf"]).toMatchObject({
      canAttach: true,
      installed: true,
      serverCount: 0,
      label: "Windsurf (now Devin Desktop; older settings file)"
    });
    for (const scope of ["copilot-cli", "antigravity", "antigravity-project", "devin", "devin-project", "junie", "junie-project", "roo-project", "codex", "codex-project"]) {
      expect(byScope[scope], scope).toMatchObject({ canAttach: true, projectScoped: scope.endsWith("-project") });
    }
    expect(byScope["junie-project"].label).toBe("Junie — this project");
    expect(byScope["copilot-cli"].label).toBe("GitHub Copilot CLI (also used by Copilot in VS Code)");
    expect(byScope["codex"]).toMatchObject({ label: "Codex and the ChatGPT desktop app", path: join(home, ".codex", "config.toml") });
    expect(byScope["codex-project"].label).toBe("Codex — this project (trusted projects only)");
    expect(byScope["vscode-user"]).toMatchObject({ canAttach: true, label: "VS Code — all projects" });
    expect(byScope["claude-desktop"].canAttach).toBe(true);
  });

  it("says in Codex's label when CODEX_HOME moves its folder", async () => {
    const moved = join(home, "codex-elsewhere");
    process.env["CODEX_HOME"] = moved;
    try {
      const res = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`);
      const codex = res.json.clients.find((c: any) => c.scope === "codex");
      expect(codex.path).toBe(join(moved, "config.toml"));
      expect(codex.label).toBe(`Codex and the ChatGPT desktop app (using CODEX_HOME: ${moved} — the ChatGPT desktop app may read ~/.codex instead)`);
    } finally {
      process.env["CODEX_HOME"] = "";
    }
  });
});

describe("POST /connect/attach", () => {
  it("connects an app to a toolbox, again is a no-op, and undo keeps the toolbox", async () => {
    const created = await makeGateway([{ name: "notes", transport: "stdio", command: process.execPath, args: [MOCK] }]);
    expect(created.status).toBe(200);
    const gatewayId = created.json.id;

    const res = await api("/api/v1/connect/attach", "POST", { gatewayId, scope: "windsurf" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ configPath: windsurf(), entryName: "hmcp", alreadyConnected: false });
    expect(res.json.restartHint).toMatch(/Windsurf/);
    const entry = JSON.parse(readFileSync(windsurf(), "utf8")).mcpServers.hmcp;
    expect(entry.args.slice(-3)).toEqual(["serve", "-c", created.json.configPath]);
    // A folder holding this same node, though not necessarily its versioned
    // folder: a Homebrew node is named by its upgrade-proof link instead.
    const sameNode = (d: string) => {
      try {
        return realpathSync(join(d, process.platform === "win32" ? "node.exe" : "node")) === realpathSync(process.execPath);
      } catch {
        return false;
      }
    };
    expect((entry.env.PATH as string).split(process.platform === "win32" ? ";" : ":").some(sameNode)).toBe(true);

    const again = await api("/api/v1/connect/attach", "POST", { gatewayId, scope: "windsurf" });
    expect(again.json.alreadyConnected).toBe(true);

    const clients = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`);
    expect(clients.json.clients.find((c: any) => c.scope === "windsurf")).toMatchObject({ alreadyAdopted: true, canRevert: true });

    const undo = await api("/api/v1/connect/revert", "POST", { scope: "windsurf", purge: true, confirm: true });
    expect(undo.status).toBe(200);
    expect(undo.json.deleted).toEqual([]);
    // Windsurf's file did not exist before the connection, so undo removes it again.
    expect(existsSync(windsurf())).toBe(false);
    expect(undo.json.fileRestored).toBe("removed");
    expect(existsSync(created.json.configPath)).toBe(true);
    expect(existsSync(created.json.policyPath)).toBe(true);
    expect(readRegistry(registryPath).servers.some((s) => s.id === gatewayId)).toBe(true);
  });

  it("refuses an unknown toolbox or app in plain words", async () => {
    const unknown = await api("/api/v1/connect/attach", "POST", { gatewayId: "nope", scope: "claude-desktop" });
    expect(unknown.status).toBe(422);
    const badScope = await api("/api/v1/connect/attach", "POST", { gatewayId: "nope", scope: "emacs" });
    expect(badScope.status).toBe(400);
    expect(existsSync(desktop())).toBe(false);
  });
});

describe("POST /gateways with an HTTP server", () => {
  it("a server on this computer needs confirming, then allows local addresses with GET and POST", async () => {
    const upstreams = [{ name: "local", transport: "http", url: "http://127.0.0.1:8931/mcp" }];
    const refused = await makeGateway(upstreams);
    expect(refused.status).toBe(422);
    expect(refused.json.error.detail).toMatchObject({ needs: "loosens" });

    const ok = await makeGateway(upstreams, { acknowledged: { loosens: true } });
    expect(ok.status).toBe(200);
    const policy = loadPolicy(ok.json.policyPath);
    expect(policy.egress.allow).toEqual(["127.0.0.1"]);
    expect(policy.egress.methods).toEqual(["GET", "POST"]);
    expect(policy.egress).toMatchObject({ block_private_ips: false, allow_ip_literals: true, allow_http: true });
  });

  it("a server on the internet keeps every protection, and a locked key is not a literal", async () => {
    const ok = await makeGateway([
      {
        name: "remote",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: { secret: "example_key", prefix: "Bearer " } }
      },
      { name: "signin", transport: "http", url: "https://signin.example.com/mcp", oauth: { secret: "example_signin" } }
    ]);
    expect(ok.status).toBe(200);
    expect(ok.json.warnings).toEqual([]);
    const policy = loadPolicy(ok.json.policyPath);
    expect(policy.egress.allow).toEqual(["mcp.example.com", "signin.example.com"]);
    expect(policy.egress.methods).toEqual(["GET", "POST"]);
    expect(policy.egress).toMatchObject({ block_private_ips: true, allow_ip_literals: false, allow_http: false });
    const { config } = loadGatewayConfig(ok.json.configPath);
    const remote = config.upstreams.find((u) => u.name === "remote")!;
    expect(remote.transport === "http" && remote.headers["Authorization"]).toEqual({ secret: "example_key", prefix: "Bearer " });
    const signin = config.upstreams.find((u) => u.name === "signin")!;
    expect(signin.transport === "http" && signin.oauth).toEqual({ secret: "example_signin" });
    expect(readFileSync(ok.json.configPath, "utf8")).not.toMatch(/stored here as written/);
  });
});
