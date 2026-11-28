import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegistry } from "hmcp-core";
import {
  AdoptCommandError,
  AdoptRefusedError,
  adoptApply,
  adoptPlan,
  adoptRevert,
  detectClients
} from "../src/adopt-cli.js";

/**
 * The adopt engine as a library: every choice explicit, nothing asked, and
 * the result as data. The CLI's own output is covered by the other adopt
 * tests, which run through the same engine.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const MOCK = join(FIXTURES, "mock-upstream.mjs");

let root: string;
let home: string;
let project: string;
let registry: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-adoptlib-"));
  home = join(root, "home");
  project = join(root, "project");
  registry = join(root, "servers.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeProject(servers: Record<string, unknown>): void {
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2));
}

const stdio = (extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [MOCK], ...extra });
const base = () => ({ cwd: project, home, scope: "project" as const, registry, local: true });

/** Every file under the temp root with its size and mtime, to prove nothing changed. */
function snapshot(): string {
  const lines: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else lines.push(`${path} ${st.size} ${st.mtimeMs}`);
    }
  };
  walk(root);
  return lines.join("\n");
}

describe("adoptPlan", () => {
  it("reports servers, tools and verdicts, and writes nothing", async () => {
    writeProject({ notes: stdio({ env: { NOTES_TOKEN: "secret-value-123" } }) });
    const before = snapshot();
    const report = await adoptPlan(base());
    expect(snapshot()).toBe(before);

    expect(report.status).toBe("ready");
    expect(report.blocking).toEqual([]);
    expect(report.starting).toMatchObject({ mode: "observe", posture: "approve-writes", onUnclassified: "approve" });
    expect(report.upstreams.map((u) => u.name)).toEqual(["notes"]);
    expect(report.upstreams[0]!.passEnv).toEqual(["NOTES_TOKEN"]);
    expect(report.gatewayEnvNames).toEqual(["NOTES_TOKEN"]);

    const verdicts = Object.fromEntries(report.tools.map((t) => [t.name, t.verdict]));
    expect(verdicts["notes__get_note"]).toBe("run");
    expect(verdicts["notes__create_note"]).toBe("ask");
    expect(verdicts["notes__frobnicate"]).toBe("ask");
    expect(report.tools.find((t) => t.name === "notes__summarize_inbox")!.injection).not.toBeNull();
    expect(report.files).toMatchObject({
      gatewayConfig: join(project, ".hmcp", "gateway.yaml"),
      clientConfig: join(project, ".mcp.json"),
      registry
    });
    // A value is never part of the report, only its name.
    expect(JSON.stringify(report)).not.toContain("secret-value-123");
  });

  it("says plainly when copying the environment puts a secret on disk", async () => {
    writeProject({ notes: stdio({ env: { NOTES_TOKEN: "secret-value-123" } }) });
    const report = await adoptPlan({ ...base(), copyEnv: true });
    expect(report.warnings.join(" ")).toMatch(/secret value is written into gateway\.yaml/);
    expect(report.upstreams[0]!.envNames).toEqual(["NOTES_TOKEN"]);
    expect(JSON.stringify(report)).not.toContain("secret-value-123");
  });

  it("keeps each server's full command line and address, which the console redacts on its own side", async () => {
    // The CLI prints these to the person who owns the terminal; the web layer
    // (routes/connect.ts) is what strips them for a browser.
    writeProject({
      notes: stdio({ args: [MOCK, "--api-key", "sk-live-x"] }),
      remote: { type: "http", url: "http://127.0.0.1:9/mcp?token=abc" }
    });
    const report = await adoptPlan({ ...base(), allowLocalHttp: true });
    expect(report.upstreams.find((u) => u.name === "notes")!.args).toEqual([MOCK, "--api-key", "sk-live-x"]);
    expect(report.upstreams.find((u) => u.name === "remote")!.url).toBe("http://127.0.0.1:9/mcp?token=abc");
  });

  it("reports each server that would not start, rather than failing the plan", async () => {
    writeProject({ gone: { command: join(root, "no-such-binary") }, notes: stdio() });
    const report = await adoptPlan(base());
    expect(report.status).toBe("probe-failed");
    expect(report.probeFailures.map((f) => f.upstream)).toEqual(["gone"]);
    expect(report.tools.some((t) => t.upstream === "notes")).toBe(true);
    expect(report.blocking.length).toBeGreaterThan(0);
  });

  it("collects the client allow refusal under observe as blocking", async () => {
    writeProject({ notes: stdio() });
    const report = await adoptPlan({ ...base(), clientAllow: true });
    expect(report.blocking.join(" ")).toMatch(/observe mode/);
  });

  it("applies a rename given as a map", async () => {
    writeProject({ "a=b": stdio() });
    const report = await adoptPlan({ ...base(), rename: { "a=b": "renamed" } });
    expect(report.upstreams.map((u) => [u.originalName, u.name])).toEqual([["a=b", "renamed"]]);
  });
});

