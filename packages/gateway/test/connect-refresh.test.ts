import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptRevert } from "../src/adopt-cli.js";
import { scopeTargets, writeBackup } from "../src/client-config.js";
import { compareVersions, connectClient, describeLaunch, outdatedLaunch, type Launch } from "../src/connect-client.js";

/**
 * An app connected before an upgrade (or from a project folder) keeps
 * starting the old copy of the toolbox. Connecting it again with `refresh`
 * points its entry at this copy -- only a connection this console made, only
 * to a published copy, never down -- changes nothing else in the file, and
 * leaves Undo able to put the file back as it was before the first connection.
 *
 * Every test runs in its own HOME; "what this build would write" is passed
 * in, so the result doesn't depend on where the tests run from.
 */

let root: string;
let home: string;
let project: string;
let gatewayYaml: string;

const NPX = "/opt/tools/bin/npx";
const pinned = (version: string, command = NPX): Launch => ({ command, args: ["-y", `hmcp-gateway@${version}`] });
const OLD = pinned("0.2.3");
const NEW = pinned("0.2.4");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-refresh-"));
  home = join(root, "home");
  project = join(root, "project");
  const dir = join(home, ".hmcp", "gateways", "main");
  mkdirSync(project, { recursive: true });
  mkdirSync(dir, { recursive: true });
  gatewayYaml = join(dir, "gateway.yaml");
  writeFileSync(gatewayYaml, "version: 1\nname: main\npolicy: ./policy.yaml\nupstreams: []\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const fileOf = (scope: string) => scopeTargets({ cwd: project, home }).find((t) => t.scope === scope)!.path;
const cursorFile = () => fileOf("cursor-user");
const text = (path: string) => readFileSync(path, "utf8");
const json = (path: string) => JSON.parse(text(path)) as Record<string, any>;
const connect = (launch: Launch, extra: { refresh?: boolean; entryName?: string; scope?: "cursor-user" | "codex" | "vscode-user" } = {}) =>
  connectClient({ scope: "cursor-user", cwd: project, home, gatewayConfigPath: gatewayYaml, pathDirs: ["/opt/tools/bin"], launch, ...extra });
const refresh = (launch: Launch, extra: { entryName?: string; scope?: "cursor-user" | "codex" | "vscode-user" } = {}) => connect(launch, { refresh: true, ...extra });
const at = () => ({ scope: "cursor-user" as const, cwd: project, home, gatewayConfigPath: gatewayYaml, entryName: "hmcp" });

/** The app's file before any connection: its own servers and a setting of its own. */
function writeOriginal(): string {
  const original = `${JSON.stringify({ mcpServers: { mine: { command: "uvx", args: ["thing"], env: { A: "1" } } }, theme: "dark" }, null, 2)}\n`;
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(cursorFile(), original);
  return original;
}

/** Change the toolbox's entry by hand, as an older release or a person would have left it. */
function editEntry(change: (entry: Record<string, any>, servers: Record<string, any>) => void): string {
  const raw = json(cursorFile());
  change(raw["mcpServers"].hmcp, raw["mcpServers"]);
  const out = `${JSON.stringify(raw, null, 2)}\n`;
  writeFileSync(cursorFile(), out);
  return out;
}

/** A copy installed by npm, outside any checkout, with its own package.json. */
function installed(version: string, under = join(root, "global")): Launch {
  const pkg = join(under, "lib", "node_modules", "hmcp-gateway");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "hmcp-gateway", version }));
  return { command: process.execPath, args: [join(pkg, "dist", "cli.js")] };
}

