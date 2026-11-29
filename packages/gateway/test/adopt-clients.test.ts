import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdoptCommand, runRevertCommand } from "../src/adopt-cli.js";
import { scopeTargets } from "../src/client-config.js";

/**
 * Claude Code is one market. A gateway that can only be installed there can
 * only be tried by people already in it, and the servers worth putting behind
 * a policy -- a filesystem, a database, a payments API -- are configured the
 * same way in every other client.
 *
 * Three more, each with its own file and its own spelling of the same object:
 * Claude Desktop and Cursor say `mcpServers`, VS Code says `servers`. The
 * entry shapes are close enough to share a parser; the places are not.
 */
const MOCK = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");

let root: string;
let home: string;
let project: string;
let registry: string;
let out: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-clients-"));
  home = join(root, "home");
  project = join(root, "project");
  registry = join(root, "servers.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  out = [];
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const stdio = () => ({ command: process.execPath, args: [MOCK] });

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}
const read = (path: string): Record<string, never> => JSON.parse(readFileSync(path, "utf8"));

async function adopt(scope: string, extra: Record<string, unknown> = {}): Promise<string> {
  out = [];
  await runAdoptCommand({
    cwd: project,
    home,
    scope,
    registry,
    local: true,
    write: (line) => out.push(line),
    ...extra
  });
  return out.join("\n");
}

describe("the places other clients keep their servers", () => {
  it("knows each one, and says which client it belongs to", () => {
    const targets = scopeTargets({ cwd: project, home, platform: "darwin" });
    const byScope = Object.fromEntries(targets.map((t) => [t.scope, t]));

    expect(byScope["claude-desktop"]!.path).toBe(
      join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    );
    expect(byScope["cursor-project"]!.path).toBe(join(project, ".cursor", "mcp.json"));
    expect(byScope["cursor-user"]!.path).toBe(join(home, ".cursor", "mcp.json"));
    expect(byScope["vscode-project"]!.path).toBe(join(project, ".vscode", "mcp.json"));

    // VS Code spells the same object differently, and a writer that assumed
    // `mcpServers` would add a key the editor never reads.
    expect(byScope["vscode-project"]!.key).toBe("servers");
    expect(byScope["cursor-project"]!.key).toBe("mcpServers");
    expect(byScope["claude-desktop"]!.client).toMatch(/Claude Desktop/);
  });

  it("puts Claude Desktop where the platform actually keeps it", () => {
    const at = (platform: string) =>
      scopeTargets({ cwd: project, home, platform }).find((t) => t.scope === "claude-desktop")!.path;
    expect(at("win32")).toContain(join("AppData", "Roaming", "Claude"));
    expect(at("linux")).toBe(join(home, ".config", "Claude", "claude_desktop_config.json"));
  });
});

describe("adopting the servers another client has", () => {
  it("wraps them in Cursor's own file", async () => {
    const path = join(project, ".cursor", "mcp.json");
    write(path, { mcpServers: { notes: stdio(), other: stdio() } });

    await adopt("cursor-project", { apply: true });

    const after = read(path) as unknown as { mcpServers: Record<string, unknown> };
    expect(Object.keys(after.mcpServers)).toEqual(["hmcp"]);
  });

  it("wraps them in VS Code's file, under the key VS Code reads", async () => {
    const path = join(project, ".vscode", "mcp.json");
    write(path, { servers: { notes: stdio() }, inputs: [{ id: "token", type: "promptString" }] });

    await adopt("vscode-project", { apply: true });

    const after = read(path) as unknown as { servers: Record<string, { type?: string }>; inputs: unknown[] };
    expect(Object.keys(after.servers)).toEqual(["hmcp"]);
    // VS Code's file names the transport, the same as a connection made from the console writes it.
    expect(after.servers["hmcp"]!.type).toBe("stdio");
    // `inputs` is VS Code's, and nothing here owns it.
    expect(after.inputs).toEqual([{ id: "token", type: "promptString" }]);
  });

  it("puts back exactly what was there", async () => {
    const path = join(project, ".cursor", "mcp.json");
    const before = { mcpServers: { notes: stdio() }, other: { keep: "this" } };
    write(path, before);

    await adopt("cursor-project", { apply: true });
    out = [];
    await runRevertCommand({
      cwd: project,
      home,
      scope: "cursor-project",
      registry,
      write: (line) => out.push(line)
    });

    expect(read(path)).toEqual(before);
  });
});

/**
 * The newer apps with a JSON file: GitHub Copilot CLI, Antigravity CLI
 * (formerly Gemini CLI), Devin Desktop (formerly Windsurf), Junie, Roo Code.
 */