describe("adoptApply", () => {
  it("writes, backs up, registers, and returns what it did", async () => {
    writeProject({ notes: stdio() });
    const result = await adoptApply({ ...base(), mode: "enforce", clientAllow: true });
    expect(result.applied).toMatchObject({
      configPath: join(project, ".hmcp", "gateway.yaml"),
      replaced: ["notes"],
      wholeFileBackup: join(project, ".hmcp", "backups", ".mcp.json.hmcp-backup"),
      clientAllowAdded: { rule: "mcp__hmcp" }
    });
    expect(existsSync(join(project, ".hmcp", "backups", ".mcp.json.hmcp-backup"))).toBe(true);
    expect(readRegistry(registry).servers.map((s) => s.id)).toEqual([result.applied!.registryId]);
  });

  it("refuses, with nothing written, while anything is blocking", async () => {
    writeProject({ notes: stdio() });
    const before = snapshot();
    await expect(adoptApply({ ...base(), clientAllow: true })).rejects.toBeInstanceOf(AdoptRefusedError);
    expect(snapshot()).toBe(before);
  });

  it("will not overwrite a gateway.yaml it did not write", async () => {
    writeProject({ notes: stdio() });
    mkdirSync(join(project, ".hmcp"));
    writeFileSync(join(project, ".hmcp", "gateway.yaml"), "# mine\n");
    await expect(adoptApply(base())).rejects.toThrow(/was not written by adopt/);
    expect(readFileSync(join(project, ".hmcp", "gateway.yaml"), "utf8")).toBe("# mine\n");
  });
});

describe("adoptRevert", () => {
  it("restores, and purges only files adopt wrote", async () => {
    writeProject({ notes: stdio() });
    const applied = await adoptApply(base());
    // An edit that removes adopt's header makes the policy the person's own.
    const policy = applied.applied!.policyPath!;
    writeFileSync(policy, "version: 1\n");

    const result = await adoptRevert({ cwd: project, home, scope: "project", registry, purge: true });
    expect(result.restored).toEqual(["notes"]);
    expect(result.deleted).toEqual([applied.applied!.configPath]);
    expect(result.refusedToDelete.map((r) => r.path)).toEqual([policy]);
    expect(existsSync(policy)).toBe(true);
    expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers).toEqual({ notes: stdio() });
    expect(readRegistry(registry).servers).toEqual([]);
  });

  it("writes every backup 0600 and the backups folder 0700, and undo gives the file back its own mode (R4-2)", async () => {
    if (process.platform === "win32") return;
    const file = join(project, ".mcp.json");
    writeProject({ notes: stdio({ env: { NOTES_TOKEN: "secret-value-123" } }) });
    const { chmodSync } = await import("node:fs");
    chmodSync(file, 0o644);
    const original = readFileSync(file);
    await adoptApply(base());

    const dir = join(project, ".hmcp", "backups");
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(dir)).toBe(0o700);
    const backups = readdirSync(dir).filter((n) => n !== ".gitignore");
    expect(backups.sort()).toEqual([".mcp.json.adopt-backup.json", ".mcp.json.hmcp-backup"]);
    for (const name of backups) expect([name, mode(join(dir, name))]).toEqual([name, 0o600]);
    // The app's own file keeps the mode it had.
    expect(mode(file)).toBe(0o644);

    await adoptRevert({ cwd: project, home, scope: "project", registry, purge: true });
    expect(readFileSync(file).equals(original)).toBe(true);
    expect(mode(file)).toBe(0o644);
  });

  it("narrows a backups folder an earlier build made at 0755", async () => {
    if (process.platform === "win32") return;
    const dir = join(project, ".hmcp", "backups");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    writeProject({ notes: stdio() });
    await adoptApply(base());
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses when there is nothing to revert", async () => {
    writeProject({ notes: stdio() });
    await expect(adoptRevert({ cwd: project, home, scope: "project", registry })).rejects.toBeInstanceOf(
      AdoptCommandError
    );
  });
});