describe("updating a connection this console made", () => {
  it("moves 0.2.3 to 0.2.4 in place, keeps the entry's own env, and changes nothing else", async () => {
    writeOriginal();
    const first = await connect(OLD);
    expect(first).toMatchObject({ alreadyConnected: false, refreshed: null });
    // A person's own PATH folder and keys file, and a setting of theirs: all kept.
    editEntry((e) => {
      e.env.PATH = `/my/own/bin:${e.env.PATH}`;
      e.env.HMCP_SECRETS_FILE = "/somewhere/keys.json";
      e.env.EXTRA = "kept";
    });
    const before = json(cursorFile());
    const undoRecord = text(first.backupPath);

    const again = await refresh(NEW);
    expect(again).toMatchObject({ alreadyConnected: true, entryName: "hmcp", leftAsIs: null });
    expect(again.refreshed).toEqual({ from: "toolbox 0.2.3", to: "toolbox 0.2.4" });

    const after = json(cursorFile());
    const env = after["mcpServers"].hmcp.env;
    expect(env.HMCP_SECRETS_FILE).toBe("/somewhere/keys.json");
    expect(env.EXTRA).toBe("kept");
    const path = (env.PATH as string).split(":");
    // Connect's own folders first, then the ones it had, each once.
    expect(path[0]).toBe("/opt/tools/bin");
    expect(path).toContain("/my/own/bin");
    expect(new Set(path).size).toBe(path.length);

    const expected = structuredClone(before);
    expected["mcpServers"].hmcp.args = ["-y", "hmcp-gateway@0.2.4", "serve", "-c", gatewayYaml];
    expected["mcpServers"].hmcp.env.PATH = env.PATH;
    // Every other entry and setting is byte for byte as it was.
    expect(text(cursorFile())).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    // The undo record is not touched.
    expect(text(first.backupPath)).toBe(undoRecord);
  });

  it("moves a copy in a project folder to the published one, Windows paths included", async () => {
    await connect(OLD);
    editEntry((e) => {
      e.command = "C:\\Program Files\\nodejs\\node.exe";
      e.args = ["C:\\code\\proj\\packages\\gateway\\dist\\cli.js", "serve", "-c", gatewayYaml];
    });
    expect(outdatedLaunch({ ...at(), launch: NEW })).toEqual({ runs: 'a copy in the project folder "proj"', current: "toolbox 0.2.4" });
    const again = await refresh(NEW);
    expect(again.refreshed).toEqual({ from: 'a copy in the project folder "proj"', to: "toolbox 0.2.4" });
    expect(json(cursorFile())["mcpServers"].hmcp).toMatchObject({ command: NPX, args: ["-y", "hmcp-gateway@0.2.4", "serve", "-c", gatewayYaml] });
  });

  it("moves to an installed copy outside any checkout, by its version", async () => {
    await connect(NEW);
    const now = installed("0.2.5");
    expect(outdatedLaunch({ ...at(), launch: now })).toEqual({ runs: "toolbox 0.2.4", current: "toolbox 0.2.5" });
    expect((await refresh(now)).refreshed).toEqual({ from: "toolbox 0.2.4", to: "toolbox 0.2.5" });
  });

  it("writes nothing for an app that already starts this copy", async () => {
    await connect(NEW);
    const before = text(cursorFile());
    expect(await refresh(NEW)).toMatchObject({ alreadyConnected: true, refreshed: null, leftAsIs: null });
    expect(text(cursorFile())).toBe(before);
  });

  it("changes nothing unless the caller asks", async () => {
    await connect(OLD);
    const before = text(cursorFile());
    expect(await connect(NEW)).toMatchObject({ alreadyConnected: true, refreshed: null, leftAsIs: null });
    expect(text(cursorFile())).toBe(before);
  });

  it("Undo after an update puts the file back exactly as it was before the first connection", async () => {
    const original = writeOriginal();
    await connect(OLD);
    expect((await refresh(NEW)).refreshed).not.toBeNull();
    const reverted = await adoptRevert({ scope: "cursor-user", cwd: project, home, registry: join(root, "servers.json") });
    expect(reverted.fileRestored).toBe("bytes");
    expect(text(cursorFile())).toBe(original);
  });
});

