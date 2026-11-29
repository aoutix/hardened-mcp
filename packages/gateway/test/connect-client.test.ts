import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { readRegistry, writeRegistry } from "hmcp-core";
import { adoptApply, adoptRevert, detectClients } from "../src/adopt-cli.js";
import { parseServers, readClientConfig, scopeTargets } from "../src/client-config.js";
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

/**
 * The other apps that keep MCP servers in a JSON file: GitHub Copilot CLI,
 * Antigravity CLI (formerly Gemini CLI), Devin Desktop (formerly Windsurf),
 * Junie and Roo Code. Each one: where its file is on each platform, what its
 * entry looks like, and an undo that gives the file back byte for byte.
 */
describe("the other JSON apps", () => {
  interface App {
    scope: string;
    path: (platform: string) => string;
    /** Fields the entry carries beside command, args and env. */
    fields: Record<string, unknown>;
    hint: RegExp;
    /** For a project file: the name its backup gets under <project>/.hmcp/backups. */
    stem?: string;
  }
  const apps: App[] = [
    {
      scope: "copilot-cli",
      path: () => join(home, ".copilot", "mcp-config.json"),
      fields: { type: "local", tools: ["*"] },
      hint: /GitHub Copilot CLI/
    },
    { scope: "antigravity", path: () => join(home, ".gemini", "config", "mcp_config.json"), fields: {}, hint: /Antigravity CLI/ },
    {
      scope: "antigravity-project",
      path: () => join(project, ".agents", "mcp_config.json"),
      fields: {},
      hint: /Antigravity CLI/,
      stem: ".agents-mcp_config.json"
    },
    {
      scope: "devin",
      path: (platform) =>
        platform === "win32" ? join(home, "AppData", "Roaming", "devin", "mcp_config.json") : join(home, ".config", "devin", "mcp_config.json"),
      fields: {},
      hint: /Devin Desktop/
    },
    { scope: "devin-project", path: () => join(project, ".devin", "mcp_config.json"), fields: {}, hint: /Devin Desktop/, stem: ".devin-mcp_config.json" },
    { scope: "junie", path: () => join(home, ".junie", "mcp", "mcp.json"), fields: {}, hint: /Junie/ },
    { scope: "junie-project", path: () => join(project, ".junie", "mcp", "mcp.json"), fields: {}, hint: /Junie/, stem: ".junie-mcp-mcp.json" },
    { scope: "roo-project", path: () => join(project, ".roo", "mcp.json"), fields: {}, hint: /Roo Code/, stem: ".roo-mcp.json" }
  ];

  it("knows where each one keeps its servers, on every platform, under mcpServers", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const byScope = Object.fromEntries(scopeTargets({ cwd: project, home, platform }).map((t) => [t.scope, t]));
      for (const app of apps) {
        expect(byScope[app.scope]!.path, `${app.scope} on ${platform}`).toBe(app.path(platform));
        expect(byScope[app.scope]!.key).toBe("mcpServers");
      }
    }
    // Windsurf's file is still read, under a name that says what it is now.
    expect(scopeTargets({ cwd: project, home }).find((t) => t.scope === "windsurf")!.client).toBe(
      "Windsurf (now Devin Desktop; older settings file)"
    );
  });

  for (const app of apps) {
    it(`${app.scope}: adds the app's own entry beside its servers, and undo gives the file back byte for byte`, async () => {
      const file = app.path("darwin");
      const original = `${JSON.stringify(
        { mcpServers: { mine: { command: "/usr/bin/true", args: ["a"] } }, theirSetting: { keep: true } },
        null,
        4
      )}\n`;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, original);

      const result = await connectClient({ scope: app.scope as never, cwd: project, home, platform: "darwin", gatewayConfigPath: gatewayYaml });
      expect(result.configPath).toBe(file);
      expect(result.restartHint).toMatch(app.hint);

      const written = read(file);
      expect(written.theirSetting).toEqual({ keep: true });
      expect(written.mcpServers.mine).toEqual({ command: "/usr/bin/true", args: ["a"] });
      const entry = written.mcpServers.hmcp;
      expect(entry.args.slice(-3)).toEqual(["serve", "-c", gatewayYaml]);
      expect(Object.keys(entry).sort()).toEqual(["args", "command", "env", ...Object.keys(app.fields)].sort());
      for (const [key, value] of Object.entries(app.fields)) expect(entry[key]).toEqual(value);

      // A project's backups go under its own .hmcp, never beside a file people commit.
      if (app.stem) {
        expect(result.backupPath).toBe(join(project, ".hmcp", "backups", `${app.stem}.adopt-backup.json`));
        expect(existsSync(join(project, ".hmcp", "backups", `${app.stem}.hmcp-backup`))).toBe(true);
        expect(existsSync(`${file}.hmcp-backup`)).toBe(false);
      }

      const reverted = await adoptRevert({ scope: app.scope as never, cwd: project, home, registry: join(root, "r.json") });
      expect(reverted.fileRestored).toBe("bytes");
      expect(readFileSync(file, "utf8")).toBe(original);
    });

    it(`${app.scope}: reads a remote server written as serverUrl or url, and a Copilot-style local one`, () => {
      const file = app.path("darwin");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          mcpServers: {
            byServerUrl: { serverUrl: "https://example.com/mcp", headers: { "x-api-key": "k" } },
            byUrl: { url: "https://example.com/sse" },
            typed: { type: "http", url: "https://example.com/mcp" },
            local: { type: "local", command: "/usr/bin/true", args: ["a"], tools: ["*"] }
          }
        })
      );
      const config = readClientConfig(app.scope as never, { cwd: project, home, platform: "darwin" });
      const { servers, malformed } = parseServers(config.servers, { httpOnly: config.target.httpOnly });
      expect(malformed).toEqual([]);
      expect(servers.get("byServerUrl")).toMatchObject({ type: "http", url: "https://example.com/mcp", headers: { "x-api-key": "k" } });
      // Antigravity CLI speaks Streamable HTTP only, so a path ending /sse is no sign of SSE there.
      const httpOnly = app.scope.startsWith("antigravity");
      expect(config.target.httpOnly ?? false).toBe(httpOnly);
      expect(servers.get("byUrl")).toMatchObject({ type: httpOnly ? "http" : "sse", url: "https://example.com/sse" });
      expect(servers.get("typed")).toMatchObject({ type: "http" });
      expect(servers.get("local")).toMatchObject({ type: "stdio", command: "/usr/bin/true", args: ["a"] });
    });
  }

  it("says both entries may show in VS Code when Copilot CLI and VS Code are both connected, either way round", async () => {
    const both = /may both appear in VS Code/;
    // The platform this runs on throughout, because undo finds VS Code's file by it.
    const connect = (scope: "copilot-cli" | "vscode-user") => connectClient({ scope, cwd: project, home, gatewayConfigPath: gatewayYaml });
    const undo = (scope: "copilot-cli" | "vscode-user") => adoptRevert({ scope, cwd: project, home, registry: join(root, "r.json") });

    expect((await connect("copilot-cli")).restartHint).not.toMatch(both);
    expect((await connect("vscode-user")).restartHint).toMatch(both);

    await undo("copilot-cli");
    await undo("vscode-user");
    expect((await connect("vscode-user")).restartHint).not.toMatch(both);
    expect((await connect("copilot-cli")).restartHint).toMatch(both);
  });

  it("reports Junie as installed when its folder is there, before it has an mcp folder", () => {
    mkdirSync(join(home, ".junie"), { recursive: true });
    const byScope = Object.fromEntries(detectClients({ cwd: project, home, platform: "darwin" }).map((c) => [c.scope, c]));
    expect(byScope["junie"]).toMatchObject({ installed: true, exists: false });
    expect(byScope["copilot-cli"]!.installed).toBe(false);
  });
});
