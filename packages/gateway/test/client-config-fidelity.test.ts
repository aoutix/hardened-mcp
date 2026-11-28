import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptRevert } from "../src/adopt-cli.js";
import { parseServers, readClientConfig, stripJsonc, wholeFileBackupPath, scopeTargets } from "../src/client-config.js";
import { connectClient } from "../src/connect-client.js";

/**
 * The app's own settings file, as found and as given back: Cursor's remote
 * shape, VS Code's comments, and an undo that leaves no diff.
 */
let root: string;
let home: string;
let project: string;
let gatewayYaml: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-fidelity-"));
  home = join(root, "home");
  project = join(root, "project");
  const dir = join(home, ".hmcp", "gateways", "main");
  mkdirSync(project, { recursive: true });
  mkdirSync(dir, { recursive: true });
  gatewayYaml = join(dir, "gateway.yaml");
  writeFileSync(gatewayYaml, "# Created in the hardened-mcp console.\nversion: 1\nname: main\npolicy: ./policy.yaml\nupstreams: []\n");
  writeFileSync(join(dir, "policy.yaml"), "# Created in the hardened-mcp console.\nversion: 1\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const options = () => ({ cwd: project, home, platform: "darwin" });

describe("Cursor's and Windsurf's remote shape", () => {
  it("reads {url, headers} with no type as a remote server", () => {
    const { servers, malformed } = parseServers({
      issues: { url: "https://example.com/mcp", headers: { "x-api-key": "k" } },
      old: { url: "https://example.com/sse" },
      wind: { serverUrl: "https://example.com/mcp" }
    });
    expect(malformed).toEqual([]);
    expect(servers.get("issues")).toMatchObject({ type: "http", url: "https://example.com/mcp", headers: { "x-api-key": "k" } });
    expect(servers.get("old")).toMatchObject({ type: "sse" });
    expect(servers.get("wind")).toMatchObject({ type: "http", url: "https://example.com/mcp" });
  });

  it("says in plain words why an entry can't be read", () => {
    const { malformed } = parseServers({ broken: { args: ["x"] } });
    expect(malformed[0]!.message).toMatch(/^Its entry in the app's settings couldn't be read: it has neither a program to start nor a web address/);
  });
});

describe("VS Code's mcp.json with comments", () => {
  const file = () => scopeTargets(options()).find((t) => t.scope === "vscode-project")!.path;
  const jsonc = `{\n  // my comment\n  "inputs": [],\n  "servers": {\n    "mine": { "type": "stdio", "command": "/usr/bin/true", }, // trailing\n  },\n}\n`;

  it("strips comments and trailing commas, and nothing inside strings", () => {
    expect(JSON.parse(stripJsonc(`{"a": "// not a comment, ", /* b */ "c": [1,],}`))).toEqual({ a: "// not a comment, ", c: [1] });
  });

  it("can be read, and a connection keeps the comments outside the server list", async () => {
    mkdirSync(join(project, ".vscode"), { recursive: true });
    writeFileSync(file(), jsonc);
    expect(Object.keys(readClientConfig("vscode-project", options()).servers)).toEqual(["mine"]);

    await connectClient({ scope: "vscode-project", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const after = readFileSync(file(), "utf8");
    expect(after).toContain("// my comment");
    const servers = readClientConfig("vscode-project", options()).servers;
    expect(Object.keys(servers).sort()).toEqual(["hmcp", "mine"]);

    // Undo puts the very bytes back, comments and all.
    const reverted = await adoptRevert({ scope: "vscode-project", cwd: project, home });
    expect(reverted.fileRestored).toBe("bytes");
    expect(readFileSync(file(), "utf8")).toBe(jsonc);
  });
});

describe("undo", () => {
  const cursor = () => join(home, ".cursor", "mcp.json");
  const original = `{\n    "mcpServers": {\n        "mine": {"command": "/usr/bin/true", "args": ["a", "b"]}\n    }\n}`;

  it("backs the file up byte for byte, and gives the original bytes back", async () => {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(cursor(), original);
    await connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const target = scopeTargets(options()).find((t) => t.scope === "cursor-user")!;
    expect(readFileSync(wholeFileBackupPath(target), "utf8")).toBe(original);
    // The rewrite keeps the file's own four-space indent and lack of a final newline.
    expect(readFileSync(cursor(), "utf8")).toMatch(/^\{\n {4}"mcpServers"/);
    expect(readFileSync(cursor(), "utf8").endsWith("\n")).toBe(false);

    const reverted = await adoptRevert({ scope: "cursor-user", cwd: project, home });
    expect(reverted.fileRestored).toBe("bytes");
    expect(reverted.copyLeft).toBeNull();
    expect(readFileSync(cursor(), "utf8")).toBe(original);
    expect(existsSync(wholeFileBackupPath(target))).toBe(false);
  });

  it("keeps the copy, and says so, when the file changed since", async () => {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(cursor(), original);
    await connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const now = JSON.parse(readFileSync(cursor(), "utf8"));
    writeFileSync(cursor(), JSON.stringify({ ...now, theme: "dark" }, null, 4));
    const reverted = await adoptRevert({ scope: "cursor-user", cwd: project, home });
    expect(reverted.fileRestored).toBe("rewritten");
    expect(reverted.copyLeft).toMatch(/mcp\.json\.hmcp-backup$/);
    expect(JSON.parse(readFileSync(cursor(), "utf8"))).toMatchObject({ theme: "dark", mcpServers: { mine: {} } });
  });
});
