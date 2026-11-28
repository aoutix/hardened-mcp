import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readRegistry } from "hmcp-core";
import { loadGatewayConfig } from "hmcp-gateway";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";

/**
 * Connecting an AI app from the console: detect, plan, apply, revert, and a
 * gateway made from nothing.
 *
 * Every test runs in its own HOME, so the real `~/.claude.json`, Claude
 * Desktop config and `~/.hmcp` are never read or written, and the upstream
 * is the gateway package's own mock server, started for real by the probe.
 */

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "mock-upstream.mjs");
const TOKEN = "test-token-connect-abcdefghijkl";
const SECRET = "connect-secret-value-do-not-leak";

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
  root = mkdtempSync(join(tmpdir(), "hmcp-connect-"));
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
  writeFileSync(
    join(project, ".mcp.json"),
    JSON.stringify(
      { mcpServers: { notes: { command: process.execPath, args: [MOCK], env: { NOTES_TOKEN: SECRET } } }, other: "kept" },
      null,
      2
    )
  );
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

/** Every file under a directory with its size and mtime. */
function snapshot(dir: string, skip: (path: string) => boolean = () => false): string {
  const lines: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      if (skip(path)) continue;
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else lines.push(`${path} ${st.size} ${st.mtimeMs}`);
    }
  };
  walk(dir);
  return lines.join("\n");
}

const auditLines = () => {
  const path = join(home, ".hmcp", "audit.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

describe("GET connect/clients", () => {
  it("lists each app's config with plain labels", async () => {
    const res = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`);
    expect(res.status).toBe(200);
    expect(res.json.projectDir).toBe(project);
    const byScope = Object.fromEntries(res.json.clients.map((c: any) => [c.scope, c]));
    expect(byScope["project"]).toMatchObject({
      label: "Claude Code — this project",
      path: join(project, ".mcp.json"),
      exists: true,
      serverCount: 1,
      alreadyAdopted: false,
      canRevert: false,
      projectScoped: true
    });
    expect(byScope["claude-desktop"]).toMatchObject({ label: "Claude Desktop", exists: false, projectScoped: false });
    expect(byScope["cursor-user"].path).toBe(join(home, ".cursor", "mcp.json"));
  });

  it("offers one card when the project folder is the home folder and both scopes are one file", async () => {
    // UT5: "Cursor — this project" and "Cursor — all projects" were both
    // ~/.cursor/mcp.json, spelled two ways.
    const res = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(home)}`);
    const scopes = res.json.clients.map((c: any) => c.scope);
    expect(scopes).toContain("cursor-user");
    expect(scopes).not.toContain("cursor-project");
    expect(scopes).toContain("local");
  });

  it.each([
    ["a relative path", "some/dir"],
    ["a missing folder", "/definitely/not/here/hmcp"],
    ["a traversal", "/tmp/../etc"]
  ])("refuses %s as the project folder", async (_what, dir) => {
    const res = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(dir)}`);
    expect(res.status).toBe(422);
  });

  it("refuses a file as the project folder", async () => {
    const res = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(join(project, ".mcp.json"))}`);
    expect(res.status).toBe(422);
  });
});