describe("only ever up, and only to a published copy", () => {
  it("never moves an entry to a checkout or worktree", async () => {
    await connect(OLD);
    const before = text(cursorFile());
    const checkout: Launch = { command: process.execPath, args: [join(root, "MyCheckout", "packages", "gateway", "dist", "cli.js")] };
    expect(outdatedLaunch({ ...at(), launch: checkout })).toBeNull();
    expect(await refresh(checkout)).toMatchObject({ refreshed: null, leftAsIs: null });
    // An installed copy inside a git checkout is a project's own copy too.
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const pkg = join(repo, "node_modules", "hmcp-gateway");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "hmcp-gateway", version: "9.9.9" }));
    const inRepo: Launch = { command: process.execPath, args: [join(pkg, "dist", "cli.js")] };
    expect(outdatedLaunch({ ...at(), launch: inRepo })).toBeNull();
    expect((await refresh(inRepo)).refreshed).toBeNull();
    expect(text(cursorFile())).toBe(before);
  });

  it("treats a global install as published even where a folder above it is in git (Homebrew, nvm)", async () => {
    await connect(OLD);
    // Homebrew's prefix on Apple Silicon and ~/.nvm are git clones; their lib/node_modules is still a global install.
    const prefix = join(root, "homebrew");
    mkdirSync(join(prefix, ".git"), { recursive: true });
    const global = installed("9.9.9", prefix);
    expect(outdatedLaunch({ ...at(), launch: global })).toEqual({ runs: "toolbox 0.2.3", current: "toolbox 9.9.9" });
    expect((await refresh(global)).refreshed).toEqual({ from: "toolbox 0.2.3", to: "toolbox 9.9.9" });
  });

  it("never offers a downgrade", async () => {
    await connect(pinned("0.2.5"));
    const before = text(cursorFile());
    expect(outdatedLaunch({ ...at(), launch: NEW })).toBeNull();
    expect((await refresh(NEW)).refreshed).toBeNull();
    // A pre-release comes before its release.
    editEntry((e) => (e.args[1] = "hmcp-gateway@0.2.4-beta.1"));
    expect(outdatedLaunch({ ...at(), launch: NEW })).toEqual({ runs: "toolbox 0.2.4-beta.1", current: "toolbox 0.2.4" });
    editEntry((e) => (e.args[1] = "hmcp-gateway@0.2.5"));
    expect(text(cursorFile())).toBe(before);
  });

  it("does not call the same version outdated, however npx is spelt", async () => {
    await connect(pinned("0.2.4", "npx"));
    const before = text(cursorFile());
    expect(outdatedLaunch({ ...at(), launch: NEW })).toBeNull();
    expect((await refresh(NEW)).refreshed).toBeNull();
    expect(text(cursorFile())).toBe(before);
  });

  it("orders versions as semver does", () => {
    expect(compareVersions("0.2.3", "0.2.4")).toBeLessThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
});

