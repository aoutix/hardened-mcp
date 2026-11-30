import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ApprovalStore, HttpError, SecretStore, decide, parsePolicy, readRegistry, type Policy, type Rule } from "hmcp-core";
import { UpstreamSchema, draftFromCatalog, catalogEntry, loadGatewayConfig, materializeDraft, type ProbeOutcome } from "hmcp-gateway";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores, loadServer } from "../src/model/server.js";
import { packRulesFor, runProbe } from "../src/model/probe.js";
import { checkLines, githubRoutes, loosenedTools, type GithubProbe } from "../src/routes/github.js";

/**
 * Making hmcp the only way to change GitHub, over the console's own HTTP
 * server: the doors (no values in them), Claude Code's block and its undo,
 * the "I've done this" answers, the switch to GitHub's address that can make
 * changes, and "Check it works".
 *
 * Its own HOME, set before anything reads a path, so the real
 * `~/.claude/settings.json`, `~/.config/gh` and `~/.hmcp` are never touched.
 * GitHub is never reached: the probe the GitHub routes use is pointed at a
 * GitHub-like server started from a fixture, through the console's real
 * probe, so the tools it lists are graded by the real gateway and policy.
 */

/*
 * gateway.yaml's commit, wrapped so one test can make it fail after
 * policy.yaml was written, with someone else's edit landing in between.
 */
const commitState: { hook: (() => void) | null } = { hook: null };
vi.mock("../src/model/gateway-config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/model/gateway-config.js")>();
  return {
    ...real,
    commitGatewayText: (args: Parameters<typeof real.commitGatewayText>[0]) => {
      const hook = commitState.hook;
      commitState.hook = null;
      hook?.();
      return real.commitGatewayText(args);
    }
  };
});

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "github-like-upstream.mjs");
const TOKEN = "test-token-github-doors-abcdefgh";
const SECRET = ["gh", "p_", "consoleDoorsValueNeverShown", "987654321"].join("");
const READONLY = "https://api.githubcopilot.com/mcp/readonly";

let root: string;
let home: string;
let project: string;
let registryPath: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", "USERPROFILE", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"];

const probeState: { calls: string[]; fail: boolean; during: (() => void) | null; extra: string | null } = {
  calls: [],
  fail: false,
  during: null,
  extra: null
};

