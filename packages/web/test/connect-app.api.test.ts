import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { parseDocument } from "yaml";
import { ApprovalStore, SecretStore, queryAuditLog, readRegistry, writeRegistry } from "hmcp-core";
import { adoptRevert, backupPath, loadGatewayConfig, readBackup, scopeTargets } from "hmcp-gateway";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { MAX_NAME, MAX_TOOLS_PER_SERVER, provisionalPath, saveProvisional } from "../src/model/provisional-tools.js";
import { notePath } from "../src/model/app-connect-note.js";
import { ownHttpsAddress, plainHttpsEntry } from "../src/routes/connect-app.js";
import { publishSurface, tool, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * "Connect your AI app" in one click: the app's own servers are read, tested
 * and moved behind a toolbox (made for it when there is none), and Undo puts
 * everything back.
 *
 * Every test gets its own HOME, locked-keys file, console list and console,
 * so the real `~/.claude.json`, `~/.claude/`, Claude Desktop folder, `~/.codex`
 * and `~/.hmcp` are never read or written. "Is the app open" is a stub here:
 * no test runs `pgrep`. The servers are the gateway package's mock, started
 * for real.
 */

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "mock-upstream.mjs");
const TOKEN = "test-token-connect-app-abcdefghij";
/* A key-shaped value assembled at run time, so no live-looking literal is committed. */
const KEY = ["ghp", "_", "c".repeat(36)].join("");