describe("leaving alone what this console didn't make", () => {
  it("an entry a person changed to start the toolbox their own way, a file: spec included", async () => {
    await connect(OLD);
    for (const change of [
      (e: Record<string, any>) => ((e.command = "/usr/bin/env"), (e.args = ["my-wrapper", "serve", "-c", gatewayYaml])),
      (e: Record<string, any>) => (e.args = ["-y", "hmcp-gateway@file:/Users/x/private/gateway", "serve", "-c", gatewayYaml])
    ]) {
      const mine = editEntry(change);
      expect(outdatedLaunch({ ...at(), launch: NEW })).toBeNull();
      const again = await refresh(NEW);
      expect(again).toMatchObject({ alreadyConnected: true, refreshed: null });
      expect(again.leftAsIs).toBe(`"hmcp" in Cursor (all projects)'s settings starts your toolbox in its own way, so it was left as it is.`);
      expect(JSON.stringify(again)).not.toContain("/Users/x");
      expect(text(cursorFile())).toBe(mine);
    }
  });

  it("an entry with no undo record, or one an adoption made", async () => {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const byHand = `${JSON.stringify({ mcpServers: { hmcp: { command: NPX, args: ["-y", "hmcp-gateway@0.2.3", "serve", "-c", gatewayYaml] } } }, null, 2)}\n`;
    writeFileSync(cursorFile(), byHand);
    expect(outdatedLaunch({ ...at(), launch: NEW })).toBeNull();
    const again = await refresh(NEW);
    expect(again).toMatchObject({ refreshed: null, leftAsIs: `"hmcp" in Cursor (all projects)'s settings wasn't added by this console, so it was left as it is.` });
    expect(text(cursorFile())).toBe(byHand);

    const target = scopeTargets({ cwd: project, home }).find((t) => t.scope === "cursor-user")!;
    writeBackup(target, {
      version: 1,
      created_at: new Date().toISOString(),
      scope: "cursor-user",
      config_path: target.path,
      gateway_entry_name: "hmcp",
      replaced: {},
      generated: [gatewayYaml]
    });
    expect(outdatedLaunch({ ...at(), launch: NEW })).toBeNull();
    expect((await refresh(NEW)).leftAsIs).toMatch(/wasn't added by this console/);
    expect(text(cursorFile())).toBe(byHand);
  });

  it("with two entries for the toolbox, only the one the undo record names", async () => {
    await connect(OLD);
    // The person's own entry, before ours in the file, also pinned to 0.2.3.
    editEntry((e, servers) => {
      const ours = { ...servers };
      for (const k of Object.keys(servers)) delete servers[k];
      servers["pinned-by-me"] = { command: NPX, args: ["-y", "hmcp-gateway@0.2.3", "serve", "-c", gatewayYaml] };
      Object.assign(servers, ours);
      void e;
    });
    const again = await refresh(NEW);
    expect(again).toMatchObject({ entryName: "hmcp", refreshed: { from: "toolbox 0.2.3", to: "toolbox 0.2.4" } });
    const servers = json(cursorFile())["mcpServers"];
    expect(Object.keys(servers)).toEqual(["pinned-by-me", "hmcp"]);
    expect(servers["pinned-by-me"].args[1]).toBe("hmcp-gateway@0.2.3");
    expect(servers.hmcp.args[1]).toBe("hmcp-gateway@0.2.4");
    // Asked for another entry than the record's: left alone.
    editEntry((e) => (e.args[1] = "hmcp-gateway@0.2.3"));
    expect((await refresh(NEW, { entryName: "pinned-by-me" })).refreshed).toBeNull();
  });
});

describe("other file formats", () => {
  it("Codex's TOML: only the toolbox's table changes", async () => {
    const codex = fileOf("codex");
    mkdirSync(join(home, ".codex"), { recursive: true });
    const handwritten = `# mine\nmodel = "o3"\n\n[mcp_servers.mine]\ncommand = "/usr/bin/true"  # keep\n`;
    writeFileSync(codex, handwritten);
    await connect(NEW, { scope: "codex" });
    const current = text(codex);
    writeFileSync(codex, current.replace("hmcp-gateway@0.2.4", "hmcp-gateway@0.2.3"));
    const again = await refresh(NEW, { scope: "codex" });
    expect(again.refreshed).toEqual({ from: "toolbox 0.2.3", to: "toolbox 0.2.4" });
    const after = text(codex);
    expect(after.startsWith(handwritten)).toBe(true);
    expect(after).toBe(current);
  });

  it("Codex's TOML in a form that can't be changed safely: still connected, the update said not done, nothing written", async () => {
    const codex = fileOf("codex");
    await connect(OLD, { scope: "codex" });
    const odd = `mcp_servers.extra.command = "x"\n${text(codex)}`;
    writeFileSync(codex, odd);
    const again = await refresh(NEW, { scope: "codex" });
    expect(again).toMatchObject({ alreadyConnected: true, refreshed: null });
    expect(again.leftAsIs).toMatch(/still starts toolbox 0\.2\.3, not toolbox 0\.2\.4: .*can't be changed safely/);
    expect(text(codex)).toBe(odd);
  });

  it("VS Code's JSON with comments: the comments stay", async () => {
    const vscode = fileOf("vscode-user");
    mkdirSync(join(vscode, ".."), { recursive: true });
    writeFileSync(vscode, `{\n  // my settings\n  "inputs": [],\n  "servers": {\n    "mine": { "command": "x" }\n  }\n}\n`);
    await connect(NEW, { scope: "vscode-user" });
    const current = text(vscode);
    writeFileSync(vscode, current.replace("hmcp-gateway@0.2.4", "hmcp-gateway@0.2.3"));
    expect((await refresh(NEW, { scope: "vscode-user" })).refreshed).toEqual({ from: "toolbox 0.2.3", to: "toolbox 0.2.4" });
    expect(text(vscode)).toBe(current);
    expect(text(vscode)).toContain("// my settings");
  });
});

describe("describing a copy", () => {
  it("in a few words, never a path", () => {
    expect(describeLaunch(installed("0.2.1"))).toBe("toolbox 0.2.1");
    expect(describeLaunch({ command: process.execPath, args: ["/x/node_modules/hmcp-gateway/dist/cli.js"] })).toBe("an installed copy of the toolbox");
    const checkout = describeLaunch({ command: process.execPath, args: [join(home, "code", "my-project", "packages", "gateway", "dist", "cli.js")] });
    expect(checkout).toBe('a copy in the project folder "my-project"');
    expect(checkout).not.toContain(home);
    // Not a version: never shown as one.
    expect(describeLaunch({ command: NPX, args: ["-y", "hmcp-gateway@file:/Users/x/private"] })).not.toContain("/Users/x");
  });
});