/** Stands the fixture in for whatever address the toolbox has, and records which address was asked for. */
const probe: GithubProbe = async (spec, loaded) => {
  probeState.calls.push(spec.transport === "http" ? spec.url : spec.command);
  probeState.during?.();
  if (probeState.fail) {
    return { ok: false, problem: { code: "network", message: "no answer from the server" }, tools: [], resources: 0, prompts: 0, findings: [], elapsedMs: 1 } as ProbeOutcome;
  }
  const stand = UpstreamSchema.parse({
    name: spec.name,
    transport: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    ...(probeState.extra ? { env: { GH_FIXTURE_EXTRA: probeState.extra } } : {})
  });
  return runProbe(stand, { policy: loaded.policy, secrets: new SecretStore(), cwd: loaded.cwd });
};

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = mkdtempSync(join(tmpdir(), "hmcp-github-doors-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  for (const key of ENV_KEYS.slice(2)) delete process.env[key];
  registryPath = join(root, "servers.json");
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");

  const routes = () => [...githubRoutes({ registryPath }, { probe }), ...buildRoutes({ registryPath })];
  const make = (p: number) => createConsoleServer({ routes: routes(), token: TOKEN, uiDir, port: p, actor: "tester" });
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
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(() => {
  project = mkdtempSync(join(root, "project-"));
  probeState.calls = [];
  probeState.fail = false;
  probeState.during = null;
  probeState.extra = null;
});

async function api(path: string, method = "GET", body?: unknown, withCsrf = true): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    if (withCsrf) headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}

let made = 0;
/** A protecting toolbox with GitHub's hosted server at its read-only address. */
async function githubToolbox(
  url = READONLY,
  extra: { posture?: string; mode?: string; headers?: Record<string, string> } = {}
): Promise<{ id: string; dir: string }> {
  const name = `gh${++made}`;
  const r = await api("/api/v1/gateways", "POST", {
    name,
    upstreams: [{ name: "github", transport: "http", url, ...(extra.headers ? { headers: extra.headers } : {}) }],
    mode: extra.mode ?? "enforce",
    posture: extra.posture ?? "approve-writes"
  });
  expect(r.status).toBe(200);
  return { id: r.json.id, dir: dirname(r.json.configPath) };
}

const doorsUrl = () => `/api/v1/github-doors?projectDir=${encodeURIComponent(project)}`;
const serverOf = async (id: string) => (await api(doorsUrl())).json.servers.find((s: any) => s.gatewayId === id);
const rulesIn = (dir: string): Rule[] => parseYaml(readFileSync(join(dir, "policy.yaml"), "utf8")).rules ?? [];
const auditOf = async (id: string) => (await api(`/api/v1/servers/${id}/audit?limit=50`)).json.records as any[];

describe("GET /github-doors", () => {
  it("lists the doors and the toolboxes' GitHub servers, without a single value", async () => {
    process.env["GITHUB_TOKEN"] = SECRET;
    mkdirSync(join(home, ".config", "gh"), { recursive: true });
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), `github.com:\n    oauth_token: ${SECRET}\n`);
    try {
      const { id } = await githubToolbox();
      const r = await api(doorsUrl());
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(SECRET);
      const byId = Object.fromEntries(r.json.doors.map((d: any) => [d.id, d]));
      expect(byId["env-token"]).toMatchObject({ state: "open" });
      expect(byId["env-token"].detail).toContain("GITHUB_TOKEN");
      expect(byId["gh-login"].state).toBe("open");
      expect(byId["claude-connector"].state).toBe("unknown");
      expect(r.json.servers.find((s: any) => s.gatewayId === id)).toMatchObject({ upstream: "github", access: "readonly" });
    } finally {
      delete process.env["GITHUB_TOKEN"];
      rmSync(join(home, ".config"), { recursive: true, force: true });
    }
  });
});

describe("POST /github-doors/claude-code", () => {
  it("is refused without the CSRF header, and changes nothing", async () => {
    const r = await api("/api/v1/github-doors/claude-code", "POST", { scope: "user", close: true, confirm: true }, false);
    expect(r.status).toBe(403);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  });

  it("needs confirm: true", async () => {
    const r = await api("/api/v1/github-doors/claude-code", "POST", { scope: "user", close: true });
    expect(r.status).toBe(400);
  });

  it("blocks GitHub in Claude Code for every project, records it by rule name, and undo takes it back out", async () => {
    const { id } = await githubToolbox();
    const settings = join(home, ".claude", "settings.json");
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ model: "opus", permissions: { deny: ["Bash(rm:*)"] } }, null, 2) + "\n");

    const closed = await api("/api/v1/github-doors/claude-code", "POST", { scope: "user", projectDir: project, close: true, confirm: true });
    expect(closed.status).toBe(200);
    expect(closed.json.changed).toEqual(["Bash(gh:*)", "Bash(git push:*)", "WebFetch(domain:api.github.com)"]);
    expect(closed.json.doors.find((d: any) => d.id === "claude-code-terminal")).toMatchObject({ state: "harder", undoable: ["user"] });
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      model: "opus",
      permissions: { deny: ["Bash(rm:*)", "Bash(gh:*)", "Bash(git push:*)", "WebFetch(domain:api.github.com)"] }
    });

    const record = (await auditOf(id)).find((r) => r.rule_id === "github.claude-code.block");
    expect(record).toBeDefined();
    expect(record.args_redacted).toEqual({ scope: "user", settings_file: settings, rules: closed.json.changed });
    expect(JSON.stringify(record)).not.toContain("opus");

    const undone = await api("/api/v1/github-doors/claude-code", "POST", { scope: "user", projectDir: project, close: false, confirm: true });
    expect(undone.status).toBe(200);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ model: "opus", permissions: { deny: ["Bash(rm:*)"] } });
    expect((await auditOf(id)).some((r) => r.rule_id === "github.claude-code.unblock")).toBe(true);
  });

  it("refuses a settings file that isn't valid JSON, leaving it as it was", async () => {
    const settings = join(project, ".claude", "settings.local.json");
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, "{ oops");
    const r = await api("/api/v1/github-doors/claude-code", "POST", { scope: "project", projectDir: project, close: true, confirm: true });
    expect(r.status).toBe(422);
    expect(r.json.error.message).toMatch(/isn't valid JSON at line 1; fix it in a text editor\. Nothing was changed\./);
    expect(readFileSync(settings, "utf8")).toBe("{ oops");
  });
});