let root: string;
let home: string;
let project: string;
let registryPath: string;
let secretsPath: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let runningAsked: string[] = [];
const savedEnv = {
  HOME: process.env["HOME"],
  USERPROFILE: process.env["USERPROFILE"],
  HMCP_SECRETS_FILE: process.env["HMCP_SECRETS_FILE"],
  HMCP_REGISTRY: process.env["HMCP_REGISTRY"]
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-connect-app-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  secretsPath = join(home, ".hmcp", "secrets.json");
  process.env["HMCP_SECRETS_FILE"] = secretsPath;
  delete process.env["HMCP_REGISTRY"];
  registryPath = join(root, "servers.json");
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");
  runningAsked = [];

  const routes = buildRoutes({
    registryPath,
    // A published copy, as an installed console would write (a test runs from a checkout, which an app is never moved to).
    appLaunch: { command: "/opt/tools/bin/npx", args: ["-y", "hmcp-gateway@0.2.4"] },
    home,
    // A path the guard installer accepts; the hook is only written, never run, here.
    guardCliPath: "/opt/hmcp/gateway/dist/cli.js",
    appRunning: async (app) => {
      runningAsked.push(app.id);
      return app.id === "claude-desktop" ? true : null;
    }
  });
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

afterEach(async () => {
  closeStores();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function api(path: string, method = "GET", body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}

const connect = (app: string, extra: Record<string, unknown> = {}) => api("/api/v1/connect/app", "POST", { app, projectDir: project, confirm: true, ...extra });
const undo = (app: string) => api("/api/v1/connect/app/undo", "POST", { app, projectDir: project, confirm: true });
const pathOf = (scope: string) => scopeTargets({ cwd: project, home }).find((t) => t.scope === scope)!.path;

function writeApp(scope: string, raw: unknown): string {
  const path = pathOf(scope);
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  writeFileSync(path, text);
  return text;
}

/** Every file under a folder with its bytes, to show nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p] = readFileSync(p, "base64");
    }
  };
  walk(dir);
  return out;
}

const gateways = () => (existsSync(registryPath) ? readRegistry(registryPath).servers.filter((s) => s.kind === "gateway") : []);
const ruleIds = (auditPath: string) => queryAuditLog(auditPath, { limit: 100 }).records.map((r) => r.rule_id);
const notes = (arg: string) => ({ command: process.execPath, args: [MOCK, arg] });

describe("one click: an app with no toolbox yet", () => {
  it("makes a toolbox, moves what connects, leaves the rest with reasons, and Undo gives it all back", async () => {
    const original = writeApp("claude-desktop", {
      otherSetting: true,
      mcpServers: {
        notes: { ...notes("notes"), env: { NOTES_TOKEN: KEY } },
        fromvar: { ...notes("v"), env: { NOTES_DIR: "${HOME}/notes" } },
        broken: { command: "/nonexistent/hmcp-no-such-command", args: ["--flag"] }
      }
    });

    /* what one click would do: names only, and nothing written */
    const listed = await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`);
    expect(listed.status).toBe(200);
    for (const value of [KEY, MOCK, "hmcp-no-such-command", "--flag"]) expect(listed.text).not.toContain(value);
    expect(listed.json.toolbox).toBeNull();
    expect(listed.json.cloud.map((c: any) => c.label)).toContain("ChatGPT on chatgpt.com");
    const desktop = listed.json.apps.find((a: any) => a.id === "claude-desktop");
    expect(desktop).toMatchObject({ label: "Claude Desktop", scope: "claude-desktop", installed: true, connected: false, running: true, undoable: false });
    expect(Object.fromEntries(desktop.servers.map((s: any) => [s.name, s.auto]))).toEqual({ notes: true, broken: true, fromvar: false });
    expect(desktop.servers.find((s: any) => s.name === "fromvar")).toMatchObject({ kind: "cant-move", scope: "claude-desktop" });
    expect(runningAsked).toContain("claude-desktop");
    expect(gateways()).toEqual([]);

    const res = await connect("claude-desktop");
    expect(res.status).toBe(200);
    for (const value of [KEY, MOCK]) expect(res.text).not.toContain(value);
    expect(res.json).toMatchObject({
      status: "connected",
      toolbox: { id: "main", label: "My toolbox", created: true },
      configPath: pathOf("claude-desktop"),
      alreadyConnected: false,
      guard: null,
      undoable: true
    });
    expect(res.json.imported).toEqual([{ name: "notes", upstream: "notes", tools: expect.any(Number) }]);
    expect(res.json.toolCount).toBe(res.json.imported[0].tools);
    expect(res.json.toolCount).toBeGreaterThan(0);
    expect(Object.fromEntries(res.json.left.map((l: any) => [l.name, l.kind]))).toEqual({ fromvar: "cant-move", broken: "failed" });
    expect(res.json.notRecorded.join(" ")).toMatch(/claude\.ai/);
    expect(res.json.restartHint).toMatch(/Claude Desktop/);
    expect(existsSync(res.json.backupPath)).toBe(true);

    // Only what connected left the app; the toolbox's entry is in, the rest of the file stays.
    const app = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
    expect(Object.keys(app.mcpServers).sort()).toEqual(["broken", "fromvar", "hmcp"]);
    expect(app.otherSetting).toBe(true);

    const [made] = gateways();
    expect(made).toMatchObject({ id: "main", label: "My toolbox" });
    const configPath = made!.config_path;
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["notes"]);
    expect(readFileSync(configPath, "utf8")).not.toContain(KEY);
    expect(new SecretStore(secretsPath).get("notes.notes_token")).toMatchObject({ kind: "value", value: KEY });

    /* its tools are visible straight away, read-only */
    const servers = (await api("/api/v1/servers")).json;
    const row = servers.find((s: any) => s.id === "main");
    expect(row.toolCount).toBeNull();
    expect(row.provisionalToolCount).toBe(res.json.toolCount);
    const protection = (await api("/api/v1/servers/main/protection")).json;
    expect(protection.tools).toEqual([]);
    expect(protection.surface.neverPublished).toBe(true);
    expect(protection.surface.provisional.map((t: any) => t.name)).toContain("notes__get_note");
    for (const t of protection.surface.provisional) expect(t.upstream).toBe("notes");

    // The test's list is never trusted for a switch or a rule.
    const off = await api("/api/v1/servers/main/tools/notes__get_note/exposure", "PUT", { disabled: true });
    expect(off.status).toBe(422);
    const rule = await api("/api/v1/servers/main/policy/tool-rule", "POST", { tool: "notes__get_note", decision: "approve" });
    expect(rule.status).toBe(422);

    /* after a reload, the card still offers one-click Undo, and says how careful its toolbox is */
    const relisted = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "claude-desktop");
    expect(relisted).toMatchObject({ connected: true, undoable: true, toolbox: { id: "main", mode: "watching" } });

    /* every step is in the toolbox's activity log */
    expect(ruleIds(row.auditPath)).toEqual(expect.arrayContaining(["connect.create", "connect.attach", "connect.import", "connect.app"]));

    /* undo */
    const back = await undo("claude-desktop");
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ restored: ["notes"], toolboxDeleted: true, disconnected: true, keysDeleted: ["notes.notes_token"] });
    expect(readFileSync(pathOf("claude-desktop"), "utf8")).toBe(original);
    expect(gateways()).toEqual([]);
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(join(dirname(configPath), "policy.yaml"))).toBe(false);
    expect(new SecretStore(secretsPath).get("notes.notes_token")).toBeUndefined();
    expect(existsSync(provisionalPath(registryPath, "main"))).toBe(false);
    expect(ruleIds(row.auditPath)).toContain("connect.app.undo");

    // Nothing is left to undo, and the card no longer offers it.
    expect((await undo("claude-desktop")).status).toBe(422);
    const after = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "claude-desktop");
    expect(after).toMatchObject({ connected: false, undoable: false });
  }, 60_000);

  it("writes nothing and says so when no server connects", async () => {
    writeApp("cursor-user", { mcpServers: { broken: { command: "/nonexistent/hmcp-no-such-command" } } });
    const homeBefore = snapshot(home);
    const res = await connect("cursor");
    expect(res.status).toBe(200);
    expect(res.json.status).toBe("needs-server");
    expect(res.json.left).toEqual([{ name: "broken", kind: "failed", why: expect.any(String) }]);
    expect(snapshot(home)).toEqual(homeBefore);
    expect(existsSync(registryPath)).toBe(false);
  }, 60_000);

  it("writes nothing for an app with no servers at all", async () => {
    writeApp("cursor-user", { mcpServers: {} });
    const homeBefore = snapshot(home);
    const res = await connect("cursor");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ status: "needs-server", app: "cursor", left: [] });
    expect(snapshot(home)).toEqual(homeBefore);
    expect(existsSync(registryPath)).toBe(false);
  });

  it("leaves a server on this computer for a person's OK, and makes no toolbox for it alone", async () => {
    const text = writeApp("cursor-user", { mcpServers: { local: { type: "http", url: "http://127.0.0.1:9/mcp" } } });
    const res = await connect("cursor");
    expect(res.status).toBe(200);
    expect(res.json.status).toBe("needs-server");
    expect(res.json.left).toEqual([{ name: "local", kind: "needs-ok", why: expect.stringMatching(/OK/) }]);
    expect(res.text).not.toContain("127.0.0.1:9");
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(text);
    expect(gateways()).toEqual([]);
  }, 60_000);

  it("refuses a body it doesn't understand, and the guard for any app but Claude Code", async () => {
    expect((await api("/api/v1/connect/app", "POST", { app: "claude-desktop" })).status).toBe(400);
    expect((await api("/api/v1/connect/app", "POST", { app: "nope", confirm: true })).status).toBe(400);
    expect((await connect("claude-desktop", { name: "Not A Name" })).status).toBe(400);
    expect((await connect("claude-desktop", { label: "x".repeat(201) })).status).toBe(400);
    expect((await connect("claude-desktop", { extra: 1 })).status).toBe(400);
    const guard = await connect("claude-desktop", { guard: true });
    expect(guard.status).toBe(422);
    expect(gateways()).toEqual([]);
  });
});

describe("one click: again, and with a second app", () => {
  it("is idempotent, takes out a copy the app wrote back, and dedupes a second app's same server", async () => {
    const original = writeApp("claude-desktop", { mcpServers: { notes: notes("notes") } });
    const first = await connect("claude-desktop", { name: "work", label: "Work tools" });
    expect(first.status).toBe(200);
    expect(first.json.toolbox).toEqual({ id: "work", label: "Work tools", created: true });
    const configPath = gateways()[0]!.config_path;
    const connectedText = readFileSync(pathOf("claude-desktop"), "utf8");

    /* the same click again changes nothing */
    const again = await connect("claude-desktop");
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ status: "connected", alreadyConnected: true, imported: [], takenOut: [], toolbox: { id: "work", created: false } });
    expect(readFileSync(pathOf("claude-desktop"), "utf8")).toBe(connectedText);
    expect(gateways()).toHaveLength(1);

    /* Claude Desktop, left open, wrote its old list back: the copy is taken out again */
    const written = JSON.parse(connectedText);
    written.mcpServers.notes = notes("notes");
    writeFileSync(pathOf("claude-desktop"), `${JSON.stringify(written, null, 2)}\n`);
    const tidy = await connect("claude-desktop");
    expect(tidy.status).toBe(200);
    expect(tidy.json.takenOut).toEqual([{ name: "notes", upstream: "notes" }]);
    expect(Object.keys(JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8")).mcpServers)).toEqual(["hmcp"]);
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["notes"]);

    /* a second app with the same server goes into the same toolbox, with no second copy */
    const cursorText = writeApp("cursor-user", { mcpServers: { notes: notes("notes") } });
    const second = await connect("cursor");
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ toolbox: { id: "work", created: false }, imported: [], takenOut: [{ name: "notes", upstream: "notes" }] });
    expect(second.json.otherApps).toContain("Claude Desktop");
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["notes"]);
    expect(Object.keys(JSON.parse(readFileSync(pathOf("cursor-user"), "utf8")).mcpServers)).toEqual(["hmcp"]);

    /* the first app undone while the second still runs the toolbox: the toolbox stays */
    const firstBack = await undo("claude-desktop");
    expect(firstBack.status).toBe(200);
    expect(firstBack.json).toMatchObject({ toolboxDeleted: false, disconnected: true, removed: [] });
    expect(firstBack.json.note).toMatch(/Cursor/);
    expect(JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"))).toEqual(JSON.parse(original));
    expect(gateways().map((g) => g.id)).toEqual(["work"]);
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["notes"]);

    /* the second app undone: it gets its copy back; the toolbox, not made for it, stays */
    const secondBack = await undo("cursor");
    expect(secondBack.status).toBe(200);
    expect(secondBack.json).toMatchObject({ toolboxDeleted: false, disconnected: true });
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(cursorText);
    expect(gateways().map((g) => g.id)).toEqual(["work"]);
  }, 90_000);

  it("into a toolbox that was already there only once it is chosen, and Undo takes out only what it brought in", async () => {
    const made = await api("/api/v1/gateways", "POST", { name: "mine", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    expect(made.status).toBe(200);
    const original = writeApp("cursor-user", { mcpServers: { two: notes("two") } });

    /* the page is told which toolbox, and what is already in it */
    const listed = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json;
    expect(listed.toolbox).toEqual({ id: "mine", label: "mine", servers: ["base"] });
    expect(listed.apps.find((a: any) => a.id === "cursor").toolbox).toEqual({ id: "mine", label: "mine", servers: ["base"], needsConfirm: true, mode: "watching" });

    /* not chosen, or another one named: refused, and nothing written */
    const homeBefore = snapshot(home);
    const registryBefore = readFileSync(registryPath, "utf8");
    const unchosen = await connect("cursor");
    expect(unchosen.status).toBe(409);
    expect(unchosen.json.error.message).toMatch(/already has servers of its own \(base\)/);
    expect(unchosen.json.error.detail).toEqual({ needs: "toolbox", toolbox: { id: "mine", label: "mine", servers: ["base"] } });
    expect((await connect("cursor", { toolbox: "other" })).status).toBe(409);
    expect(snapshot(home)).toEqual(homeBefore);
    expect(readFileSync(registryPath, "utf8")).toBe(registryBefore);

    const res = await connect("cursor", { toolbox: "mine" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ toolbox: { id: "mine", created: false }, imported: [{ name: "two", upstream: "two" }] });
    expect(loadGatewayConfig(made.json.configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "two"]);
    const auditPath = (await api("/api/v1/servers")).json.find((s: any) => s.id === "mine").auditPath;
    expect(ruleIds(auditPath)).toEqual(expect.arrayContaining(["connect.attach", "connect.import", "connect.app"]));

    const back = await undo("cursor");
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ toolboxDeleted: false, removed: ["two"], disconnected: true });
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(original);
    expect(loadGatewayConfig(made.json.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect(gateways().map((g) => g.id)).toEqual(["mine"]);
  }, 60_000);

  it("a server on this computer stays in the app for a person's OK, and the toolbox's policy is not changed", async () => {
    const made = await api("/api/v1/gateways", "POST", { name: "mine", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    const policyPath = join(dirname(made.json.configPath), "policy.yaml");
    const policyBefore = readFileSync(policyPath, "utf8");
    writeApp("cursor-user", { mcpServers: { local: { type: "http", url: "http://127.0.0.1:9/mcp" }, two: notes("two") } });
    const res = await connect("cursor", { toolbox: "mine" });
    expect(res.status).toBe(200);
    expect(res.json.imported.map((i: any) => i.name)).toEqual(["two"]);
    expect(res.json.left).toEqual([{ name: "local", kind: "needs-ok", why: expect.any(String) }]);
    expect(readFileSync(policyPath, "utf8")).toBe(policyBefore);
    expect(Object.keys(JSON.parse(readFileSync(pathOf("cursor-user"), "utf8")).mcpServers).sort()).toEqual(["hmcp", "local"]);
  }, 60_000);
});

describe("one click: an app that starts an older copy of the toolbox", () => {
  it("says so before the click, the click updates only its entry, and Undo still gives the app back as it was", async () => {
    const original = writeApp("claude-desktop", { otherSetting: true, mcpServers: { notes: notes("notes") } });
    const first = await connect("claude-desktop");
    expect(first.status).toBe(200);
    const configPath = gateways()[0]!.config_path;
    const auditPath = (await api("/api/v1/servers")).json.find((s: any) => s.id === first.json.toolbox.id).auditPath;
    const card = async () => (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "claude-desktop");
    expect(await card()).toMatchObject({ connected: true, outdated: null });

    // As an older release would have left it: the same entry, pinned to another version.
    const connected = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
    const older = structuredClone(connected);
    older.mcpServers.hmcp.command = "npx";
    older.mcpServers.hmcp.args = ["-y", "hmcp-gateway@0.0.1", "serve", "-c", configPath];
    const olderText = `${JSON.stringify(older, null, 2)}\n`;
    writeFileSync(pathOf("claude-desktop"), olderText);

    /* before the click: said, and nothing written */
    const outdated = (await card()).outdated;
    expect(outdated).toEqual({ runs: "toolbox 0.0.1", current: "toolbox 0.2.4" });
    expect(readFileSync(pathOf("claude-desktop"), "utf8")).toBe(olderText);

    /* the click: only the entry's command and arguments before `serve` change */
    const again = await connect("claude-desktop");
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ status: "connected", alreadyConnected: true, refreshed: { from: "toolbox 0.0.1", to: outdated.current } });
    const now = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
    expect(now.mcpServers.hmcp.command).toBe(connected.mcpServers.hmcp.command);
    expect(now.mcpServers.hmcp.args).toEqual(connected.mcpServers.hmcp.args);
    expect({ ...now, mcpServers: { ...now.mcpServers, hmcp: null } }).toEqual({ ...older, mcpServers: { ...older.mcpServers, hmcp: null } });
    expect(ruleIds(auditPath)).toContain("connect.refresh");
    expect(await card()).toMatchObject({ connected: true, outdated: null });

    /* Undo: the app as it was before the first click */
    const back = await undo("claude-desktop");
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ disconnected: true });
    expect(JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"))).toEqual(JSON.parse(original));
  }, 90_000);

  it("doesn't repeat, on every click, that an entry a person changed was left as it is", async () => {
    writeApp("claude-desktop", { mcpServers: { notes: notes("notes") } });
    expect((await connect("claude-desktop")).status).toBe(200);
    const configPath = gateways()[0]!.config_path;
    const raw = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
    raw.mcpServers.hmcp.command = "/usr/bin/env";
    raw.mcpServers.hmcp.args = ["my-wrapper", "serve", "-c", configPath];
    const mine = `${JSON.stringify(raw, null, 2)}\n`;
    writeFileSync(pathOf("claude-desktop"), mine);
    const listed = await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`);
    expect(listed.json.apps.find((a: any) => a.id === "claude-desktop").outdated).toBeNull();
    const again = await connect("claude-desktop");
    expect(again.status).toBe(200);
    expect(again.json.refreshed).toBeNull();
    expect(again.json.warning ?? "").not.toMatch(/left as it is/);
    expect(readFileSync(pathOf("claude-desktop"), "utf8")).toBe(mine);
  }, 90_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an update that can't be written is a warning, and the click still goes through",
    async () => {
      writeApp("claude-desktop", { mcpServers: { notes: notes("notes") } });
      expect((await connect("claude-desktop")).status).toBe(200);
      const configPath = gateways()[0]!.config_path;
      const raw = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
      raw.mcpServers.hmcp.command = "npx";
      raw.mcpServers.hmcp.args = ["-y", "hmcp-gateway@0.0.1", "serve", "-c", configPath];
      const olderText = `${JSON.stringify(raw, null, 2)}\n`;
      writeFileSync(pathOf("claude-desktop"), olderText);
      // The app's folder can't be written: the update fails part-way through writing.
      chmodSync(dirname(pathOf("claude-desktop")), 0o555);
      try {
        const again = await connect("claude-desktop");
        expect(again.status).toBe(200);
        expect(again.json).toMatchObject({ status: "connected", alreadyConnected: true, refreshed: null });
        expect(again.json.warning).toMatch(/Claude Desktop still starts the copy of your toolbox it started before, because updating it failed/);
        expect(readFileSync(pathOf("claude-desktop"), "utf8")).toBe(olderText);
      } finally {
        chmodSync(dirname(pathOf("claude-desktop")), 0o755);
      }
    },
    90_000
  );
});

