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

    const after = read(path) as unknown as { servers: Record<string, unknown>; inputs: unknown[] };
    expect(Object.keys(after.servers)).toEqual(["hmcp"]);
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