describe("POST /github-doors/confirm", () => {
  it("remembers 'I've done this' for a door only a person can close, and refuses it for one that is checked", async () => {
    const r = await api("/api/v1/github-doors/confirm", "POST", { door: "github-app-access", done: true });
    expect(r.status).toBe(200);
    expect(r.json.doors.find((d: any) => d.id === "github-app-access")).toMatchObject({ state: "closed", confirmed: true });
    expect((await api("/api/v1/github-doors/confirm", "POST", { door: "github-app-access", done: false })).json.doors.find((d: any) => d.id === "github-app-access").state).toBe("unknown");
    expect((await api("/api/v1/github-doors/confirm", "POST", { door: "env-token", done: true })).status).toBe(422);
  });
});

describe("switching GitHub to the address that can make changes", () => {
  it("writes the GitHub pack's rules first, then the address; the policy only gains rules", async () => {
    const { id, dir } = await githubToolbox();
    const before = rulesIn(dir);
    const policyBefore = parseYaml(readFileSync(join(dir, "policy.yaml"), "utf8"));
    const s = await serverOf(id);

    const r = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: s.digest, confirm: true });
    expect(r.status).toBe(200);
    expect(r.json.changed).toBe(true);
    // The tools were listed at the new address, not the read-only one.
    expect(probeState.calls).toEqual(["https://api.githubcopilot.com/mcp/"]);
    expect(loadGatewayConfig(join(dir, "gateway.yaml")).config.upstreams[0]).toMatchObject({ url: "https://api.githubcopilot.com/mcp/" });

    const after = rulesIn(dir);
    const byId = Object.fromEntries(after.map((rule) => [rule.id, rule]));
    expect(byId["pack-github-create_or_update_file"]).toMatchObject({ decision: "approve", match: "github__create_or_update_file" });
    expect(byId["pack-github-push_files"]).toMatchObject({ decision: "approve" });
    expect(byId["pack-github-merge_pull_request"]).toMatchObject({ decision: "approve", effect: "destructive" });
    expect(byId["pack-github-get_file_contents"]).toMatchObject({ decision: "allow", effect: "read" });
    // Nothing the server didn't offer, and every rule that was there before is still there, unchanged.
    expect(byId["pack-github-create_issue"]).toBeUndefined();
    for (const rule of before) expect(after).toContainEqual(rule);
    // Only rules were added: every other setting of the policy is as it was.
    const policyAfter = parseYaml(readFileSync(join(dir, "policy.yaml"), "utf8"));
    expect({ ...policyAfter, rules: undefined }).toEqual({ ...policyBefore, rules: undefined });

    const record = (await auditOf(id)).find((x) => x.rule_id === "github.changes.on");
    expect(record.args_redacted).toMatchObject({ upstream: "github", access: "changes" });
    expect(record.args_redacted.rules_written).toContain("pack-github-push_files");

    // Again: already switched, nothing written.
    const again = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: (await serverOf(id)).digest, confirm: true });
    expect(again.json.changed).toBe(false);
  });

  it("refuses when gateway.yaml was edited since it was read, before anything is written", async () => {
    const { id, dir } = await githubToolbox();
    const s = await serverOf(id);
    const gatewayBefore = readFileSync(join(dir, "gateway.yaml"), "utf8");
    const policyBefore = readFileSync(join(dir, "policy.yaml"), "utf8");

    const stale = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: "0".repeat(64), confirm: true });
    expect(stale.status).toBe(409);
    expect(probeState.calls).toEqual([]);

    // An edit made while the server was being asked for its tools also wins.
    probeState.during = () => writeFileSync(join(dir, "gateway.yaml"), `${gatewayBefore}# edited meanwhile\n`);
    const raced = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: s.digest, confirm: true });
    expect(raced.status).toBe(409);
    expect(readFileSync(join(dir, "gateway.yaml"), "utf8")).toBe(`${gatewayBefore}# edited meanwhile\n`);
    expect(readFileSync(join(dir, "policy.yaml"), "utf8")).toBe(policyBefore);
  });

  it("without a list from GitHub, writes only the rules that make changes ask first", async () => {
    const { id, dir } = await githubToolbox();
    probeState.fail = true;
    const r = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: (await serverOf(id)).digest, confirm: true });
    expect(r.status).toBe(200);
    expect(r.json.note).toMatch(/only the rules that make changes ask first/);
    const ids = rulesIn(dir).map((rule) => rule.id);
    expect(ids).toContain("pack-github-push_files");
    expect(rulesIn(dir).filter((rule) => rule.id.startsWith("pack-github-")).every((rule) => rule.decision === "approve")).toBe(true);
  });

  it("refuses an address that isn't GitHub's hosted one", async () => {
    const { id } = await githubToolbox("https://github.example.com/mcp");
    const r = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: (await serverOf(id)).digest, confirm: true });
    expect(r.status).toBe(422);
  });

  it("back to only looking puts the read-only address back and leaves the rules", async () => {
    const { id, dir } = await githubToolbox();
    await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: (await serverOf(id)).digest, confirm: true });
    const rules = rulesIn(dir);
    const r = await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: false, expectedDigest: (await serverOf(id)).digest, confirm: true });
    expect(r.status).toBe(200);
    expect(loadGatewayConfig(join(dir, "gateway.yaml")).config.upstreams[0]).toMatchObject({ url: READONLY });
    expect(rulesIn(dir)).toEqual(rules);
    expect((await auditOf(id)).some((x) => x.rule_id === "github.changes.off")).toBe(true);
  });
});