describe("one click: Claude Code", () => {
  it("moves its all-projects servers only, and the guard it turns on goes with Undo", async () => {
    const claudeJson = writeApp("user", {
      numStartups: 3,
      mcpServers: { everywhere: notes("everywhere") },
      projects: { [project]: { mcpServers: { onlyhere: notes("onlyhere") } } }
    });
    const mcpJson = writeApp("project", { mcpServers: { shared: notes("shared") } });
    mkdirSync(join(home, ".claude"), { recursive: true });
    const settingsPath = join(home, ".claude", "settings.json");

    const listed = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "claude-code");
    expect(Object.fromEntries(listed.servers.map((s: any) => [s.name, [s.scope, s.auto]]))).toEqual({
      everywhere: ["user", true],
      onlyhere: ["local", false],
      shared: ["project", false]
    });

    const res = await connect("claude-code", { guard: true });
    expect(res.status).toBe(200);
    expect(res.json.imported.map((i: any) => i.name)).toEqual(["everywhere"]);
    expect(Object.fromEntries(res.json.left.map((l: any) => [l.name, l.kind]))).toEqual({ onlyhere: "project-only", shared: "project-only" });
    expect(res.json.guard).toEqual({ settingsPath });
    expect(res.json.notRecorded.join(" ")).not.toMatch(/turn on recording Claude Code's own actions/);
    const after = JSON.parse(readFileSync(pathOf("user"), "utf8"));
    expect(Object.keys(after.mcpServers)).toEqual(["hmcp"]);
    expect(after.projects[project].mcpServers).toEqual({ onlyhere: notes("onlyhere") });
    expect(readFileSync(pathOf("project"), "utf8")).toBe(mcpJson);
    const hooks = JSON.parse(readFileSync(settingsPath, "utf8")).hooks;
    expect(JSON.stringify(hooks)).toContain(gateways()[0]!.config_path);

    const back = await undo("claude-code");
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ guardRemoved: true, toolboxDeleted: true, restored: ["everywhere"] });
    expect(readFileSync(pathOf("user"), "utf8")).toBe(claudeJson);
    expect(existsSync(settingsPath) ? JSON.stringify(JSON.parse(readFileSync(settingsPath, "utf8"))) : "").not.toContain("hmcp");
    expect(gateways()).toEqual([]);
  }, 60_000);

  it("without the guard, says Claude Code's own tools are not recorded", async () => {
    writeApp("user", { mcpServers: { everywhere: notes("everywhere") } });
    const res = await connect("claude-code");
    expect(res.status).toBe(200);
    expect(res.json.guard).toBeNull();
    expect(res.json.notRecorded.join(" ")).toMatch(/turn on recording Claude Code's own actions/);
    // The page's words, not the code's.
    expect(res.json.notRecorded.join(" ")).not.toMatch(/\b(guard|HTTPS|shell|terminal)\b/);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  }, 60_000);
});

