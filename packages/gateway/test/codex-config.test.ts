import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { adoptRevert, runAdoptCommand, runRevertCommand } from "../src/adopt-cli.js";
import { parseServers, readClientConfig, scopeTargets } from "../src/client-config.js";
import { connectClient } from "../src/connect-client.js";
import { editTomlServers, parseToml, tomlEditProblem, tomlKey, tomlString } from "../src/toml-edit.js";

/**
 * Codex's config.toml, shared with the ChatGPT desktop app. Only ever read
 * with the TOML parser; every change is a cut or an append on the file's own
 * text, so comments and layout outside the change stay byte for byte.
 */
const MOCK = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");

let root: string;
let home: string;
let project: string;
let gatewayYaml: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-codex-"));
  home = join(root, "home");
  project = join(root, "project");
  const dir = join(home, ".hmcp", "gateways", "main");
  mkdirSync(project, { recursive: true });
  mkdirSync(dir, { recursive: true });
  gatewayYaml = join(dir, "gateway.yaml");
  writeFileSync(gatewayYaml, "# Created in the hardened-mcp console.\nversion: 1\nname: main\npolicy: ./policy.yaml\nupstreams: []\n");
  writeFileSync(join(dir, "policy.yaml"), "# Created in the hardened-mcp console.\nversion: 1\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const codexFile = () => join(home, ".codex", "config.toml");
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const SECRET = "sk-live-0123456789abcdefSECRET";

/** A config someone wrote by hand: comments, other settings, servers in their own tables. */
const HANDWRITTEN = [
  "# My Codex settings",
  'model = "o4"  # the one I like',
  "",
  "[profiles.work]",
  'approval_policy = "on-request"',
  "",
  "# Files, read-only",
  "[mcp_servers.files]",
  'command = "/usr/bin/true"',
  'args = ["--root", "/tmp"]  # where',
  "",
  "[mcp_servers.files.env]",
  `API_TOKEN = "${SECRET}"`,
  "",
  "# Docs over HTTP",
  "[mcp_servers.docs]",
  'url = "https://example.com/mcp"',
  'http_headers = { "X-Team" = "blue" }',
  "",
  "[mcp_servers.old]",
  'url = "https://example.com/sse"',
  "",
  "[history]",
  "persistence = \"none\"",
  ""
].join("\n");

describe("where Codex keeps its servers", () => {
  it("is ~/.codex/config.toml on every platform, or where CODEX_HOME says, and the project's .codex/config.toml", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const byScope = Object.fromEntries(scopeTargets({ cwd: project, home, platform }).map((t) => [t.scope, t]));
      expect(byScope["codex"]).toMatchObject({ path: codexFile(), key: "mcp_servers", format: "toml", client: "Codex and the ChatGPT desktop app" });
      expect(byScope["codex-project"]).toMatchObject({ path: join(project, ".codex", "config.toml"), key: "mcp_servers", format: "toml" });
    }
    vi.stubEnv("CODEX_HOME", join(root, "elsewhere"));
    expect(scopeTargets({ cwd: project, home }).find((t) => t.scope === "codex")!.path).toBe(join(root, "elsewhere", "config.toml"));
    expect(scopeTargets({ cwd: project, home, codexHome: join(root, "given") }).find((t) => t.scope === "codex")!.path).toBe(
      join(root, "given", "config.toml")
    );
    // An empty CODEX_HOME is unset.
    vi.stubEnv("CODEX_HOME", "");
    expect(scopeTargets({ cwd: project, home }).find((t) => t.scope === "codex")!.path).toBe(codexFile());
  });
});