describe("Check it works", () => {
  it("passes once changes are on: it connects, offers change tools, and each one asks first", async () => {
    const { id } = await githubToolbox();
    await api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: (await serverOf(id)).digest, confirm: true });
    const r = await api(`/api/v1/servers/${id}/github/github/check`, "POST", {});
    expect(r.status).toBe(200);
    expect(r.json.lines).toEqual([
      { ok: true, text: "The GitHub server connects." },
      { ok: true, text: "It offers 3 tools that make changes, such as create_or_update_file, push_files, merge_pull_request." },
      { ok: true, text: "Each change waits for you to say yes before it runs." }
    ]);
    expect(r.json.note).toContain("https://github.com/settings/personal-access-tokens");
  });

  it("fails on the read-only address, and when the server doesn't connect", async () => {
    const { id } = await githubToolbox();
    const readonly = await api(`/api/v1/servers/${id}/github/github/check`, "POST", {});
    expect(readonly.json.lines[1]).toMatchObject({ ok: false });
    expect(readonly.json.lines[1].text).toMatch(/can only look/);

    probeState.fail = true;
    const down = await api(`/api/v1/servers/${id}/github/github/check`, "POST", {});
    expect(down.json.lines).toEqual([{ ok: false, text: "It didn't connect: no answer from the server" }]);
  });
});