describe("the tools a test saw", () => {
  it("are shown until the toolbox is live, and dropped for a server changed since", async () => {
    writeApp("cursor-user", { mcpServers: { notes: notes("notes"), more: notes("more") } });
    const res = await connect("cursor");
    expect(res.status).toBe(200);
    const row = () => api("/api/v1/servers").then((r) => r.json.find((s: any) => s.id === "main"));
    const both = (await row()).provisionalToolCount;
    expect(both).toBeGreaterThan(0);
    expect(existsSync(provisionalPath(registryPath, "main"))).toBe(true);
    expect((statSync(provisionalPath(registryPath, "main")).mode & 0o777).toString(8)).toBe("600");

    /* a server changed in gateway.yaml since its test: its list goes */
    const configPath = gateways()[0]!.config_path;
    const doc = parseDocument(readFileSync(configPath, "utf8"));
    const at = (doc.toJS() as { upstreams: { name: string }[] }).upstreams.findIndex((u) => u.name === "more");
    doc.addIn(["upstreams", at, "args"], "changed");
    writeFileSync(configPath, doc.toString());
    expect(loadGatewayConfig(configPath).config.upstreams.find((u) => u.name === "more")).toMatchObject({ args: [MOCK, "more", "changed"] });
    const one = await row();
    expect(one.provisionalToolCount).toBe(both / 2);

    /* live: only the published list counts */
    const fixture = { storePath: one.storePath, component: one.component, configPath } as GatewayFixture;
    publishSurface(fixture, [tool("notes__get_note")]);
    const live = await row();
    expect(live.surfaceLive).toBe(true);
    expect(live.toolCount).toBe(1);
    expect(live.provisionalToolCount).toBe(0);
    expect((await api("/api/v1/servers/main/protection")).json.surface.provisional).toEqual([]);
  }, 60_000);
});

describe("which loosening a click may carry", () => {
  const http = (url: string) => ({ name: "x", transport: "http", url, headers: {}, credential_passthrough: { enabled: false } }) as any;
  it("is only the server's own HTTPS address and the POST it needs", () => {
    expect(ownHttpsAddress("Your toolbox may connect to api.example.com", http("https://api.example.com/mcp"))).toBe(true);
    expect(ownHttpsAddress("Your toolbox may connect to api.example.com:8443", http("https://api.example.com:8443/mcp"))).toBe(true);
    expect(ownHttpsAddress("Your toolbox may send POST requests", http("https://api.example.com/mcp"))).toBe(true);
    expect(ownHttpsAddress("Your toolbox may connect to other.example.com", http("https://api.example.com/mcp"))).toBe(false);
    expect(ownHttpsAddress("Your toolbox may connect to api.example.com", http("http://api.example.com/mcp"))).toBe(false);
    expect(ownHttpsAddress("Your toolbox may send POST requests", http("http://127.0.0.1:9/mcp"))).toBe(false);
    expect(ownHttpsAddress("Your toolbox may connect to localhost", http("https://localhost/mcp"))).toBe(false);
    expect(ownHttpsAddress('"x" is given HOME from the gateway\'s environment', http("https://api.example.com/mcp"))).toBe(false);
    expect(ownHttpsAddress("Your toolbox may connect to api.example.com", { name: "x", transport: "stdio", command: "node", args: [] } as any)).toBe(false);
  });
});