describe("detectClients", () => {
  it("lists every scope with its state", async () => {
    writeProject({ notes: stdio() });
    const before = detectClients({ cwd: project, home });
    expect(before.find((c) => c.scope === "project")).toMatchObject({ exists: true, serverCount: 1, alreadyAdopted: false, canRevert: false });
    expect(before.find((c) => c.scope === "cursor-user")).toMatchObject({ exists: false, serverCount: 0 });

    await adoptApply(base());
    const after = detectClients({ cwd: project, home });
    expect(after.find((c) => c.scope === "project")).toMatchObject({ alreadyAdopted: true, canRevert: true });
  });
});

describe("undo while another app still runs the toolbox", () => {
  it("takes away only that app's entry, and keeps the toolbox, its files and its console row", async () => {
    const { connectClient } = await import("../src/connect-client.js");
    writeProject({ notes: stdio() });
    const applied = await adoptApply(base());
    const id = readRegistry(registry).servers[0]!.id;
    // The same toolbox, connected to Claude Desktop from the console.
    await connectClient({ scope: "claude-desktop", cwd: project, home, gatewayConfigPath: applied.applied!.configPath, registryId: id });

    const result = await adoptRevert({ cwd: project, home, scope: "project", registry, purge: true });
    expect(result.stillUsedBy).toEqual(["Claude Desktop"]);
    expect(result.registryRemoved).toBeNull();
    expect(result.deleted).toEqual([]);
    expect(existsSync(applied.applied!.configPath)).toBe(true);
    expect(readRegistry(registry).servers.map((s) => s.id)).toEqual([id]);
    // The project's own server is back in its file.
    expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers).toHaveProperty("notes");
  });
});

describe("the look adopt takes before writing", () => {
  it("pins nothing and logs nothing, so the first real run is not reported as tools changed", async () => {
    // R3: status said 4 tools changed since pinned right after adopt, while
    // pin list said nothing had: the probe pinned before the pack rules existed.
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      writeProject({ notes: stdio() });
      await adoptPlan(base());
      expect(existsSync(join(home, ".hmcp", "approvals.sqlite"))).toBe(false);
      expect(existsSync(join(home, ".hmcp", "audit.jsonl"))).toBe(false);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = saved.USERPROFILE;
    }
  });
});

describe("the backups warning", () => {
  it("is raised for a key, not for a file path (UT5)", async () => {
    writeProject({ notes: stdio({ env: { MEMORY_FILE_PATH: "/tmp/memory.jsonl" } }) });
    const quiet = await adoptPlan(base());
    expect(quiet.warnings.join(" ")).not.toMatch(/password or key/);

    writeProject({ notes: stdio({ env: { NOTES_TOKEN: "secret-value-123" } }) });
    const loud = await adoptPlan(base());
    expect(loud.warnings.join(" ")).toMatch(/password or key written out in the app's settings \(NOTES_TOKEN\)/);
  });
});

describe("naming a toolbox for its app", () => {
  it("names Cursor's toolbox for Cursor, in a folder of its own under ~/.hmcp (UT5)", async () => {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { notes: stdio() } }));
    const applied = await adoptApply({ cwd: home, home, scope: "cursor-user", registry, local: true });
    expect(applied.applied!.configPath).toBe(join(home, ".hmcp", "cursor", "gateway.yaml"));
    expect(readFileSync(applied.applied!.configPath, "utf8")).toMatch(/^name: cursor$/m);
  });
});