describe("GitHub added from the catalog", () => {
  /*
   * The catalog names a pack only once a captured run of the real server has
   * seen every tool in it (catalog.test.ts). GitHub's hosted server has now
   * been captured (fixtures/github.tools.json), so adding GitHub from the
   * catalog writes the pack's rules. Looking stays the default: a new
   * toolbox starts only watching, where "ask first" is recorded and not
   * applied, so the full address would let changes run unasked until
   * protection is on.
   */
  it("names the GitHub pack, starts only looking, and holds GitHub's current change tools", async () => {
    const draft = draftFromCatalog(catalogEntry("github")!, "hosted");
    expect(draft.pack).toBe("github");
    const materialized = materializeDraft(draft, { token: ["github_pat_", "A".repeat(40)].join("") });
    expect(materialized.packId).toBe("github");
    expect(JSON.stringify(materialized)).toContain("https://api.githubcopilot.com/mcp/readonly");
    const local = materializeDraft(draftFromCatalog(catalogEntry("github")!, "local"), { token: ["github_pat_", "A".repeat(40)].join("") });
    expect(JSON.stringify(local)).toMatch(/"GITHUB_READ_ONLY":"true"/);

    const pack = await packRulesFor({
      packId: "github",
      upstreamName: "github",
      namespace: true,
      toolNames: ["get_file_contents", "issue_read", "run_secret_scanning", "issue_write", "create_or_update_file", "push_files", "delete_file", "merge_pull_request"],
      within: undefined
    });
    expect(Object.fromEntries(pack!.rules.map((r) => [r.match, [r.effect, r.decision]]))).toEqual({
      github__get_file_contents: ["read", "allow"],
      github__issue_read: ["read", "allow"],
      // Marked read-only by GitHub, but it sends content out and can bring
      // found secrets back, so it asks first.
      github__run_secret_scanning: ["write", "approve"],
      github__issue_write: ["write", "approve"],
      github__create_or_update_file: ["write", "approve"],
      github__push_files: ["write", "approve"],
      github__delete_file: ["destructive", "approve"],
      github__merge_pull_request: ["destructive", "approve"]
    });
  });

  it("puts every tool GitHub's recorded run lists in the pack, and calls a tool a read only where GitHub does", async () => {
    // The pack can't drift from the server again unnoticed: a tool GitHub
    // adds shows up here as missing, and a change tool listed as a read fails.
    const fixture = JSON.parse(
      readFileSync(join(fileURLToPath(new URL("../../gateway/catalog/fixtures/github.tools.json", import.meta.url))), "utf8")
    ) as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    const pack = await packRulesFor({
      packId: "github",
      upstreamName: "github",
      namespace: false,
      toolNames: fixture.tools.map((t) => t.name),
      within: undefined
    });
    const byName = new Map(pack!.rules.map((r) => [r.match, r]));
    for (const t of fixture.tools) {
      const rule = byName.get(t.name);
      expect(rule, t.name).toBeDefined();
      if (rule!.effect === "read") expect(t.annotations?.readOnlyHint, `${t.name} is a read in the pack`).toBe(true);
      else expect(rule!.decision, t.name).toBe("approve");
    }
  });
});

/* ------------------------------------------------- review fixes (round 2) */

const FIXTURE_TOOLS = ["get_file_contents", "list_issues", "create_or_update_file", "push_files", "merge_pull_request"];
const policyOf = (dir: string): Policy => parsePolicy(parseYaml(readFileSync(join(dir, "policy.yaml"), "utf8")), "policy.yaml");
/** A rule written by the person, after whatever the toolbox already had. */
function addUserRule(dir: string, rule: Record<string, unknown>): void {
  const path = join(dir, "policy.yaml");
  const doc = parseYaml(readFileSync(path, "utf8"));
  doc.rules = [...(doc.rules ?? []), rule];
  writeFileSync(path, stringifyYaml(doc));
}
/** Decided as the gateway would: with the effect it reads from each fixture tool's name. */
const verdict = (policy: Policy, tool: string) =>
  decide({ tool: `github__${tool}`, effect: /^(get|list)_/.test(tool) ? "read" : "write", policy, argsUnknown: true }).kind;
const switchOn = async (id: string) =>
  api(`/api/v1/servers/${id}/github/github/changes`, "POST", { allow: true, expectedDigest: (await serverOf(id)).digest, confirm: true });