describe("plain HTTPS hosts only", () => {
  const http = (url: string) => ({ name: "x", transport: "http", url, headers: {}, credential_passthrough: { enabled: false } }) as any;
  it("refuses wildcards, odd hosts, bare addresses, local names and other protocols", () => {
    for (const url of [
      "https://*.vercel.app/mcp",
      "https://%2a.example.com/mcp",
      "https://a?b.example.com/mcp",
      "https://93.184.216.34/mcp",
      "https://[2001:db8::1]/mcp",
      "https://localhost/mcp",
      "https://api.localhost/mcp",
      "https://printer.local/mcp",
      "https://intranet/mcp",
      "wss://api.example.com/mcp",
      "ftp://api.example.com/mcp",
      "http://api.example.com/mcp"
    ]) {
      expect([url, plainHttpsEntry(http(url))]).toEqual([url, null]);
      expect([url, ownHttpsAddress("Your toolbox may send POST requests", http(url))]).toEqual([url, false]);
    }
    // A name the app's settings put on the local network is not public, whatever it looks like.
    expect(plainHttpsEntry(http("https://api.example.com/mcp"), true)).toBeNull();
    expect(ownHttpsAddress("Your toolbox may connect to api.example.com", http("https://api.example.com/mcp"), { needsLocalHttp: true })).toBe(false);
  });

  it("takes a plain name in any case, with its port", () => {
    expect(plainHttpsEntry(http("https://API.Example.com/mcp"))).toBe("api.example.com");
    expect(ownHttpsAddress("Your toolbox may connect to api.example.com", http("https://API.Example.com/mcp"))).toBe(true);
    expect(plainHttpsEntry(http("https://mcp.example.co.uk:8443/x"))).toBe("mcp.example.co.uk:8443");
  });

  it("end to end: a wildcard address waits for an OK, a plain one is tried on the click", async () => {
    writeApp("cursor-user", {
      mcpServers: {
        star: { type: "http", url: "https://*.vercel.app/mcp" },
        coded: { type: "http", url: "https://%2a.example.com/mcp" },
        plain: { type: "http", url: "https://hmcp-plain.invalid/mcp" },
        open: { type: "http", url: "http://hmcp-open.invalid/mcp" },
        notes: notes("notes")
      }
    });
    const preview = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "cursor");
    const planned = Object.fromEntries(preview.servers.map((s: any) => [s.name, s.auto ? "auto" : s.kind]));
    expect(planned).toEqual({ star: "needs-ok", coded: "needs-ok", plain: "auto", open: "needs-ok", notes: "auto" });

    const res = await connect("cursor");
    expect(res.status).toBe(200);
    // What the click decided is what the page said, apart from the test the plain one then failed.
    expect(Object.fromEntries(res.json.left.map((l: any) => [l.name, l.kind]))).toEqual({ star: "needs-ok", coded: "needs-ok", open: "needs-ok", plain: "failed" });
    expect(res.json.imported.map((i: any) => i.name)).toEqual(["notes"]);
    expect(res.json.allowedHosts).toEqual([]);
    const allow = (parseDocument(readFileSync(join(dirname(gateways()[0]!.config_path), "policy.yaml"), "utf8")).toJS() as any).egress?.allow ?? [];
    expect(allow.filter((h: string) => h.includes("*") || h.includes("hmcp-open.invalid") || h.includes("hmcp-plain.invalid"))).toEqual([]);
  }, 60_000);
});

describe("which toolbox, and only one the person chose", () => {
  it("a one-click toolbox someone added a server to by hand must be chosen again", async () => {
    writeApp("claude-desktop", { mcpServers: { notes: notes("notes") } });
    expect((await connect("claude-desktop")).status).toBe(200);
    const configPath = gateways()[0]!.config_path;
    // Cursor has the very same server, so connecting it hands it nothing new.
    writeApp("cursor-user", { mcpServers: { notes: notes("notes") } });
    let cursor = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "cursor");
    expect(cursor.toolbox).toMatchObject({ id: "main", servers: ["notes"], needsConfirm: false });

    const doc = parseDocument(readFileSync(configPath, "utf8"));
    doc.addIn(["upstreams"], doc.createNode({ name: "byhand", transport: "stdio", ...notes("byhand") }));
    writeFileSync(configPath, doc.toString());
    cursor = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "cursor");
    expect(cursor.toolbox).toMatchObject({ id: "main", servers: ["notes", "byhand"], needsConfirm: true });
    const refused = await connect("cursor");
    expect(refused.status).toBe(409);
    expect(refused.json.error.detail.toolbox.servers).toEqual(["notes", "byhand"]);
    expect((await connect("cursor", { toolbox: "main" })).status).toBe(200);
  }, 60_000);
});