describe("adopting the servers of the newer JSON apps", () => {
  interface App {
    scope: string;
    path: (platform: string) => string;
    fields: Record<string, unknown>;
    /** What the console's list calls the toolbox. */
    label: string;
    /** Where the generated gateway.yaml goes. */
    dir: () => string;
  }
  const apps: App[] = [
    {
      scope: "copilot-cli",
      path: () => join(home, ".copilot", "mcp-config.json"),
      fields: { type: "local", tools: ["*"] },
      label: "GitHub Copilot CLI",
      dir: () => join(home, ".hmcp", "copilot-cli")
    },
    {
      scope: "antigravity",
      path: () => join(home, ".gemini", "config", "mcp_config.json"),
      fields: {},
      label: "Antigravity CLI (formerly Gemini CLI), all projects",
      dir: () => join(home, ".hmcp", "antigravity")
    },
    {
      scope: "antigravity-project",
      path: () => join(project, ".agents", "mcp_config.json"),
      fields: {},
      label: "project, Antigravity CLI (formerly Gemini CLI)",
      dir: () => join(project, ".hmcp")
    },
    {
      scope: "devin",
      path: (platform) =>
        platform === "win32" ? join(home, "AppData", "Roaming", "devin", "mcp_config.json") : join(home, ".config", "devin", "mcp_config.json"),
      fields: {},
      label: "Devin Desktop, all projects",
      dir: () => join(home, ".hmcp", "devin")
    },
    {
      scope: "devin-project",
      path: () => join(project, ".devin", "mcp_config.json"),
      fields: {},
      label: "project, Devin Desktop",
      dir: () => join(project, ".hmcp")
    },
    {
      scope: "junie",
      path: () => join(home, ".junie", "mcp", "mcp.json"),
      fields: {},
      label: "Junie, all projects",
      dir: () => join(home, ".hmcp", "junie")
    },
    {
      scope: "junie-project",
      path: () => join(project, ".junie", "mcp", "mcp.json"),
      fields: {},
      label: "project, Junie",
      dir: () => join(project, ".hmcp")
    },
    {
      scope: "roo-project",
      path: () => join(project, ".roo", "mcp.json"),
      fields: {},
      label: "project, Roo Code",
      dir: () => join(project, ".hmcp")
    }
  ];

  it("knows where each one is on macOS, Linux and Windows", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const byScope = Object.fromEntries(scopeTargets({ cwd: project, home, platform }).map((t) => [t.scope, t]));
      for (const app of apps) {
        expect(byScope[app.scope]!.path, `${app.scope} on ${platform}`).toBe(app.path(platform));
        expect(byScope[app.scope]!.key).toBe("mcpServers");
      }
    }
  });

  it("copilot-cli: leaves a server limited to some tools where it is, and adopts the one allowed every tool", async () => {
    const path = join(home, ".copilot", "mcp-config.json");
    const limited = { type: "local", tools: ["get_issue"], ...stdio() };
    write(path, { mcpServers: { limited, everything: { type: "local", tools: ["*"], ...stdio() } } });

    const said = await adopt("copilot-cli", { apply: true });

    const after = read(path) as unknown as { mcpServers: Record<string, unknown> };
    expect(Object.keys(after.mcpServers).sort()).toEqual(["hmcp", "limited"]);
    expect(after.mcpServers["limited"]).toEqual(limited);
    expect(said).toMatch(/only get_issue/);
  });

  it("windsurf: leaves a switched-off server and one with tools turned off where they are", async () => {
    const path = join(home, ".codeium", "windsurf", "mcp_config.json");
    const off = { disabled: true, ...stdio() };
    const fewer = { disabledTools: ["delete_note"], ...stdio() };
    write(path, { mcpServers: { off, fewer, on: stdio() } });

    const said = await adopt("windsurf", { apply: true });

    const after = read(path) as unknown as { mcpServers: Record<string, unknown> };
    expect(Object.keys(after.mcpServers).sort()).toEqual(["fewer", "hmcp", "off"]);
    expect(after.mcpServers["off"]).toEqual(off);
    expect(after.mcpServers["fewer"]).toEqual(fewer);
    expect(said).toMatch(/switched off in the app \(disabled\)/);
    expect(said).toMatch(/disabledTools: delete_note/);
  });

  for (const app of apps) {
    it(`${app.scope}: wraps the servers in the app's own shape, and revert puts the file back byte for byte`, async () => {
      const path = app.path(process.platform);
      // Copilot CLI's own spelling of a program it starts is read like any other.
      const notes = app.scope === "copilot-cli" ? { type: "local", tools: ["*"], ...stdio() } : stdio();
      const text = `${JSON.stringify({ mcpServers: { notes }, theirSetting: { keep: "this" } }, null, 2)}\n`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);

      await adopt(app.scope, { apply: true });

      const after = read(path) as unknown as { mcpServers: Record<string, Record<string, unknown>>; theirSetting: unknown };
      expect(Object.keys(after.mcpServers)).toEqual(["hmcp"]);
      expect(after.theirSetting).toEqual({ keep: "this" });
      const entry = after.mcpServers["hmcp"]!;
      for (const [key, value] of Object.entries(app.fields)) expect(entry[key]).toEqual(value);
      if (!("type" in app.fields)) expect(entry["type"]).toBeUndefined();
      const args = entry["args"] as string[];
      expect(args[args.indexOf("-c") + 1]).toBe(join(app.dir(), "gateway.yaml"));

      const rows = (JSON.parse(readFileSync(registry, "utf8")) as { servers: { label: string }[] }).servers;
      expect(rows.map((r) => r.label)).toEqual([app.label]);

      await runRevertCommand({ cwd: project, home, scope: app.scope, registry, write: (line) => out.push(line) });
      expect(readFileSync(path, "utf8")).toBe(text);
    });
  }
});