describe("review 1: the switch never loosens a rule the person wrote", () => {
  for (const decision of ["deny", "approve"] as const) {
    it(`leaves a github__* ${decision} rule deciding every GitHub tool`, async () => {
      const { id, dir } = await githubToolbox();
      addUserRule(dir, { id: "mine", match: "github__*", decision });
      const before = policyOf(dir);
      const r = await switchOn(id);
      expect(r.status).toBe(200);
      const after = policyOf(dir);
      for (const tool of FIXTURE_TOOLS) expect(verdict(after, tool), tool).toBe(verdict(before, tool));
      expect(verdict(after, "get_file_contents")).toBe(decision);
    });
  }

  it("names every tool whose decision would get less strict", () => {
    const base = { version: 1, defaults: { mode: "approve-writes" } };
    const before = parsePolicy({ ...base, rules: [{ id: "mine", match: "github__*", decision: "approve" }] });
    const after = parsePolicy({
      ...base,
      rules: [
        { id: "pack-github-get_file_contents", match: "github__get_file_contents", effect: "read", decision: "allow" },
        { id: "mine", match: "github__*", decision: "approve" }
      ]
    });
    expect(loosenedTools(before, after, ["github__get_file_contents", "github__push_files"])).toEqual(["github__get_file_contents"]);
    expect(loosenedTools(before, before, ["github__get_file_contents"])).toEqual([]);
  });
});

const HOSTED = "https://api.githubcopilot.com/mcp/";
/** "Check it works", so the console knows the server's real tools. */
const checkIt = async (id: string) => {
  const r = await api(`/api/v1/servers/${id}/github/github/check`, "POST", {});
  expect(r.status).toBe(200);
  return r;
};

describe("review 3: what the card says follows the toolbox's real state", () => {
  it("waits for you under 'Ask before changes' with protection on", async () => {
    const { id } = await githubToolbox(HOSTED);
    await checkIt(id);
    expect((await serverOf(id)).changes).toEqual({ kind: "waits", posture: "approve-writes", preApproved: false });
  });

  it("is refused under 'Only let it look'", async () => {
    const { id } = await githubToolbox(HOSTED, { posture: "read-only" });
    await checkIt(id);
    expect((await serverOf(id)).changes).toMatchObject({ kind: "refused", posture: "read-only" });
  });

  it("runs without asking while the toolbox only watches", async () => {
    const { id } = await githubToolbox(READONLY, { mode: "observe" });
    expect((await serverOf(id)).changes).toMatchObject({ kind: "observe" });
  });

  it("says when a pre-approval lets some changes run without asking", async () => {
    const { id } = await githubToolbox(HOSTED);
    await checkIt(id);
    const g = await api(`/api/v1/servers/${id}/grants`, "POST", { tool_match: "github__push_files", ttl_seconds: 3600, reason: "testing" });
    expect(g.status).toBe(200);
    expect((await serverOf(id)).changes).toMatchObject({ kind: "waits", preApproved: true });
  });
});

/* ------------------------------------------------- re-review fixes (round 3) */

const TENANT = { field: "org_id", source: { kind: "env", name: "HMCP_TEST_GITHUB_ORG" }, required: true };
/** A policy that scopes every call to a tenant, as a hosted toolbox would. */
function addTenant(dir: string, tenant: Record<string, unknown> = { field: "org_id", source: { kind: "static", value: "acme" } }): void {
  const path = join(dir, "policy.yaml");
  const doc = parseYaml(readFileSync(path, "utf8"));
  doc.tenant = tenant;
  writeFileSync(path, stringifyYaml(doc));
}

describe("re-review A: a toolbox that requires a tenant", () => {
  it("still sees a pack rule that would loosen a rule the person wrote", () => {
    const base = { version: 1, defaults: { mode: "approve-writes" }, tenant: TENANT };
    const before = parsePolicy({ ...base, rules: [{ id: "mine", match: "github__*", decision: "deny" }] });
    const after = parsePolicy({
      ...base,
      rules: [
        { id: "pack-github-get_file_contents", match: "github__get_file_contents", effect: "read", decision: "allow" },
        { id: "mine", match: "github__*", decision: "deny" }
      ]
    });
    expect(loosenedTools(before, after, [{ name: "github__get_file_contents", effect: "read" }])).toEqual(["github__get_file_contents"]);
  });

  it("keeps a github__* deny rule deciding every tool through the switch", async () => {
    const { id, dir } = await githubToolbox();
    addTenant(dir);
    addUserRule(dir, { id: "mine", match: "github__*", decision: "deny" });
    const before = policyOf(dir);
    expect((await switchOn(id)).status).toBe(200);
    const after = policyOf(dir);
    const scoped = (policy: Policy, tool: string) =>
      decide({ tool: `github__${tool}`, effect: /^(get|list)_/.test(tool) ? "read" : "write", policy, argsUnknown: true, tenant: { expected: "acme" } }).kind;
    for (const tool of FIXTURE_TOOLS) expect(scoped(after, tool), tool).toBe(scoped(before, tool));
  });

  it("doesn't call changes refused just because no tenant is named", async () => {
    const { id, dir } = await githubToolbox(HOSTED);
    addTenant(dir);
    await checkIt(id);
    expect((await serverOf(id)).changes).toMatchObject({ kind: "waits" });
  });
});

