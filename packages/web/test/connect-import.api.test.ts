import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { parseDocument } from "yaml";
import { SecretStore } from "hmcp-core";
import { adoptRevert, desktopFolder, loadGatewayConfig, putBackInClient, sameJson, scopeTargets } from "hmcp-gateway";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { importRecordPath } from "../src/model/import-record.js";
import { startMockHttpUpstream } from "../../gateway/test/fixtures/mock-http-upstream.js";

/**
 * "Bring in servers": an app connected to a toolbox from the console gives
 * its own servers (and Claude Desktop's extensions) to that toolbox, and
 * Undo gives them back.
 *
 * Every test runs in its own HOME with its own locked-keys file, so the real
 * `~/.claude.json`, Claude Desktop folder and `~/.hmcp` are never read or
 * written. The servers are the gateway package's mock, started for real.
 */

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "mock-upstream.mjs");
const TOKEN = "test-token-import-abcdefghijklm";
/* A key-shaped value assembled at run time, so no live-looking literal is committed. */
const KEY = ["ghp", "_", "b".repeat(36)].join("");

let root: string;
let home: string;
let project: string;
let registryPath: string;
let secretsPath: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
const savedEnv = {
  HOME: process.env["HOME"],
  USERPROFILE: process.env["USERPROFILE"],
  HMCP_SECRETS_FILE: process.env["HMCP_SECRETS_FILE"],
  HMCP_REGISTRY: process.env["HMCP_REGISTRY"]
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-import-api-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  secretsPath = join(home, ".hmcp", "secrets.json");
  process.env["HMCP_SECRETS_FILE"] = secretsPath;
  delete process.env["HMCP_REGISTRY"];
  registryPath = join(root, "servers.json");
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");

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
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  project = mkdtempSync(join(root, "project-"));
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

let made = 0;
async function makeGateway(): Promise<{ id: string; configPath: string }> {
  const res = await api("/api/v1/gateways", "POST", {
    name: `imp${++made}`,
    upstreams: [{ name: "base", transport: "stdio", command: process.execPath, args: [MOCK] }]
  });
  expect(res.status).toBe(200);
  return res.json;
}

const pathOf = (scope: string) => scopeTargets({ cwd: project, home }).find((t) => t.scope === scope)!.path;
const clients = async () => (await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`)).json.clients as any[];
const clientFor = async (scope: string) => (await clients()).find((c) => c.scope === scope);

function writeApp(scope: string, raw: unknown): string {
  const path = pathOf(scope);
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  writeFileSync(path, text);
  return text;
}

/** Every file under a folder with its bytes and mode, to show nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p] = `${statSync(p).mode}:${readFileSync(p, "base64")}`;
    }
  };
  walk(dir);
  return out;
}

function installExtension(id: string, enabled: boolean): string {
  const folder = desktopFolder({ home });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "extensions-installations.json"), JSON.stringify({ extensions: { [id]: { id, version: "1.0.0" } } }));
  const dir = join(folder, "Claude Extensions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "server.mjs"), `import ${JSON.stringify(pathToFileURL(MOCK).href)};\n`);
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      name: "extnotes",
      display_name: "Extension notes",
      server: { type: "node", mcp_config: { command: process.execPath, args: ["${__dirname}${/}server.mjs"] } }
    })
  );
  mkdirSync(join(folder, "Claude Extensions Settings"), { recursive: true });
  writeFileSync(join(folder, "Claude Extensions Settings", `${id}.json`), JSON.stringify({ isEnabled: enabled }));
  return folder;
}

describe("bringing an app's servers into its toolbox", () => {
  it("lists names only, brings in what connects, locks the key, and Undo gives everything back", async () => {
    const gateway = await makeGateway();
    writeApp("claude-desktop", {
      otherSetting: true,
      mcpServers: {
        notes: { command: process.execPath, args: [MOCK, "notes"], env: { NOTES_TOKEN: KEY, NOTES_DIR: "/srv/notes-folder" } },
        broken: { command: "/nonexistent/hmcp-no-such-command", args: ["--flag"] }
      }
    });
    const folder = installExtension("ant.ext.notes", true);
    const claudeFiles = () => ({ ...snapshot(join(folder, "Claude Extensions")), ...snapshot(join(folder, "Claude Extensions Settings")) });
    const extBefore = claudeFiles();

    const attach = await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "claude-desktop", projectDir: project });
    expect(attach.status).toBe(200);
    const beforeImport = readFileSync(pathOf("claude-desktop"), "utf8");

    /* the list: names only */
    const listed = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`);
    for (const value of [KEY, "/srv/notes-folder", "hmcp-no-such-command", MOCK, "--flag"]) expect(listed.text).not.toContain(value);
    const desktop = listed.json.clients.find((c: any) => c.scope === "claude-desktop");
    expect(desktop.attachedTo).toEqual({ gatewayId: gateway.id, entryName: "hmcp" });
    expect(desktop.servers.map((s: any) => s.name).sort()).toEqual(["Extension notes", "broken", "notes"]);
    const notes = desktop.servers.find((s: any) => s.name === "notes");
    expect(notes).toMatchObject({ source: "config", importable: true, upstreamName: "notes", keysLocked: ["NOTES_TOKEN"] });
    expect(desktop.servers.find((s: any) => s.source === "extension")).toMatchObject({ extensionId: "ant.ext.notes", enabled: true, importable: true });
    expect(desktop.canUndoImport).toBe(false);

    /* bring them in */
    const res = await api("/api/v1/connect/import", "POST", {
      scope: "claude-desktop",
      projectDir: project,
      names: ["notes", "broken"],
      extensions: ["ant.ext.notes"],
      confirm: true
    });
    expect(res.status).toBe(200);
    // Keys never reach the page; a command name in a failure's own words is not a key, and is left readable.
    for (const value of [KEY, MOCK]) expect(res.text).not.toContain(value);
    const broken = res.json.failures.find((f: any) => f.name === "broken");
    expect(broken.message).not.toContain("[locked key]");
    expect(res.json.imported.map((i: any) => i.upstream).sort()).toEqual(["extnotes", "notes"]);
    expect(res.json.failures.map((f: any) => f.name)).toEqual(["broken"]);
    expect(res.json.extensionsToSwitchOff).toEqual([{ id: "ant.ext.notes", name: "Extension notes", enabled: true }]);
    expect(res.json.restartHint).toMatch(/Claude Desktop/);

    const { config } = loadGatewayConfig(gateway.configPath);
    expect(config.upstreams.map((u) => u.name)).toEqual(["base", "notes", "extnotes"]);
    const added = config.upstreams.find((u) => u.name === "notes")!;
    expect(added.transport === "stdio" && added.env).toEqual({ NOTES_TOKEN: { secret: "notes.notes_token" }, NOTES_DIR: "/srv/notes-folder" });
    expect(readFileSync(gateway.configPath, "utf8")).not.toContain(KEY);
    const key = new SecretStore(secretsPath).get("notes.notes_token");
    expect(key?.kind === "value" && key.value).toBe(KEY);

    // Only the server that connected left the app; the toolbox's entry and the rest of the file stay.
    const app = JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8"));
    expect(Object.keys(app.mcpServers).sort()).toEqual(["broken", "hmcp"]);
    expect(app.otherSetting).toBe(true);
    // Claude's own extension files are never touched.
    expect(claudeFiles()).toEqual(extBefore);
    // The console shows the extension's server by the name Claude shows, not by its short name.
    const summary = (await api("/api/v1/servers")).json.find((s: any) => s.id === gateway.id);
    expect(summary.displayNames).toMatchObject({ extnotes: "Extension notes" });
    expect(summary.displayNames.notes).toBeUndefined();

    /* the extension stays on until the person switches it off in Claude */
    let after = await clientFor("claude-desktop");
    expect(after.servers.find((s: any) => s.source === "extension")).toMatchObject({ enabled: true, inToolbox: "extnotes" });
    expect(after.imported.map((i: any) => i.upstream).sort()).toEqual(["extnotes", "notes"]);
    expect(after.canUndoImport).toBe(true);
    writeFileSync(join(folder, "Claude Extensions Settings", "ant.ext.notes.json"), JSON.stringify({ isEnabled: false }));
    after = await clientFor("claude-desktop");
    expect(after.servers.find((s: any) => s.source === "extension").enabled).toBe(false);

    /* undo */
    const undo = await api("/api/v1/connect/import/undo", "POST", { scope: "claude-desktop", projectDir: project, confirm: true });
    expect(undo.status).toBe(200);
    expect(undo.json).toMatchObject({ restored: ["notes"], keysDeleted: ["notes.notes_token"] });
    expect(undo.json.removed.sort()).toEqual(["extnotes", "notes"]);
    expect(sameJson(JSON.parse(readFileSync(pathOf("claude-desktop"), "utf8")), JSON.parse(beforeImport))).toBe(true);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect(new SecretStore(secretsPath).get("notes.notes_token")).toBeUndefined();
    expect((await clientFor("claude-desktop")).canUndoImport).toBe(false);
  }, 60_000);

  it("a server put back by an Undo that then failed, and brought in again, goes back to the app on the next Undo", async () => {
    const gateway = await makeGateway();
    writeApp("cursor-user", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-user", projectDir: project })).status).toBe(200);
    expect((await api("/api/v1/connect/import", "POST", { scope: "cursor-user", projectDir: project, names: ["two"], extensions: [], confirm: true })).status).toBe(200);

    // An Undo that put it back in the app, then failed on the toolbox: it is in both, and marked back in the app.
    const target = scopeTargets({ cwd: project, home }).find((t) => t.scope === "cursor-user")!;
    putBackInClient({ scope: "cursor-user", cwd: project, home }, ["two"], { where: target.where });
    expect((await clientFor("cursor-user")).canUndoImport).toBe(true);
    expect(JSON.parse(readFileSync(importRecordPath(registryPath, target), "utf8")).items[0].back_in_app).toBe(true);

    // Brought in again: its copy leaves the app, and is no longer "back in the app".
    const again = await api("/api/v1/connect/import", "POST", { scope: "cursor-user", projectDir: project, names: ["two"], extensions: [], confirm: true });
    expect(again.status).toBe(200);
    expect(again.json.takenOut.map((t: any) => t.name)).toEqual(["two"]);
    expect(Object.keys(JSON.parse(readFileSync(pathOf("cursor-user"), "utf8")).mcpServers)).toEqual(["hmcp"]);
    expect(JSON.parse(readFileSync(importRecordPath(registryPath, target), "utf8")).items[0].back_in_app).toBeUndefined();

    // So Undo puts it back in the app as it takes it out of the toolbox: never in neither.
    const undo = await api("/api/v1/connect/import/undo", "POST", { scope: "cursor-user", projectDir: project, confirm: true });
    expect(undo.status).toBe(200);
    expect(undo.json).toMatchObject({ restored: ["two"], removed: ["two"] });
    expect(Object.keys(JSON.parse(readFileSync(pathOf("cursor-user"), "utf8")).mcpServers).sort()).toEqual(["hmcp", "two"]);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    // This file shares one HOME: the app is disconnected again for the tests after it.
    expect((await api("/api/v1/connect/revert", "POST", { scope: "cursor-user", projectDir: project, purge: false, confirm: true })).status).toBe(200);
  }, 60_000);

  it("refuses an app that isn't connected", async () => {
    writeApp("cursor-project", { mcpServers: { notes: { command: process.execPath, args: [MOCK] } } });
    const res = await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["notes"], extensions: [], confirm: true });
    expect(res.status).toBe(422);
    expect(res.json.error.message).toMatch(/Connect the app first/);
  });

  it("a server on this computer needs confirming before anything starts", async () => {
    const gateway = await makeGateway();
    const text = writeApp("windsurf", { mcpServers: { local: { type: "http", url: "http://127.0.0.1:9/mcp" } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "windsurf", projectDir: project })).status).toBe(200);
    const attachedText = readFileSync(pathOf("windsurf"), "utf8");
    expect(attachedText).not.toBe(text);

    const refused = await api("/api/v1/connect/import", "POST", { scope: "windsurf", projectDir: project, names: ["local"], extensions: [], confirm: true });
    expect(refused.status).toBe(422);
    expect(refused.json.error.detail).toMatchObject({ needs: "loosens" });
    expect(readFileSync(pathOf("windsurf"), "utf8")).toBe(attachedText);

    // Confirmed, it is tested -- and a server that doesn't answer stays in the app.
    const tried = await api("/api/v1/connect/import", "POST", {
      scope: "windsurf",
      projectDir: project,
      names: ["local"],
      extensions: [],
      acknowledged: { loosens: true },
      confirm: true
    });
    expect(tried.status).toBe(200);
    expect(tried.json.imported).toEqual([]);
    expect(tried.json.failures.map((f: any) => f.name)).toEqual(["local"]);
    expect(tried.text).not.toContain("127.0.0.1:9");
    expect(readFileSync(pathOf("windsurf"), "utf8")).toBe(attachedText);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
  }, 60_000);

  it("a toolbox changed while its servers were tested is not written over", async () => {
    const gateway = await makeGateway();
    const toucher = join(root, "toucher.mjs");
    writeFileSync(
      toucher,
      `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.TOUCH_FILE, "\\n# changed while testing\\n");\nawait import(${JSON.stringify(pathToFileURL(MOCK).href)});\n`
    );
    writeApp("cursor-user", {
      mcpServers: { toucher: { command: process.execPath, args: [toucher], env: { TOUCH_FILE: gateway.configPath, API_TOKEN: KEY } } }
    });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-user", projectDir: project })).status).toBe(200);
    const attachedText = readFileSync(pathOf("cursor-user"), "utf8");

    const res = await api("/api/v1/connect/import", "POST", { scope: "cursor-user", projectDir: project, names: ["toucher"], extensions: [], confirm: true });
    expect(res.status).toBe(409);
    expect(res.text).not.toContain(KEY);
    expect(readFileSync(pathOf("cursor-user"), "utf8")).toBe(attachedText);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect(new SecretStore(secretsPath).get("toucher.api_token")).toBeUndefined();
  }, 60_000);

  it("Undo connection gives the app its servers back and forgets the import, keeping the toolbox's copy", async () => {
    const gateway = await makeGateway();
    const original = writeApp("user", { numStartups: 1, mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "user", projectDir: project })).status).toBe(200);
    const res = await api("/api/v1/connect/import", "POST", { scope: "user", projectDir: project, names: ["two"], extensions: [], confirm: true });
    expect(res.status).toBe(200);
    const target = scopeTargets({ cwd: project, home }).find((t) => t.scope === "user")!;
    expect(existsSync(importRecordPath(registryPath, target))).toBe(true);
    expect((statSync(importRecordPath(registryPath, target)).mode & 0o777).toString(8)).toBe("600");

    const revert = await api("/api/v1/connect/revert", "POST", { scope: "user", projectDir: project, purge: false, confirm: true });
    expect(revert.status).toBe(200);
    expect(revert.json.restored).toEqual(["two"]);
    expect(revert.json.importedKept).toEqual(["two"]);
    expect(revert.json.fileRestored).toBe("bytes");
    expect(readFileSync(pathOf("user"), "utf8")).toBe(original);
    expect(existsSync(importRecordPath(registryPath, target))).toBe(false);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "two"]);
  }, 60_000);

  it("an app is connected only where its settings run the toolbox, not wherever its shared undo record says", async () => {
    const gateway = await makeGateway();
    const a = project;
    const b = mkdtempSync(join(root, "project-b-"));
    const bsrv = { command: process.execPath, args: [MOCK, "b"] };
    writeFileSync(pathOf("local"), `${JSON.stringify({ projects: { [a]: { mcpServers: {} }, [b]: { mcpServers: { bsrv } } } }, null, 2)}\n`);
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "local", projectDir: a })).status).toBe(200);
    const before = readFileSync(pathOf("local"), "utf8");

    const listB = (await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(b)}`)).json.clients.find((c: any) => c.scope === "local");
    expect(listB.attachedTo).toBeNull();
    const res = await api("/api/v1/connect/import", "POST", { scope: "local", projectDir: b, names: ["bsrv"], extensions: [], confirm: true });
    expect(res.status).toBe(422);
    expect(res.json.error.message).toMatch(/Connect the app first/);
    expect(readFileSync(pathOf("local"), "utf8")).toBe(before);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect((await clientFor("local")).attachedTo).toEqual({ gatewayId: gateway.id, entryName: "hmcp" });
    expect((await api("/api/v1/connect/revert", "POST", { scope: "local", projectDir: a, purge: false, confirm: true })).status).toBe(200);
  }, 60_000);

  it("an app whose toolbox entry was removed by hand is not connected", async () => {
    const gateway = await makeGateway();
    writeApp("cursor-project", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    const raw = JSON.parse(readFileSync(pathOf("cursor-project"), "utf8"));
    delete raw.mcpServers.hmcp;
    writeFileSync(pathOf("cursor-project"), JSON.stringify(raw));
    const c = await clientFor("cursor-project");
    expect(c.attachedTo).toBeNull();
    expect(c.connection).toBe("entry-missing");
    const res = await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["two"], extensions: [], confirm: true });
    expect(res.status).toBe(422);
    expect(JSON.parse(readFileSync(pathOf("cursor-project"), "utf8"))).toEqual(raw);
  });

  it("the toolbox's copy counts as the same server only with the same key", async () => {
    const WORK = ["ghp", "_", "w".repeat(36)].join("");
    const store = new SecretStore(secretsPath);
    const stamp = new Date().toISOString();
    store.set("work.gh", { kind: "value", value: WORK, label: "work", created_at: stamp, updated_at: stamp });
    const res = await api("/api/v1/gateways", "POST", {
      name: `imp${++made}`,
      // Started in the project folder, as the app's own copy of a project server is.
      upstreams: [{ name: "gh", transport: "stdio", command: process.execPath, args: [MOCK, "gh"], cwd: project, env: { GH_TOKEN: { secret: "work.gh" } } }]
    });
    expect(res.status).toBe(200);
    writeApp("cursor-project", { mcpServers: { gh: { command: process.execPath, args: [MOCK, "gh"], env: { GH_TOKEN: KEY } } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: res.json.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    let gh = (await clientFor("cursor-project")).servers.find((s: any) => s.name === "gh");
    expect(gh.inToolbox).toBeUndefined();
    expect(gh.upstreamName).toBe("gh_2");
    store.set("work.gh", { kind: "value", value: KEY, label: "work", created_at: stamp, updated_at: stamp });
    gh = (await clientFor("cursor-project")).servers.find((s: any) => s.name === "gh");
    expect(gh.inToolbox).toBe("gh");
    store.delete("work.gh");
  });

  it("leaves gateway.yaml's own mode, warns when others can read it, and Undo leaves a server changed since in the toolbox", async () => {
    const gateway = await makeGateway();
    chmodSync(gateway.configPath, 0o644);
    writeApp("cursor-project", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    const res = await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["two"], extensions: [], confirm: true });
    expect(res.status).toBe(200);
    // The person's own file keeps the mode they gave it; the reply says how to make it private.
    expect((statSync(gateway.configPath).mode & 0o777).toString(8)).toBe("644");
    expect(res.json.warning).toContain(`chmod 600 ${gateway.configPath}`);

    // The person sets "two" up again by hand, under the same name, to run something else.
    const doc = parseDocument(readFileSync(gateway.configPath, "utf8"));
    const at = (doc.toJS() as { upstreams: { name: string }[] }).upstreams.findIndex((u) => u.name === "two");
    doc.setIn(["upstreams", at, "args"], doc.createNode([MOCK, "changed"]));
    writeFileSync(gateway.configPath, doc.toString());

    const undo = await api("/api/v1/connect/import/undo", "POST", { scope: "cursor-project", projectDir: project, confirm: true });
    expect(undo.status).toBe(200);
    expect(undo.json.removed).toEqual([]);
    expect(undo.json.keptInToolbox).toEqual(["two"]);
    expect(JSON.parse(readFileSync(pathOf("cursor-project"), "utf8")).mcpServers.two).toBeDefined();
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base", "two"]);
  }, 60_000);

  it("an import undone from the command line is forgotten, not offered for Undo again", async () => {
    const gateway = await makeGateway();
    writeApp("cursor-project", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    expect((await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["two"], extensions: [], confirm: true })).status).toBe(200);
    const target = scopeTargets({ cwd: project, home }).find((t) => t.scope === "cursor-project")!;
    expect(existsSync(importRecordPath(registryPath, target))).toBe(true);

    // `hmcp-gateway adopt --revert`, which knows nothing of the console's import record.
    await adoptRevert({ scope: "cursor-project", cwd: project, registry: registryPath });
    const c = await clientFor("cursor-project");
    expect(c.canUndoImport).toBe(false);
    expect(existsSync(importRecordPath(registryPath, target))).toBe(false);
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)("an Undo that fails half-way can be finished: the servers end up only in the app, their keys gone", async () => {
    const gateway = await makeGateway();
    writeApp("cursor-project", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"], env: { API_TOKEN: KEY } } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    expect((await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["two"], extensions: [], confirm: true })).status).toBe(200);
    expect(new SecretStore(secretsPath).get("two.api_token")).toBeDefined();

    // The toolbox's folder can't be written for a moment: the servers go back to the app, but stay in the toolbox.
    chmodSync(dirname(gateway.configPath), 0o500);
    let half;
    try {
      half = await api("/api/v1/connect/import/undo", "POST", { scope: "cursor-project", projectDir: project, confirm: true });
    } finally {
      chmodSync(dirname(gateway.configPath), 0o700);
    }
    expect(half.status).toBe(422);
    expect(half.json.error.message).toMatch(/in both/);
    expect(JSON.parse(readFileSync(pathOf("cursor-project"), "utf8")).mcpServers.two).toBeDefined();

    // Looking at the list doesn't lose what is left to do, and Undo again finishes it.
    expect((await clientFor("cursor-project")).canUndoImport).toBe(true);
    const again = await api("/api/v1/connect/import/undo", "POST", { scope: "cursor-project", projectDir: project, confirm: true });
    expect(again.status).toBe(200);
    expect(again.json.removed).toEqual(["two"]);
    expect(again.json.keysDeleted).toEqual(["two.api_token"]);
    expect(loadGatewayConfig(gateway.configPath).config.upstreams.map((u) => u.name)).toEqual(["base"]);
    expect(Object.keys(JSON.parse(readFileSync(pathOf("cursor-project"), "utf8")).mcpServers).sort()).toEqual(["hmcp", "two"]);
    expect(new SecretStore(secretsPath).get("two.api_token")).toBeUndefined();
    expect((await clientFor("cursor-project")).canUndoImport).toBe(false);
  }, 60_000);

  it("a record from an earlier build, without the place it came from, can still be undone", async () => {
    const gateway = await makeGateway();
    writeApp("cursor-project", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] } } });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    expect((await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["two"], extensions: [], confirm: true })).status).toBe(200);
    const target = scopeTargets({ cwd: project, home }).find((t) => t.scope === "cursor-project")!;
    const path = importRecordPath(registryPath, target);
    const old = JSON.parse(readFileSync(path, "utf8"));
    delete old.where;
    writeFileSync(path, JSON.stringify(old));

    expect((await clientFor("cursor-project")).canUndoImport).toBe(true);
    const undo = await api("/api/v1/connect/import/undo", "POST", { scope: "cursor-project", projectDir: project, confirm: true });
    expect(undo.status).toBe(200);
    expect(undo.json.restored).toEqual(["two"]);
  }, 60_000);

  it("a gateway.yaml refused after the keys and policy were written puts both back, and says why without the key", async () => {
    const http = await startMockHttpUpstream();
    try {
      const gateway = await makeGateway();
      const policyPath = join(dirname(gateway.configPath), "policy.yaml");
      const policyBefore = readFileSync(policyPath, "utf8");
      const toucher = join(root, "toucher2.mjs");
      writeFileSync(
        toucher,
        `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.TOUCH_FILE, "\\n# changed while testing\\n");\nawait import(${JSON.stringify(pathToFileURL(MOCK).href)});\n`
      );
      writeApp("cursor-project", {
        mcpServers: {
          toucher: { command: process.execPath, args: [toucher], env: { TOUCH_FILE: gateway.configPath, API_TOKEN: KEY } },
          web: { type: "http", url: http.url }
        }
      });
      expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
      const appBefore = readFileSync(pathOf("cursor-project"), "utf8");

      const res = await api("/api/v1/connect/import", "POST", {
        scope: "cursor-project",
        projectDir: project,
        names: ["toucher", "web"],
        extensions: [],
        acknowledged: { loosens: true },
        confirm: true
      });
      expect(res.status).toBe(409);
      expect(res.json.error.message).toMatch(/gateway\.yaml changed/);
      expect(res.text).not.toContain(KEY);
      expect(readFileSync(policyPath, "utf8")).toBe(policyBefore);
      expect(new SecretStore(secretsPath).get("toucher.api_token")).toBeUndefined();
      expect(readFileSync(pathOf("cursor-project"), "utf8")).toBe(appBefore);
    } finally {
      await http.close();
    }
  }, 60_000);

  it("a failure message keeps the program's own name and hides the key it printed", async () => {
    const gateway = await makeGateway();
    writeApp("cursor-project", {
      mcpServers: {
        // Plain `node`: the first build blanked any word of four letters or more from the command line out of messages.
        loud: { command: "node", args: ["-e", "console.error('node: the key ' + process.env.API_TOKEN + ' was refused'); process.exit(3)"], env: { API_TOKEN: KEY } }
      }
    });
    expect((await api("/api/v1/connect/attach", "POST", { gatewayId: gateway.id, scope: "cursor-project", projectDir: project })).status).toBe(200);
    const res = await api("/api/v1/connect/import", "POST", { scope: "cursor-project", projectDir: project, names: ["loud"], extensions: [], confirm: true });
    expect(res.status).toBe(200);
    const failure = res.json.failures[0];
    expect(failure.name).toBe("loud");
    expect(res.text).not.toContain(KEY);
    expect(failure.message).toContain("node");
  }, 60_000);
});