describe("Undo and the guard", () => {
  it("leaves on a guard that now checks another toolbox", async () => {
    writeApp("user", { mcpServers: { everywhere: notes("everywhere") } });
    const res = await connect("claude-code", { guard: true });
    expect(res.status).toBe(200);
    const other = await api("/api/v1/gateways", "POST", { name: "other", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    expect(other.status).toBe(200);
    // The person points the guard at their other toolbox on its own page.
    const repoint = await api("/api/v1/guard/claude-code", "POST", { scope: "user", serverId: "other", install: true, confirm: true });
    expect(repoint.status).toBe(200);
    const settingsPath = join(home, ".claude", "settings.json");

    const back = await undo("claude-code");
    expect(back.status).toBe(200);
    expect(back.json.guardRemoved).toBe(false);
    expect(back.json.note).toMatch(/another toolbox, so that was left on/);
    expect(readFileSync(settingsPath, "utf8")).toContain(other.json.configPath);
  }, 60_000);
});

describe("old notes", () => {
  it("go with Undo connection, and a note that no longer matches is not believed", async () => {
    const original = writeApp("cursor-user", { mcpServers: { two: notes("two") } });
    expect((await connect("cursor")).status).toBe(200);
    const note = readFileSync(notePath(registryPath, "cursor"), "utf8");
    expect(JSON.parse(note).created_toolbox.id).toBe("main");

    // Undo connection on the Connections page: the note goes with the connection.
    expect((await api("/api/v1/connect/revert", "POST", { scope: "cursor-user", projectDir: project, purge: false, confirm: true })).status).toBe(200);
    expect(existsSync(notePath(registryPath, "cursor"))).toBe(false);
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(original);

    // The toolbox kept its copy, so it is no longer one-click's to reuse unasked.
    expect((await connect("cursor")).status).toBe(409);
    // An old note left behind (say, by an older build) is ignored, and nothing is carried from it.
    writeFileSync(notePath(registryPath, "cursor"), note);
    const again = await connect("cursor", { toolbox: "main" });
    expect(again.status).toBe(200);
    expect(again.json.alreadyConnected).toBe(false);
    const fresh = JSON.parse(readFileSync(notePath(registryPath, "cursor"), "utf8"));
    expect(fresh.created_toolbox).toBeNull();
    expect(fresh.backup.created_at).not.toBe(JSON.parse(note).backup.created_at);

    // So Undo gives the app its server back, and keeps the toolbox this click didn't make.
    const back = await undo("cursor");
    expect(back.status).toBe(200);
    expect(back.json.toolboxDeleted).toBe(false);
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(original);
    expect(gateways().map((g) => g.id)).toEqual(["main"]);
  }, 60_000);

  it("go when the toolbox is removed, and lose their guard when it is turned off on its own page", async () => {
    writeApp("user", { mcpServers: { everywhere: notes("everywhere") } });
    expect((await connect("claude-code", { guard: true })).status).toBe(200);
    expect(JSON.parse(readFileSync(notePath(registryPath, "claude-code"), "utf8")).guard).not.toBeNull();
    expect((await api("/api/v1/guard/claude-code", "POST", { scope: "user", install: false, confirm: true })).status).toBe(200);
    expect(JSON.parse(readFileSync(notePath(registryPath, "claude-code"), "utf8")).guard).toBeNull();
    expect((await api("/api/v1/servers/main", "DELETE")).status).toBe(200);
    expect(existsSync(notePath(registryPath, "claude-code"))).toBe(false);
  }, 60_000);
});

describe("Undo keeps a toolbox it can't be sure is only its own", () => {
  it("when policy.yaml changed since it was made", async () => {
    const original = writeApp("cursor-user", { mcpServers: { two: notes("two") } });
    expect((await connect("cursor")).status).toBe(200);
    const policyPath = join(dirname(gateways()[0]!.config_path), "policy.yaml");
    appendFileSync(policyPath, "\n# a rule I am about to write\n");
    const back = await undo("cursor");
    expect(back.status).toBe(200);
    expect(back.json.toolboxDeleted).toBe(false);
    expect(back.json.note).toMatch(/changed since it was made/);
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(original);
    expect(existsSync(policyPath)).toBe(true);
  }, 60_000);

  it("when its note names files that aren't the toolbox's own", async () => {
    writeApp("cursor-user", { mcpServers: { two: notes("two") } });
    expect((await connect("cursor")).status).toBe(200);
    const victim = join(home, "keep-me.txt");
    writeFileSync(victim, "mine");
    const note = JSON.parse(readFileSync(notePath(registryPath, "cursor"), "utf8"));
    note.created_toolbox.files.push(victim);
    writeFileSync(notePath(registryPath, "cursor"), JSON.stringify(note));
    const back = await undo("cursor");
    expect(back.status).toBe(200);
    expect(back.json.toolboxDeleted).toBe(false);
    expect(back.json.note).toMatch(/doesn't match this toolbox's own files/);
    expect(readFileSync(victim, "utf8")).toBe("mine");
    expect(existsSync(gateways()[0]!.config_path)).toBe(true);
  }, 60_000);

  it("when its note puts the toolbox outside the console's toolbox folder", async () => {
    writeApp("cursor-user", { mcpServers: { two: notes("two") } });
    expect((await connect("cursor")).status).toBe(200);
    const note = JSON.parse(readFileSync(notePath(registryPath, "cursor"), "utf8"));
    note.created_toolbox.dir = home;
    writeFileSync(notePath(registryPath, "cursor"), JSON.stringify(note));
    const back = await undo("cursor");
    expect(back.json.toolboxDeleted).toBe(false);
    expect(existsSync(gateways()[0]!.config_path)).toBe(true);
  }, 60_000);
});

describe("Undo takes back only this click", () => {
  it("leaves a server brought in by hand earlier, and its own Undo", async () => {
    const made = await api("/api/v1/gateways", "POST", { name: "mine", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    writeApp("cursor-user", { mcpServers: { byhand: notes("byhand"), two: notes("two") } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: "mine", scope: "cursor-user", projectDir: project })).status).toBe(200);
    const manual = await api("/api/v1/connect/import", "POST", { scope: "cursor-user", projectDir: project, names: ["byhand"], extensions: [], confirm: true });
    expect(manual.status).toBe(200);

    // Already connected to it, so no choosing: the one-click brings in the rest.
    const res = await connect("cursor");
    expect(res.status).toBe(200);
    expect(res.json.imported.map((i: any) => i.name)).toEqual(["two"]);
    expect(loadGatewayConfig(made.json.configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "byhand", "two"]);

    const back = await undo("cursor");
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ removed: ["two"], restored: ["two"], disconnected: false, toolboxDeleted: false });
    expect(loadGatewayConfig(made.json.configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "byhand"]);
    const app = JSON.parse(readFileSync(pathOf("cursor-user"), "utf8"));
    expect(Object.keys(app.mcpServers).sort()).toEqual(["hmcp", "two"]);
    // The earlier "Bring in servers" still has its own Undo.
    const client = (await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`)).json.clients.find((c: any) => c.scope === "cursor-user");
    expect(client.canUndoImport).toBe(true);
    expect(client.imported.map((i: any) => i.name)).toEqual(["byhand"]);
  }, 60_000);
});

describe("a refusal after connecting", () => {
  // Locking a folder does not stop root, so the failed disconnect can't be made there.
  it.skipIf(process.getuid?.() === 0)("says so when the app could not be disconnected again", async () => {
    const made = await api("/api/v1/gateways", "POST", { name: "mine", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    const appDir = dirname(pathOf("cursor-user"));
    const toucher = join(root, "toucher.mjs");
    // While it is tested, it changes the toolbox (so bringing it in is refused) and locks the app's folder (so disconnecting fails).
    writeFileSync(
      toucher,
      `import { appendFileSync, chmodSync } from "node:fs";\nappendFileSync(process.env.TOUCH_FILE, "\\n# changed while testing\\n");\n` +
        `chmodSync(process.env.LOCK_FILE, 0o444);\nchmodSync(process.env.LOCK_DIR, 0o555);\nawait import(${JSON.stringify(pathToFileURL(MOCK).href)});\n`
    );
    writeApp("cursor-user", {
      mcpServers: { toucher: { command: process.execPath, args: [toucher], env: { TOUCH_FILE: made.json.configPath, LOCK_DIR: appDir, LOCK_FILE: pathOf("cursor-user") } } }
    });
    try {
      const res = await connect("cursor", { toolbox: "mine" });
      expect(res.status).toBe(409);
      expect(res.json.error.message).toMatch(/still connected to the toolbox/);
      expect(res.json.error.message).not.toMatch(/nothing was changed/i);
    } finally {
      chmodSync(appDir, 0o755);
      chmodSync(pathOf("cursor-user"), 0o644);
    }
  }, 60_000);
});

describe("the tools a test saw, against a published list", () => {
  it("are shown over an older list the toolbox published, and not over a newer one", async () => {
    writeApp("cursor-user", { mcpServers: { notes: notes("notes") } });
    expect((await connect("cursor")).status).toBe(200);
    const row = () => api("/api/v1/servers").then((r) => r.json.find((s: any) => s.id === "main"));
    const first = await row();
    const count = first.provisionalToolCount;
    expect(count).toBeGreaterThan(0);
    const store = new ApprovalStore(first.storePath);
    try {
      // Published a day before the test, by a process long gone.
      store.publishInventory(first.component, 999_991, [tool("notes__get_note")], Date.now() - 86_400_000);
      expect((await row()).provisionalToolCount).toBe(count);
      // Published after it: that list says more than the test, even though nothing runs it now.
      store.publishInventory(first.component, 999_991, [tool("notes__get_note")], Date.now() + 1_000);
      expect((await row()).provisionalToolCount).toBe(0);
    } finally {
      store.close();
    }
  }, 60_000);

  it("keep names and lists bounded", () => {
    const many = Array.from({ length: MAX_TOOLS_PER_SERVER + 50 }, (_, i) => ({
      name: `t${i}`,
      exposedName: `big__t${i}`,
      description: "",
      effect: "read" as const,
      verdict: "run" as const
    }));
    const long = { name: "x", exposedName: `big__${"x".repeat(MAX_NAME)}`, description: "", effect: "read" as const, verdict: "run" as const };
    saveProvisional(registryPath, "main", [{ upstream: "big", digest: "d", tools: [long, ...many] }]);
    const saved = JSON.parse(readFileSync(provisionalPath(registryPath, "main"), "utf8"));
    expect(saved.upstreams[0].tools).toHaveLength(MAX_TOOLS_PER_SERVER);
    expect(saved.upstreams[0].tools.every((t: any) => t.name.length <= MAX_NAME)).toBe(true);
  });
});

describe("the preview says what the click decides", () => {
  it("for a toolbox whose protection can't be loosened from the console", async () => {
    const made = await api("/api/v1/gateways", "POST", { name: "mine", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    const doc = parseDocument(readFileSync(made.json.configPath, "utf8"));
    doc.set("policy_overrides", false);
    writeFileSync(made.json.configPath, doc.toString());
    writeApp("cursor-user", { mcpServers: { remote: { type: "http", url: "https://hmcp-remote.invalid/mcp" }, two: notes("two") } });

    const preview = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "cursor");
    expect(Object.fromEntries(preview.servers.map((s: any) => [s.name, s.auto ? "auto" : s.kind]))).toEqual({ remote: "needs-ok", two: "auto" });
    const res = await connect("cursor", { toolbox: "mine" });
    expect(res.status).toBe(200);
    expect(res.json.left).toEqual([{ name: "remote", kind: "needs-ok", why: expect.stringMatching(/doesn't allow from the console/) }]);
    expect(res.json.imported.map((i: any) => i.name)).toEqual(["two"]);
  }, 60_000);
});

describe("a one-click toolbox holding another app's servers", () => {
  it("must be chosen before a second app is connected to it", async () => {
    writeApp("claude-desktop", { mcpServers: { github: { ...notes("github"), env: { GITHUB_TOKEN: KEY } } } });
    const first = await connect("claude-desktop");
    expect(first.status).toBe(200);
    expect(first.json.toolbox).toMatchObject({ id: "main", created: true });

    writeApp("cursor-user", { mcpServers: { two: notes("two") } });
    const cursor = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "cursor");
    expect(cursor.toolbox).toMatchObject({ id: "main", servers: ["github"], needsConfirm: true });

    const homeBefore = snapshot(home);
    const registryBefore = readFileSync(registryPath, "utf8");
    const refused = await connect("cursor");
    expect(refused.status).toBe(409);
    expect(refused.json.error.detail).toMatchObject({ needs: "toolbox", toolbox: { id: "main", servers: ["github"] } });
    expect(refused.text).not.toContain(KEY);
    expect(snapshot(home)).toEqual(homeBefore);
    expect(readFileSync(registryPath, "utf8")).toBe(registryBefore);

    const chosen = await connect("cursor", { toolbox: "main" });
    expect(chosen.status).toBe(200);
    expect(chosen.json.imported.map((i: any) => i.name)).toEqual(["two"]);
  }, 60_000);

  it("a note left by a connection undone at a terminal never counts", async () => {
    writeApp("claude-desktop", { mcpServers: { notes: notes("notes") } });
    expect((await connect("claude-desktop")).status).toBe(200);
    // `adopt --revert` at a terminal: the connection goes, and the one-click note is left behind.
    await adoptRevert({ scope: "claude-desktop", cwd: project, home, registry: registryPath });
    expect(existsSync(notePath(registryPath, "claude-desktop"))).toBe(true);
    writeApp("cursor-user", { mcpServers: { notes: notes("notes") } });
    expect((await connect("cursor")).status).toBe(409);
  }, 60_000);
});

describe("a toolbox that already reaches the local network", () => {
  it("takes no new address on a click, and the preview says so too", async () => {
    const made = await api("/api/v1/gateways", "POST", {
      name: "mine",
      upstreams: [{ name: "nas", transport: "http", url: "http://192.168.1.20:8080/mcp" }],
      acknowledged: { loosens: true }
    });
    expect(made.status).toBe(200);
    const policyPath = join(dirname(made.json.configPath), "policy.yaml");
    expect((parseDocument(readFileSync(policyPath, "utf8")).toJS() as any).egress.block_private_ips).toBe(false);
    const policyBefore = readFileSync(policyPath, "utf8");
    writeApp("cursor-user", { mcpServers: { lan: { type: "http", url: "https://nas.lan.example/mcp" }, two: notes("two") } });

    const preview = (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "cursor");
    expect(Object.fromEntries(preview.servers.map((s: any) => [s.name, s.auto ? "auto" : s.kind]))).toEqual({ lan: "needs-ok", two: "auto" });
    const res = await connect("cursor", { toolbox: "mine" });
    expect(res.status).toBe(200);
    expect(res.json.left).toEqual([{ name: "lan", kind: "needs-ok", why: expect.stringMatching(/already lets servers reach your local network/) }]);
    expect(res.json.imported.map((i: any) => i.name)).toEqual(["two"]);
    expect(res.json.allowedHosts).toEqual([]);
    expect(readFileSync(policyPath, "utf8")).toBe(policyBefore);
  }, 60_000);
});

/*
 * Claude Desktop connected long ago to a toolbox listed as "main", which was
 * then removed from the console and added again: the same gateway.yaml under
 * a new id, labelled with its own path the way older consoles labelled it.
 * The app's undo record still names "main".
 */
describe("a toolbox whose id changed since the app was connected", () => {
  const NEW_ID = "srv_9f3c1d";

  /** `beforeChange` runs while the toolbox still has its old id. */
  async function drifted(
    servers: Record<string, unknown> = { notes: notes("notes") },
    beforeChange?: () => Promise<void>
  ): Promise<{ configPath: string; auditPath: string }> {
    const made = await api("/api/v1/gateways", "POST", { name: "main", upstreams: [{ name: "base", transport: "stdio", ...notes("base") }] });
    expect(made.status).toBe(200);
    writeApp("claude-desktop", { mcpServers: servers });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: "main", scope: "claude-desktop", projectDir: project })).status).toBe(200);
    if (beforeChange) await beforeChange();
    const registry = readRegistry(registryPath);
    // As the real one was: `~` in the path, and the path as the label.
    const tilde = `~${made.json.configPath.slice(home.length)}`;
    writeRegistry(
      { ...registry, servers: registry.servers.map((s) => (s.id === "main" ? { ...s, id: NEW_ID, label: tilde, config_path: tilde } : s)) },
      registryPath
    );
    expect(readBackup(scopeTargets({ cwd: project, home }).find((t) => t.scope === "claude-desktop")!)?.registry_id).toBe("main");
    const auditPath = (await api("/api/v1/servers")).json.find((s: any) => s.id === NEW_ID).auditPath;
    return { configPath: made.json.configPath, auditPath };
  }
  const desktopCard = async () => (await api(`/api/v1/connect/apps?projectDir=${encodeURIComponent(project)}`)).json.apps.find((a: any) => a.id === "claude-desktop");

  it("is found by what the app runs: one click works, names it, and its Undo works", async () => {
    const { configPath, auditPath } = await drifted();

    /* the card: connected to it, by name */
    expect(await desktopCard()).toMatchObject({ connected: true, connection: "console", toolbox: { id: NEW_ID, label: "Main" } });

    /* one click brings the app's server in */
    const res = await connect("claude-desktop");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "connected", alreadyConnected: true, toolbox: { id: NEW_ID, label: "Main", created: false } });
    expect(res.text).not.toContain(configPath);
    expect(res.json.imported).toEqual([{ name: "notes", upstream: "notes", tools: expect.any(Number) }]);
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "notes"]);
    // The app's undo record now names the toolbox by its id, so what this click noted agrees with it.
    expect(JSON.parse(readFileSync(res.json.backupPath, "utf8")).registry_id).toBe(NEW_ID);
    expect(ruleIds(auditPath)).toEqual(expect.arrayContaining(["connect.import", "connect.app"]));
    // It was connected before this click, and its record says so.
    const oneClick = queryAuditLog(auditPath, { limit: 100 }).records.find((r) => r.rule_id === "connect.app")!;
    expect(oneClick.args_redacted).toMatchObject({ connected_here: false, registry_id: NEW_ID });
    expect(await desktopCard()).toMatchObject({ connected: true, undoable: true, toolbox: { id: NEW_ID } });

    /* a second app is asked about it, by name, not by its path */
    writeApp("cursor-user", { mcpServers: { two: notes("two") } });
    const asked = await connect("cursor");
    expect(asked.status).toBe(409);
    expect(asked.json.error.detail.toolbox).toMatchObject({ id: NEW_ID, label: "Main" });
    expect(asked.json.error.message).toMatch(/into Main,/);

    /* one-click Undo takes back what it brought in */
    const back = await undo("claude-desktop");
    expect(back.status).toBe(200);
    expect(back.json.removed).toEqual(["notes"]);
    expect(Object.keys(JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8")).mcpServers).sort()).toEqual(["hmcp", "notes"]);
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect(ruleIds(auditPath)).toContain("connect.app.undo");
  }, 60_000);

  it("is left as it was by a request that is refused", async () => {
    await drifted();
    const desktop = scopeTargets({ cwd: project, home }).find((t) => t.scope === "claude-desktop")!;
    const homeBefore = snapshot(home);
    const registryBefore = readFileSync(registryPath, "utf8");
    // Another toolbox named than the one the app runs: refused before anything is written.
    const refused = await connect("claude-desktop", { toolbox: "other" });
    expect(refused.status).toBe(409);
    expect(refused.json.error.detail.toolbox).toMatchObject({ id: NEW_ID, label: "Main" });
    expect(snapshot(home)).toEqual(homeBefore);
    expect(readFileSync(registryPath, "utf8")).toBe(registryBefore);
    expect(readBackup(desktop)?.registry_id).toBe("main");
  }, 60_000);

  it("keeps what Bring in servers did before the change: its Undo still takes the servers out and deletes their keys", async () => {
    const { configPath, auditPath } = await drifted({ notes: { ...notes("notes"), env: { NOTES_TOKEN: KEY } } }, async () => {
      const brought = await api("/api/v1/connect/import", "POST", { scope: "claude-desktop", projectDir: project, names: ["notes"], extensions: [], confirm: true });
      expect(brought.status).toBe(200);
    });
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "notes"]);
    expect(new SecretStore(secretsPath).get("notes.notes_token")).toMatchObject({ kind: "value", value: KEY });

    /* the page still offers its Undo, though its record names the old id */
    const clients = (await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`)).json.clients;
    expect(clients.find((c: any) => c.scope === "claude-desktop")).toMatchObject({
      attachedTo: { gatewayId: NEW_ID, entryName: "hmcp" },
      canUndoImport: true,
      imported: [{ name: "notes", upstream: "notes", source: "config" }]
    });

    const back = await api("/api/v1/connect/import/undo", "POST", { scope: "claude-desktop", projectDir: project, confirm: true });
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ restored: ["notes"], removed: ["notes"], keysDeleted: ["notes.notes_token"] });
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect(new SecretStore(secretsPath).get("notes.notes_token")).toBeUndefined();
    expect(Object.keys(JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8")).mcpServers).sort()).toEqual(["hmcp", "notes"]);
    expect(JSON.parse(readFileSync(backupPath(scopeTargets({ cwd: project, home }).find((t) => t.scope === "claude-desktop")!), "utf8")).registry_id).toBe(NEW_ID);
    expect(ruleIds(auditPath)).toContain("connect.import.undo");
  }, 60_000);

  it("is found by Undo connection too, which writes its activity record there", async () => {
    const { auditPath } = await drifted();
    expect(ruleIds(auditPath)).not.toContain("connect.revert");
    const res = await api("/api/v1/connect/revert", "POST", { scope: "claude-desktop", projectDir: project, purge: false, confirm: true });
    expect(res.status).toBe(200);
    expect(res.json.warning).toBeNull();
    expect(ruleIds(auditPath)).toContain("connect.revert");
    expect(existsSync(backupPath(scopeTargets({ cwd: project, home }).find((t) => t.scope === "claude-desktop")!))).toBe(false);
  }, 60_000);

  it("is not guessed: two rows for one file, or an entry that runs another file, is a missing toolbox as before", async () => {
    const { configPath } = await drifted();
    const registry = readRegistry(registryPath);
    const row = registry.servers.find((s) => s.id === NEW_ID)!;
    writeRegistry({ ...registry, servers: [...registry.servers, { ...row, id: "copy" }] }, registryPath);
    expect(await desktopCard()).toMatchObject({ connected: false, connection: "toolbox-missing" });
    expect((await connect("claude-desktop")).status).toBe(422);
    writeRegistry(registry, registryPath);
    expect(await desktopCard()).toMatchObject({ connected: true, connection: "console" });

    // The same file named by a path relative to the app's settings: not taken as saying which toolbox.
    const app = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
    const args: string[] = app.mcpServers.hmcp.args;
    const absolute = args[args.indexOf("-c") + 1]!;
    args[args.indexOf("-c") + 1] = relative(dirname(pathOf("claude-desktop")), configPath);
    writeFileSync(pathOf("claude-desktop"), JSON.stringify(app, null, 2));
    expect(await desktopCard()).toMatchObject({ connected: false, connection: "toolbox-missing" });
    args[args.indexOf("-c") + 1] = absolute;
    writeFileSync(pathOf("claude-desktop"), JSON.stringify(app, null, 2));
    expect(await desktopCard()).toMatchObject({ connected: true, connection: "console" });

    // The app's entry pointed somewhere else: nothing in the console is the toolbox it runs.
    args[args.indexOf("-c") + 1] = join(dirname(configPath), "other.yaml");
    writeFileSync(pathOf("claude-desktop"), JSON.stringify(app, null, 2));
    expect(await desktopCard()).toMatchObject({ connected: false, connection: "toolbox-missing" });
    // Undo connection still works; with no toolbox found, there is no log to write to, as before.
    const res = await api("/api/v1/connect/revert", "POST", { scope: "claude-desktop", projectDir: project, purge: false, confirm: true });
    expect(res.status).toBe(200);
    expect(res.json.warning).toMatch(/no activity log/);
  }, 60_000);
});