describe("re-review B: the card grades the server's real tools, never the pack's guess", () => {
  it("says it hasn't checked yet when no tool list is known", async () => {
    const { id } = await githubToolbox(HOSTED);
    expect((await serverOf(id)).changes).toMatchObject({ kind: "unchecked" });
  });

  it("names a real tool a person's rule lets run, from the last Check it works", async () => {
    const { id, dir } = await githubToolbox(HOSTED);
    // The person's own rule says what it is and lets it run (a rule without an effect leaves an unclassified tool asking).
    addUserRule(dir, { id: "mine", match: "github__issue_write", effect: "write", decision: "allow" });
    probeState.extra = "issue_write";
    await checkIt(id);
    expect((await serverOf(id)).changes).toMatchObject({ kind: "runs", tools: ["issue_write"] });
  });

  it("names an unclassified real tool that is refused, from the toolbox's published tool list", async () => {
    const { id, dir } = await githubToolbox(HOSTED);
    const policyPath = join(dir, "policy.yaml");
    const doc = parseYaml(readFileSync(policyPath, "utf8"));
    doc.defaults = { ...(doc.defaults ?? {}), on_unclassified: "deny" };
    writeFileSync(policyPath, stringifyYaml(doc));
    const loaded = loadServer(readRegistry(registryPath).servers.find((s) => s.id === id)!);
    const store = new ApprovalStore(loaded.storePath, loaded.cwd);
    const tool = (name: string, effect: "read" | "write" | null) => ({
      tool: `github__${name}`,
      upstream: "github",
      effect,
      effectSource: effect ? "name" : "unclassified",
      description: "",
      rawDescription: "",
      inputSchema: { type: "object" },
      hidden: false,
      injection: null
    });
    store.publishInventory(loaded.component, process.pid, [tool("get_file_contents", "read"), tool("push_files", "write"), tool("frobnicate", null)]);
    store.close();
    // push_files waits for the person; frobnicate, which nothing classified, is refused.
    expect((await serverOf(id)).changes).toMatchObject({ kind: "partly-refused", tools: ["frobnicate"] });
  });
});

describe("re-review C: reading the doors creates nothing", () => {
  it("doesn't create a toolbox's approvals database on a GET", async () => {
    const { id, dir } = await githubToolbox(HOSTED);
    // Its own store, so no other test in this file has made it already.
    const policyPath = join(dir, "policy.yaml");
    const doc = parseYaml(readFileSync(policyPath, "utf8"));
    doc.approvals = { ...(doc.approvals ?? {}), store_path: join(dir, "own-approvals.sqlite") };
    writeFileSync(policyPath, stringifyYaml(doc));
    const loaded = loadServer(readRegistry(registryPath).servers.find((s) => s.id === id)!);
    expect(loaded.storePath).toBe(join(dir, "own-approvals.sqlite"));
    expect(existsSync(loaded.storePath)).toBe(false);
    await api(doorsUrl());
    expect(existsSync(loaded.storePath)).toBe(false);
  });
});