describe("POST connect/plan", () => {
  it("reports the plan and writes nothing to any config", async () => {
    // The probe opens the gateway's own approval store under ~/.hmcp, as the
    // CLI's dry run does; everything else must be untouched.
    const skip = (p: string) => p === join(home, ".hmcp");
    const before = [snapshot(project), snapshot(home, skip), existsSync(registryPath)];
    const res = await api("/api/v1/connect/plan", "POST", { scope: "project", projectDir: project });
    expect(res.status).toBe(200);
    expect([snapshot(project), snapshot(home, skip), existsSync(registryPath)]).toEqual(before);

    expect(res.json.status).toBe("ready");
    expect(res.json.starting.mode).toBe("observe");
    expect(res.json.gatewayEnvNames).toEqual(["NOTES_TOKEN"]);
    expect(res.json.tools.find((t: any) => t.name === "notes__create_note").verdict).toBe("ask");
    expect(res.json.tools.find((t: any) => t.name === "notes__summarize_inbox").injection).not.toBeNull();
    expect(res.json.files.gatewayConfig).toBe(join(project, ".hmcp", "gateway.yaml"));
    expect(JSON.stringify(res.json)).not.toContain(SECRET);
  });

  it("warns plainly when copying the environment", async () => {
    const res = await api("/api/v1/connect/plan", "POST", { scope: "project", projectDir: project, copyEnv: true });
    expect(res.status).toBe(200);
    expect(res.json.warnings.join(" ")).toMatch(/plain text/);
    expect(JSON.stringify(res.json)).not.toContain(SECRET);
  });

  it("keeps an API key on a command line and a token in an address out of the report", async () => {
    const KEY = "sk-live-x";
    const URL_TOKEN = "abc-url-token-do-not-leak";
    writeFileSync(
      join(project, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          notes: { command: process.execPath, args: [MOCK, "--api-key", KEY] },
          remote: { type: "http", url: `http://127.0.0.1:9/mcp?token=${URL_TOKEN}` }
        }
      })
    );
    const res = await api("/api/v1/connect/plan", "POST", { scope: "project", projectDir: project, allowLocalHttp: true });
    const body = JSON.stringify(res.json);
    expect(body).not.toContain(KEY);
    expect(body).not.toContain(URL_TOKEN);
    const report = res.status === 200 ? res.json : res.json.error.detail.report;
    const notes = report.upstreams.find((u: any) => u.name === "notes");
    expect(notes.args).toEqual([MOCK, "--api-key", "[kept secret]"]);
    const remote = report.upstreams.find((u: any) => u.name === "remote");
    expect(remote.url).toBe("http://127.0.0.1:9/mcp?token=[kept secret]");
  });

  it("refuses a bad project folder with 422", async () => {
    const res = await api("/api/v1/connect/plan", "POST", { scope: "project", projectDir: "relative/dir" });
    expect(res.status).toBe(422);
  });

  it("refuses an unknown option with 400", async () => {
    const res = await api("/api/v1/connect/plan", "POST", { scope: "project", projectDir: project, local: true });
    expect(res.status).toBe(400);
  });

  it("refuses the client allow rule for an app that does not read it", async () => {
    const res = await api("/api/v1/connect/plan", "POST", { scope: "claude-desktop", clientAllow: true });
    expect(res.status).toBe(422);
  });
});

describe("POST connect/revert with nothing to undo", () => {
  it("says so in plain words, without the word adopt (R3)", async () => {
    const res = await api("/api/v1/connect/revert", "POST", { scope: "local", projectDir: project, purge: false, confirm: true });
    expect(res.status).toBe(422);
    expect(res.json.error.message).toMatch(/^There is nothing to undo for Claude Code/);
    expect(res.json.error.message).not.toMatch(/adopt/);
  });
});

