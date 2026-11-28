import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { readRegistry, writeRegistry } from "hmcp-core";
import { adoptApply, adoptRevert, detectClients } from "../src/adopt-cli.js";
import { scopeTargets } from "../src/client-config.js";
import { connectClient, pathFor, stableNodePath } from "../src/connect-client.js";

/**
 * Connecting a console-built toolbox to an app: one entry added beside the
 * app's own servers, runnable from an app with a minimal PATH, and undone
 * without touching the toolbox's files.
 */

let root: string;
let home: string;
let project: string;
let gatewayDir: string;
let gatewayYaml: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-connect-"));
  home = join(root, "home");
  project = join(root, "project");
  gatewayDir = join(home, ".hmcp", "gateways", "main");
  mkdirSync(project, { recursive: true });
  mkdirSync(gatewayDir, { recursive: true });
  gatewayYaml = join(gatewayDir, "gateway.yaml");
  writeFileSync(gatewayYaml, "# Created in the hardened-mcp console.\nversion: 1\nname: main\npolicy: ./policy.yaml\nupstreams: []\n");
  writeFileSync(join(gatewayDir, "policy.yaml"), "# Created in the hardened-mcp console.\nversion: 1\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const desktopFile = () => join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;

describe("new scopes", () => {
  it("knows where VS Code (all projects) and Windsurf keep servers, per platform", () => {
    const at = (platform: string) =>
      Object.fromEntries(scopeTargets({ cwd: project, home, platform }).map((t) => [t.scope, t]));
    expect(at("darwin")["vscode-user"]!.path).toBe(join(home, "Library", "Application Support", "Code", "User", "mcp.json"));
    expect(at("win32")["vscode-user"]!.path).toBe(join(home, "AppData", "Roaming", "Code", "User", "mcp.json"));
    expect(at("linux")["vscode-user"]!.path).toBe(join(home, ".config", "Code", "User", "mcp.json"));
    expect(at("linux")["vscode-user"]!.key).toBe("servers");
    for (const platform of ["darwin", "win32", "linux"]) {
      expect(at(platform)["windsurf"]!.path).toBe(join(home, ".codeium", "windsurf", "mcp_config.json"));
      expect(at(platform)["windsurf"]!.key).toBe("mcpServers");
    }
  });

  it("reports an app as installed when its folder is there, even with no servers", () => {
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
    const byScope = Object.fromEntries(detectClients({ cwd: project, home, platform: "darwin" }).map((c) => [c.scope, c]));
    expect(byScope["windsurf"]).toMatchObject({ installed: true, serverCount: 0, exists: false });
    expect(byScope["claude-desktop"]!.installed).toBe(false);
  });
});

describe("connectClient", () => {
  it("adds one entry with absolute paths and an explicit PATH, beside the app's own servers", async () => {
    mkdirSync(join(home, "Library", "Application Support", "Claude"), { recursive: true });
    writeFileSync(desktopFile(), JSON.stringify({ mcpServers: { mine: { command: "uvx", args: ["thing"] } }, other: 1 }));

    const result = await connectClient({
      scope: "claude-desktop",
      cwd: project,
      home,
      platform: "darwin",
      gatewayConfigPath: gatewayYaml,
      pathDirs: ["/opt/tools/bin"]
    });
    expect(result).toMatchObject({ configPath: desktopFile(), entryName: "hmcp", alreadyConnected: false });
    expect(result.restartHint).toMatch(/Quit Claude Desktop/);

    const written = read(desktopFile());
    expect(written.other).toBe(1);
    expect(written.mcpServers.mine).toEqual({ command: "uvx", args: ["thing"] });
    const entry = written.mcpServers.hmcp;
    expect(isAbsolute(entry.command)).toBe(true);
    expect(entry.args.slice(-3)).toEqual(["serve", "-c", gatewayYaml]);
    for (const arg of entry.args.slice(0, -3)) if (!arg.startsWith("-") && !arg.startsWith("hmcp-gateway@")) expect(isAbsolute(arg)).toBe(true);
    const path: string[] = entry.env.PATH.split(":");
    expect(path[0]).toBe("/opt/tools/bin");
    expect(path).toContain("/usr/bin");
    expect(existsSync(`${desktopFile()}.hmcp-backup`)).toBe(true);
  });

  it("writes VS Code's own shape", async () => {
    const result = await connectClient({ scope: "vscode-user", cwd: project, home, platform: "linux", gatewayConfigPath: gatewayYaml });
    const entry = read(result.configPath).servers.hmcp;
    expect(entry.type).toBe("stdio");
    expect(result.restartHint).toMatch(/MCP: List Servers/);
  });

  it("is idempotent: a second call finds the entry and writes nothing", async () => {
    const first = await connectClient({ scope: "windsurf", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const before = readFileSync(first.configPath, "utf8");
    const second = await connectClient({ scope: "windsurf", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(second).toMatchObject({ alreadyConnected: true, entryName: "hmcp" });
    expect(readFileSync(first.configPath, "utf8")).toBe(before);
  });

  it("picks the next free name rather than overwriting someone's server", async () => {
    const file = join(home, ".codeium", "windsurf", "mcp_config.json");
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: { hmcp: { command: "something-else" } } }));
    const result = await connectClient({ scope: "windsurf", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(result.entryName).toBe("hmcp-2");
    const servers = read(file).mcpServers;
    expect(servers.hmcp).toEqual({ command: "something-else" });
    expect(servers["hmcp-2"].args.slice(-1)).toEqual([gatewayYaml]);
  });

  it("refuses when every numbered name is taken", async () => {
    const file = join(home, ".codeium", "windsurf", "mcp_config.json");
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
    const taken: Record<string, unknown> = { hmcp: { command: "x" } };
    for (let n = 2; n <= 9; n++) taken[`hmcp-${n}`] = { command: "x" };
    writeFileSync(file, JSON.stringify({ mcpServers: taken }));
    await expect(connectClient({ scope: "windsurf", cwd: project, home, gatewayConfigPath: gatewayYaml })).rejects.toThrow(
      /Rename or remove one of them/
    );
  });

  it("undo removes only the entry, keeps the toolbox's files and its console row", async () => {
    const registry = join(root, "servers.json");
    writeRegistry(
      { version: 1, servers: [{ id: "main", kind: "gateway", label: "main", config_path: gatewayYaml, added_at: new Date().toISOString() }] },
      registry
    );
    const result = await connectClient({
      scope: "cursor-user",
      cwd: project,
      home,
      gatewayConfigPath: gatewayYaml,
      registryId: "main"
    });
    const backup = read(result.backupPath);
    expect(backup).toMatchObject({ replaced: {}, generated: [], registry_id: "main", gateway_entry_name: "hmcp" });

    const reverted = await adoptRevert({ scope: "cursor-user", cwd: project, home, purge: true, registry });
    expect(reverted.restored).toEqual([]);
    expect(reverted.deleted).toEqual([]);
    expect(reverted.registryRemoved).toBeNull();
    // The file did not exist before the connection, so undo takes it away again.
    expect(existsSync(result.configPath)).toBe(false);
    expect(reverted.fileRestored).toBe("removed");
    expect(existsSync(gatewayYaml)).toBe(true);
    expect(existsSync(join(gatewayDir, "policy.yaml"))).toBe(true);
    expect(readRegistry(registry).servers.map((s) => s.id)).toEqual(["main"]);
    expect(existsSync(result.backupPath)).toBe(false);
  });

  it("will not write over an earlier connection's undo record", async () => {
    await connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const other = join(home, ".hmcp", "gateways", "second", "gateway.yaml");
    mkdirSync(join(home, ".hmcp", "gateways", "second"), { recursive: true });
    writeFileSync(other, "version: 1\n");
    await expect(connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: other })).rejects.toThrow(
      /Undo that connection first/
    );
  });

  it("adopt refuses to rewrite a toolbox that was connected from the console", async () => {
    await connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const file = join(home, ".cursor", "mcp.json");
    const raw = read(file);
    raw.mcpServers.newer = { command: process.execPath, args: ["x.mjs"] };
    writeFileSync(file, JSON.stringify(raw));
    await expect(adoptApply({ scope: "cursor-user", cwd: project, home, registry: join(root, "r.json") })).rejects.toThrow(
      /connected from the console/
    );
    expect(readFileSync(gatewayYaml, "utf8")).toMatch(/^# Created in the hardened-mcp console/);
  });
});

describe("pathFor", () => {
  it("uses the platform's separator and system folders, without repeats", () => {
    const win = pathFor(["C:\\tools", "C:\\tools"], "win32").split(";");
    expect(win.filter((d) => d === "C:\\tools")).toHaveLength(1);
    expect(win).toContain("C:\\Windows\\system32");
  });
});

/**
 * Homebrew's node runs from a versioned folder (Cellar/node/26.4.0) that
 * `brew upgrade` and cleanup delete. The entry must name the stable link
 * instead, or the app can no longer start the gateway after an upgrade.
 */
describe("a node that survives an upgrade", () => {
  let brew: string;
  let versioned: string;
  beforeEach(() => {
    brew = join(root, "brew");
    versioned = join(brew, "Cellar", "node", "26.4.0", "bin", "node");
    mkdirSync(dirname(versioned), { recursive: true });
    writeFileSync(versioned, "#!/bin/sh\n");
    chmodSync(versioned, 0o755);
  });

  it("prefers a node on the found folders or PATH that is the same file", () => {
    mkdirSync(join(brew, "bin"));
    symlinkSync(versioned, join(brew, "bin", "node"));
    expect(stableNodePath({ execPath: versioned, pathDirs: [join(root, "nowhere")], envPath: join(brew, "bin"), platform: "darwin" })).toBe(
      join(brew, "bin", "node")
    );
    expect(stableNodePath({ execPath: versioned, pathDirs: [join(brew, "bin")], envPath: "", platform: "darwin" })).toBe(
      join(brew, "bin", "node")
    );
  });

  it("ignores a node on PATH that is a different file", () => {
    mkdirSync(join(brew, "bin"));
    writeFileSync(join(brew, "bin", "node"), "#!/bin/sh\n");
    expect(stableNodePath({ execPath: versioned, pathDirs: [join(brew, "bin")], envPath: "", platform: "darwin" })).toBe(versioned);
  });

  it("falls back to Homebrew's opt link, then to the running node", () => {
    mkdirSync(join(brew, "opt"));
    symlinkSync(join(brew, "Cellar", "node", "26.4.0"), join(brew, "opt", "node"));
    expect(stableNodePath({ execPath: versioned, pathDirs: [], envPath: "", platform: "darwin" })).toBe(join(brew, "opt", "node", "bin", "node"));
    rmSync(join(brew, "opt"), { recursive: true });
    expect(stableNodePath({ execPath: versioned, pathDirs: [], envPath: "", platform: "darwin" })).toBe(versioned);
  });

  it("writes the stable node, and its folder on PATH, into the app entry", async () => {
    mkdirSync(join(brew, "bin"));
    symlinkSync(versioned, join(brew, "bin", "node"));
    const result = await connectClient({
      scope: "windsurf",
      cwd: project,
      home,
      platform: "darwin",
      gatewayConfigPath: gatewayYaml,
      pathDirs: [join(brew, "bin")],
      execPath: versioned
    });
    const entry = read(result.configPath).mcpServers[result.entryName];
    if (!entry.args.some((a: string) => a.startsWith("hmcp-gateway@"))) expect(entry.command).toBe(join(brew, "bin", "node"));
    expect(entry.env.PATH.split(":")).not.toContain(dirname(versioned));
    expect(entry.env.PATH.split(":")).toContain(join(brew, "bin"));
  });
});

describe("the app entry's environment", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("carries the console's keys file and registry, and leaves defaults out", async () => {
    vi.stubEnv("HMCP_SECRETS_FILE", undefined);
    vi.stubEnv("HMCP_REGISTRY", undefined);
    const plain = await connectClient({ scope: "windsurf", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const plainEnv = read(plain.configPath).mcpServers[plain.entryName].env;
    expect(Object.keys(plainEnv)).toEqual(["PATH"]);

    vi.stubEnv("HMCP_SECRETS_FILE", join(root, "keys.json"));
    vi.stubEnv("HMCP_REGISTRY", join(root, "registry.json"));
    const result = await connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const env = read(result.configPath).mcpServers[result.entryName].env;
    expect(env.HMCP_SECRETS_FILE).toBe(join(root, "keys.json"));
    expect(env.HMCP_REGISTRY).toBe(join(root, "registry.json"));
  });
});

describe("adopt's own entry", () => {
  it("runs node by the same stable path the console's connect uses, never a versioned Cellar folder", async () => {
    const { clientCommand } = await import("../src/adopt-cli.js");
    const { command } = clientCommand({ local: true });
    expect(command).toBe(stableNodePath());
    if (stableNodePath() !== process.execPath) expect(command).not.toBe(process.execPath);
  });
});