describe("policy.yaml edited while GitHub's tools are listed", () => {
  it("is refused before anything is written, keeping that edit", async () => {
    const { id, dir } = await githubToolbox();
    const policyPath = join(dir, "policy.yaml");
    const gatewayBefore = readFileSync(join(dir, "gateway.yaml"), "utf8");
    probeState.during = () => appendFileSync(policyPath, "# edited meanwhile\n");
    const r = await switchOn(id);
    expect(r.status).toBe(409);
    expect(r.json.error.message).toMatch(/policy\.yaml changed while GitHub's tools were being listed/);
    expect(readFileSync(policyPath, "utf8").endsWith("# edited meanwhile\n")).toBe(true);
    expect(readFileSync(policyPath, "utf8")).not.toContain("pack-github-");
    expect(readFileSync(join(dir, "gateway.yaml"), "utf8")).toBe(gatewayBefore);
  });
});

describe("review 4: the self-check grades every tool it sees", () => {
  const upstream = UpstreamSchema.parse({ name: "github", transport: "http", url: "https://api.githubcopilot.com/mcp/" });
  const tool = (name: string, effect: "read" | "write" | "destructive" | "unknown") => ({
    name,
    exposedName: `github__${name}`,
    description: "",
    effect,
    verdict: "ask" as const
  });
  const outcome = (tools: ReturnType<typeof tool>[]): ProbeOutcome => ({ ok: true, tools, resources: 0, prompts: 0, findings: [], elapsedMs: 1 });
  const policy = (mode: string) => parsePolicy({ version: 1, enforcement: "enforce", defaults: { mode } });

  it("flags a 'read' whose name says it changes something, and lists unclassified tools with their decision", () => {
    const lines = checkLines(
      outcome([tool("get_file_contents", "read"), tool("star_repository", "read"), tool("frobnicate", "unknown"), tool("push_files", "write")]),
      upstream,
      policy("approve-writes")
    );
    expect(lines.some((l) => !l.ok && /star_repository/.test(l.text) && /name says it changes/.test(l.text))).toBe(true);
    // A bare policy refuses what nothing classified (on_unclassified: deny), and the line says so.
    expect(lines.some((l) => /frobnicate \(is refused\)/.test(l.text) && /aren't classified/.test(l.text))).toBe(true);
    expect(lines.every((l) => l.ok)).toBe(false);
  });

  it("is green when every change is refused, and says so", () => {
    const lines = checkLines(outcome([tool("get_file_contents", "read"), tool("push_files", "write")]), upstream, policy("read-only"));
    expect(lines.every((l) => l.ok)).toBe(true);
    expect(lines.some((l) => /refused/.test(l.text) && /push_files/.test(l.text))).toBe(true);
  });
});

describe("review 5: a project's settings file and git", () => {
  it("says when the project's local settings file isn't kept out of git, without editing .gitignore", async () => {
    mkdirSync(join(project, ".git"));
    const r = await api("/api/v1/github-doors/claude-code", "POST", { scope: "project", projectDir: project, close: true, confirm: true });
    expect(r.status).toBe(200);
    expect(r.json.projectNote).toMatch(/isn't kept out of git/);
    expect(existsSync(join(project, ".gitignore"))).toBe(false);
  });
});

describe("review 7: policy.yaml and the read-only header", () => {
  it("doesn't put the policy back over an edit someone made meanwhile, and says so", async () => {
    const { id, dir } = await githubToolbox();
    const policyPath = join(dir, "policy.yaml");
    commitState.hook = () => {
      appendFileSync(policyPath, "# someone else's edit\n");
      throw new HttpError(422, "unprocessable", "refused for the test");
    };
    const r = await switchOn(id);
    expect(r.status).toBe(409);
    expect(r.json.error.message).toMatch(/policy\.yaml was changed by someone else.*left as it is/);
    const text = readFileSync(policyPath, "utf8");
    expect(text.endsWith("# someone else's edit\n")).toBe(true);
  });

  it("treats a server sent X-MCP-Readonly as read-only, and won't switch it by address", async () => {
    const { id } = await githubToolbox("https://api.githubcopilot.com/mcp/", { headers: { "X-MCP-Readonly": "true" } });
    expect((await serverOf(id)).access).toBe("readonly");
    const r = await switchOn(id);
    expect(r.status).toBe(422);
    expect(r.json.error.message).toMatch(/X-MCP-Readonly/);
  });
});