describe("POST connect/apply and connect/revert", () => {
  it("refuses without confirm", async () => {
    const res = await api("/api/v1/connect/apply", "POST", { scope: "project", projectDir: project });
    expect(res.status).toBe(400);
    expect(existsSync(join(project, ".hmcp"))).toBe(false);
  });

  it("refuses while the plan is blocked, writing nothing", async () => {
    const before = snapshot(project);
    const res = await api("/api/v1/connect/apply", "POST", {
      scope: "project",
      projectDir: project,
      clientAllow: true,
      confirm: true
    });
    expect(res.status).toBe(422);
    expect(res.json.error.detail.blocking.length).toBeGreaterThan(0);
    expect(snapshot(project)).toBe(before);
  });

  it("writes the gateway, backs up the app's config, registers, audits, and reverts", async () => {
    const original = readFileSync(join(project, ".mcp.json"), "utf8");
    const res = await api("/api/v1/connect/apply", "POST", { scope: "project", projectDir: project, mode: "enforce", confirm: true });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.json)).not.toContain(SECRET);

    const gatewayYaml = join(project, ".hmcp", "gateway.yaml");
    expect(res.json.applied.configPath).toBe(gatewayYaml);
    expect(loadGatewayConfig(gatewayYaml).config.upstreams.map((u) => u.name)).toEqual(["notes"]);
    expect(JSON.parse(readFileSync(join(project, ".hmcp", "backups", ".mcp.json.hmcp-backup"), "utf8"))).toEqual(JSON.parse(original));
    const client = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8"));
    expect(Object.keys(client.mcpServers)).toEqual(["hmcp"]);
    expect(client.other).toBe("kept");

    const id = res.json.registryId;
    expect(readRegistry(registryPath).servers.find((s) => s.id === id)?.config_path).toBe(gatewayYaml);
    expect(auditLines().some((r) => r.rule_id === "connect.apply" && r.component === "hmcp-web")).toBe(true);

    const clients = await api(`/api/v1/connect/clients?projectDir=${encodeURIComponent(project)}`);
    expect(clients.json.clients.find((c: any) => c.scope === "project")).toMatchObject({ alreadyAdopted: true, canRevert: true });

    const noConfirm = await api("/api/v1/connect/revert", "POST", { scope: "project", projectDir: project, purge: false });
    expect(noConfirm.status).toBe(400);

    const back = await api("/api/v1/connect/revert", "POST", { scope: "project", projectDir: project, purge: false, confirm: true });
    expect(back.status).toBe(200);
    expect(back.json.restored).toEqual(["notes"]);
    expect(back.json.leftInPlace).toContain(gatewayYaml);
    expect(back.json.registryRemoved).toBe(id);
    expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8"))).toEqual(JSON.parse(original));
    expect(existsSync(gatewayYaml)).toBe(true);
    expect(auditLines().some((r) => r.rule_id === "connect.revert")).toBe(true);
  });

  it("purges only the files adopt generated", async () => {
    const res = await api("/api/v1/connect/apply", "POST", { scope: "project", projectDir: project, confirm: true });
    expect(res.status).toBe(200);
    const dir = join(project, ".hmcp");
    writeFileSync(join(dir, "notes.txt"), "mine");
    // A policy someone rewrote is theirs now, and is not deleted.
    writeFileSync(join(dir, "policy.yaml"), "version: 1\n");

    const back = await api("/api/v1/connect/revert", "POST", { scope: "project", projectDir: project, purge: true, confirm: true });
    expect(back.status).toBe(200);
    expect(back.json.deleted).toEqual([join(dir, "gateway.yaml")]);
    expect(back.json.refusedToDelete.map((r: any) => r.path)).toEqual([join(dir, "policy.yaml")]);
    expect(existsSync(join(dir, "gateway.yaml"))).toBe(false);
    expect(existsSync(join(dir, "policy.yaml"))).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
    expect(existsSync(join(project, ".hmcp-adopt-backup.json"))).toBe(false);
    expect(existsSync(join(project, ".hmcp", "backups"))).toBe(false);
  });

  it("refuses to revert an app that was never connected", async () => {
    const res = await api("/api/v1/connect/revert", "POST", { scope: "project", projectDir: project, purge: true, confirm: true });
    expect(res.status).toBe(422);
  });

  it("refuses a registry id that is taken, before writing", async () => {
    const first = await api("/api/v1/connect/apply", "POST", { scope: "project", projectDir: project, id: "taken-id", confirm: true });
    expect(first.status).toBe(200);
    const other = mkdtempSync(join(root, "project-"));
    writeFileSync(join(other, ".mcp.json"), JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: [MOCK] } } }));
    const res = await api("/api/v1/connect/apply", "POST", { scope: "project", projectDir: other, id: "taken-id", confirm: true });
    expect(res.status).toBe(409);
    expect(existsSync(join(other, ".hmcp"))).toBe(false);
  });
});

describe("POST gateways", () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    name: "scratch",
    upstreams: [
      { name: "notes", transport: "stdio", command: process.execPath, args: [MOCK], env: { NOTES_TOKEN: SECRET } },
      { name: "remote", transport: "http", url: "https://mcp.example.com/mcp" }
    ],
    ...extra
  });

  it("writes a gateway that loads, registers it, and refuses to overwrite it", async () => {
    const res = await api("/api/v1/gateways", "POST", body({ label: "Scratch gateway" }));
    expect(res.status).toBe(200);
    const dir = join(home, ".hmcp", "gateways", "scratch");
    expect(res.json).toMatchObject({ id: "scratch", configPath: join(dir, "gateway.yaml"), policyPath: join(dir, "policy.yaml") });
    expect(JSON.stringify(res.json)).not.toContain(SECRET);

    const loaded = loadGatewayConfig(res.json.configPath);
    expect(loaded.config.upstreams.map((u) => u.name)).toEqual(["notes", "remote"]);
    expect(loaded.policy.enforcement).toBe("observe");
    expect(loaded.policy.egress.allow).toEqual(["mcp.example.com"]);
    expect(readRegistry(registryPath).servers.find((s) => s.id === "scratch")).toMatchObject({ label: "Scratch gateway" });
    expect(auditLines().some((r) => r.rule_id === "connect.create")).toBe(true);

    const before = readFileSync(res.json.configPath, "utf8");
    const again = await api("/api/v1/gateways", "POST", body({ id: "scratch-2" }));
    expect(again.status).toBe(409);
    expect(readFileSync(res.json.configPath, "utf8")).toBe(before);
  });

  it("refuses an invalid upstream and a relative folder", async () => {
    const bad = await api("/api/v1/gateways", "POST", body({ name: "bad", upstreams: [{ name: "Bad Name", transport: "stdio", command: "x" }] }));
    expect(bad.status).toBe(422);
    const rel = await api("/api/v1/gateways", "POST", body({ name: "rel", outDir: "here" }));
    expect(rel.status).toBe(422);
    expect(existsSync(join(home, ".hmcp", "gateways", "bad"))).toBe(false);
  });
});