describe("a Codex folder moved by CODEX_HOME", () => {
  it("says so when connecting, in adopt's output, and not when it is the usual ~/.codex", async () => {
    const moved = join(root, "codex-home");
    const note = new RegExp(`using CODEX_HOME: ${moved.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} — the ChatGPT desktop app may read ~/.codex instead`);

    const usual = await connectClient({ scope: "codex", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(usual.restartHint).not.toMatch(/CODEX_HOME/);
    await adoptRevert({ scope: "codex", cwd: project, home, registry: join(root, "r.json") });

    vi.stubEnv("CODEX_HOME", moved);
    const result = await connectClient({ scope: "codex", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(result.configPath).toBe(join(moved, "config.toml"));
    expect(result.restartHint).toMatch(note);
    await adoptRevert({ scope: "codex", cwd: project, home, registry: join(root, "r.json") });

    put(join(moved, "config.toml"), `[mcp_servers.notes]\ncommand = ${tomlString(process.execPath)}\nargs = [${tomlString(MOCK)}]\n`);
    const out: string[] = [];
    await runAdoptCommand({ cwd: project, home, scope: "codex", registry: join(root, "r.json"), local: true, write: (l) => out.push(l) });
    expect(out.join("\n")).toMatch(note);
  });
});

describe("a config.toml that starts with a byte-order mark", () => {
  it("can be connected, keeps the mark, and undo gives the bytes back", async () => {
    const text = `﻿# saved by an editor that adds a BOM\n[mcp_servers.mine]\ncommand = "/usr/bin/true"\n`;
    put(codexFile(), text);
    expect(tomlEditProblem(text)).toBeNull();
    await connectClient({ scope: "codex", cwd: project, home, gatewayConfigPath: gatewayYaml });
    const after = readFileSync(codexFile(), "utf8");
    expect(after.startsWith(text)).toBe(true);
    expect(Object.keys(parseToml(after)["mcp_servers"] as object).sort()).toEqual(["hmcp", "mine"]);

    // Removing the first server, right after the mark, keeps the mark too.
    const servers = parseToml(after)["mcp_servers"] as Record<string, unknown>;
    const { mine: _mine, ...rest } = servers;
    expect(editTomlServers(after, rest).startsWith("﻿")).toBe(true);

    const reverted = await adoptRevert({ scope: "codex", cwd: project, home, registry: join(root, "r.json") });
    expect(reverted.fileRestored).toBe("bytes");
    expect(readFileSync(codexFile(), "utf8")).toBe(text);
  });
});

describe("reading config.toml", () => {
  it("reads programs and web servers, Codex's http_headers included, and an /sse address as HTTP", () => {
    put(codexFile(), HANDWRITTEN);
    const file = readClientConfig("codex", { cwd: project, home });
    expect(Object.keys(file.servers).sort()).toEqual(["docs", "files", "old"]);
    expect(file.raw["model"]).toBe("o4");
    const { servers, malformed } = parseServers(file.servers, { httpOnly: file.target.httpOnly });
    expect(malformed).toEqual([]);
    expect(servers.get("files")).toMatchObject({ command: "/usr/bin/true", args: ["--root", "/tmp"], env: { API_TOKEN: SECRET } });
    expect(servers.get("docs")).toMatchObject({ type: "http", url: "https://example.com/mcp", headers: { "X-Team": "blue" } });
    // Codex speaks Streamable HTTP, not the older SSE.
    expect(servers.get("old")).toMatchObject({ type: "http" });
  });

  it("says where a mistake is, never what the line holds", () => {
    put(codexFile(), `[mcp_servers.x]\ncommand = = "${SECRET}"\n`);
    let message = "";
    try {
      readClientConfig("codex", { cwd: project, home });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/line 2, column/);
    expect(message).not.toContain(SECRET);
  });
});

describe("the TOML writer", () => {
  it("escapes quotes, backslashes, newlines and control characters so the value reads back the same", () => {
    for (const value of ['say "hi"', "C:\\Users\\me\\node.exe", "two\nlines\r\n", "tab\there", "bell\u0007 del\u007f", "naïve ✓ 🙂", ""]) {
      expect(parse(`k = ${tomlString(value)}`)["k"]).toBe(value);
    }
    expect(tomlString('a"b\\c\n')).toBe('"a\\"b\\\\c\\n"');
    expect(tomlKey("hmcp")).toBe("hmcp");
    expect(tomlKey("my server")).toBe('"my server"');
  });
});

describe("changing config.toml", () => {
  it("appends the toolbox's table and leaves every byte before it as it was; undo gives the file back", async () => {
    put(codexFile(), HANDWRITTEN);
    const result = await connectClient({ scope: "codex", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(result.restartHint).toMatch(/Restart Codex or the ChatGPT desktop app/);

    const after = readFileSync(codexFile(), "utf8");
    expect(after.startsWith(HANDWRITTEN)).toBe(true);
    const added = after.slice(HANDWRITTEN.length);
    expect(added.startsWith("\n[mcp_servers.hmcp]\n")).toBe(true);
    expect(added).toContain("[mcp_servers.hmcp.env]\nPATH = ");
    const entry = (parseToml(after)["mcp_servers"] as Record<string, Record<string, any>>)["hmcp"]!;
    expect(entry.args.slice(-3)).toEqual(["serve", "-c", gatewayYaml]);
    expect(Object.keys(entry).sort()).toEqual(["args", "command", "env"]);

    const reverted = await adoptRevert({ scope: "codex", cwd: project, home, registry: join(root, "r.json") });
    expect(reverted.fileRestored).toBe("bytes");
    expect(readFileSync(codexFile(), "utf8")).toBe(HANDWRITTEN);
  });

  it("writes a file of its own when there was none, and undo removes it", async () => {
    const result = await connectClient({ scope: "codex", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(readFileSync(codexFile(), "utf8").startsWith("[mcp_servers.hmcp]\n")).toBe(true);
    expect(result.alreadyConnected).toBe(false);
    const reverted = await adoptRevert({ scope: "codex", cwd: project, home, registry: join(root, "r.json") });
    expect(reverted.fileRestored).toBe("removed");
    expect(existsSync(codexFile())).toBe(false);
  });

  it("removes one server's tables, sub-tables included, and nothing else", () => {
    const servers = parseToml(HANDWRITTEN)["mcp_servers"] as Record<string, unknown>;
    const { files: _files, ...rest } = servers;
    const out = editTomlServers(HANDWRITTEN, rest);
    // Exactly its lines go, from its header to its last setting; the comments around it stay. Everything else is untouched.
    const block = ["[mcp_servers.files]", 'command = "/usr/bin/true"', 'args = ["--root", "/tmp"]  # where', "", "[mcp_servers.files.env]", `API_TOKEN = "${SECRET}"`, ""].join("\n");
    expect(HANDWRITTEN).toContain(block);
    expect(out).toBe(HANDWRITTEN.replace(block, ""));
  });

  it("removes a server whose name is quoted, and one with a multi-line value", () => {
    const text = '# top\n[mcp_servers."my server"]\ncommand = "x"\nargs = [\n  "a", # one\n  "]b[",\n]\n\n[mcp_servers.keep]\ncommand = "y"\n';
    expect(editTomlServers(text, { keep: { command: "y" } })).toBe('# top\n\n[mcp_servers.keep]\ncommand = "y"\n');
  });

  for (const [form, text] of [
    ["an inline table", `mcp_servers = { files = { command = "x", env = { T = "${SECRET}" } } }\n`],
    ["dotted keys", `mcp_servers.files.command = "x"\nmcp_servers.files.env.T = "${SECRET}"\n`],
    ["keys inside [mcp_servers]", `[mcp_servers]\nfiles = { command = "x", env = { T = "${SECRET}" } }\n`],
    ["a server split across the file", `[mcp_servers.files]\ncommand = "x"\n\n[other]\na = 1\n\n[mcp_servers.files.env]\nT = "${SECRET}"\n`]
  ] as const) {
    it(`refuses to change servers written as ${form}, writing nothing and printing no value`, async () => {
      put(codexFile(), text);
      expect(tomlEditProblem(text)).not.toBeNull();
      const listed = readClientConfig("codex", { cwd: project, home });
      expect(Object.keys(listed.servers)).toEqual(["files"]);

      let message = "";
      try {
        await connectClient({ scope: "codex", cwd: project, home, gatewayConfigPath: gatewayYaml });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/can't be changed safely/);
      expect(message).not.toContain(SECRET);
      expect(readFileSync(codexFile(), "utf8")).toBe(text);
      expect(readdirSync(dirname(codexFile()))).toEqual(["config.toml"]);
    });
  }

  it("refuses an array of tables for servers", () => {
    expect(tomlEditProblem('[[mcp_servers]]\nname = "x"\n')).toMatch(/list of tables/);
  });

  it("refuses a value it cannot write, leaving the text alone", () => {
    expect(() => editTomlServers(HANDWRITTEN, { bad: { command: null } })).toThrow(/cannot be written/);
  });
});

describe("adopting Codex's servers", () => {
  const registry = () => join(root, "servers.json");

  it("replaces them with the toolbox, keeps comments, other tables and a switched-off server, and revert puts the bytes back", async () => {
    const off = ["[mcp_servers.off]", `command = ${tomlString(process.execPath)}`, "enabled = false", ""].join("\n");
    const text = [
      "# Codex",
      'model = "o4"',
      "",
      "[mcp_servers.notes]",
      `command = ${tomlString(process.execPath)}`,
      `args = [${tomlString(MOCK)}]`,
      "",
      off,
      "[history]",
      'persistence = "none"',
      ""
    ].join("\n");
    put(codexFile(), text);
    const out: string[] = [];
    await runAdoptCommand({ cwd: project, home, scope: "codex", registry: registry(), local: true, apply: true, write: (l) => out.push(l) });

    const after = readFileSync(codexFile(), "utf8");
    expect(after.startsWith('# Codex\nmodel = "o4"\n\n[mcp_servers.off]\n')).toBe(true);
    expect(after).toContain('[history]\npersistence = "none"\n');
    const servers = parseToml(after)["mcp_servers"] as Record<string, Record<string, unknown>>;
    expect(Object.keys(servers).sort()).toEqual(["hmcp", "off"]);
    expect(servers["off"]!["enabled"]).toBe(false);
    expect(out.join("\n")).toMatch(/switched off in the app \(enabled\)/);
    const rows = (JSON.parse(readFileSync(registry(), "utf8")) as { servers: { label: string }[] }).servers;
    expect(rows.map((r) => r.label)).toEqual(["Codex and the ChatGPT desktop app"]);

    await runRevertCommand({ cwd: project, home, scope: "codex", registry: registry(), write: () => {} });
    expect(readFileSync(codexFile(), "utf8")).toBe(text);
  });

  it("refuses to adopt from a file it can't change safely, with nothing written", async () => {
    const text = `mcp_servers = { notes = { command = ${tomlString(process.execPath)}, args = [${tomlString(MOCK)}] } }\n`;
    put(codexFile(), text);
    await expect(
      runAdoptCommand({ cwd: project, home, scope: "codex", registry: registry(), local: true, apply: true, write: () => {} })
    ).rejects.toThrow(/can't be changed safely/);
    expect(readFileSync(codexFile(), "utf8")).toBe(text);
    expect(existsSync(join(home, ".hmcp", "codex"))).toBe(false);
  });

  it("puts a project's backups under its own .hmcp", async () => {
    const file = join(project, ".codex", "config.toml");
    put(file, "# project\n");
    const result = await connectClient({ scope: "codex-project", cwd: project, home, gatewayConfigPath: gatewayYaml });
    expect(result.backupPath).toBe(join(project, ".hmcp", "backups", ".codex-config.toml.adopt-backup.json"));
    expect(result.restartHint).toMatch(/trusted/);
    await adoptRevert({ scope: "codex-project", cwd: project, home, registry: registry() });
    expect(readFileSync(file, "utf8")).toBe("# project\n");
  });
});
