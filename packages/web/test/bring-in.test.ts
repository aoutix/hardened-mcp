import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SecretStore, readRegistry } from "hmcp-core";
import { UpstreamSchema, adoptRevert, existingBackupPath, loadGatewayConfig, readBackup, scopeTargets } from "hmcp-gateway";
import { HttpError } from "../src/http.js";
import { bringIn } from "../src/model/bring-in.js";
import { APPS, defaultScopeFor } from "../src/model/apps.js";
import { closeStores } from "../src/model/server.js";
import { importRecordPath } from "../src/model/import-record.js";
import { planNewToolbox, uniqueId, writeNewToolbox } from "../src/model/new-toolbox.js";

/**
 * `bringIn` into a toolbox made in the same step: the toolbox holds only
 * the servers that connected, the app is connected to it and gives those
 * servers up, and a refusal at the last step leaves nothing behind.
 *
 * Every test runs in its own HOME with its own locked-keys file and console
 * list, so the real app settings and `~/.hmcp` are never read or written.
 * The servers are the gateway package's mock, started for real.
 *
 * Connecting the app, taking servers out of it and its Undo can't be made to
 * fail on demand, so the gateway package is wrapped: each wrapped step runs
 * the real one unless a test sets a fault for it.
 */

type Fn = (...args: any[]) => any;
const faults = vi.hoisted(() => ({ connectClient: null as Fn | null, moveOutOfClient: null as Fn | null, adoptRevert: null as Fn | null }));
vi.mock("hmcp-gateway", async (importOriginal) => {
  const real = await importOriginal<typeof import("hmcp-gateway")>();
  const wrap = (name: keyof typeof faults, fn: Fn): Fn => (...args) => (faults[name] ? faults[name]!(fn, ...args) : fn(...args));
  return {
    ...real,
    connectClient: wrap("connectClient", real.connectClient),
    moveOutOfClient: wrap("moveOutOfClient", real.moveOutOfClient),
    adoptRevert: wrap("adoptRevert", real.adoptRevert)
  };
});

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "mock-upstream.mjs");
/* A key-shaped value assembled at run time, so no live-looking literal is committed. */
const KEY = ["ghp", "_", "c".repeat(36)].join("");

let root: string;
let home: string;
let project: string;
let registryPath: string;
let secretsPath: string;
const savedEnv = {
  HOME: process.env["HOME"],
  USERPROFILE: process.env["USERPROFILE"],
  HMCP_SECRETS_FILE: process.env["HMCP_SECRETS_FILE"],
  HMCP_REGISTRY: process.env["HMCP_REGISTRY"]
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-bring-in-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  secretsPath = join(home, ".hmcp", "secrets.json");
  process.env["HMCP_SECRETS_FILE"] = secretsPath;
  delete process.env["HMCP_REGISTRY"];
  registryPath = join(root, "servers.json");
});

afterAll(() => {
  closeStores();
  rmSync(root, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  project = mkdtempSync(join(root, "project-"));
});

afterEach(() => {
  faults.connectClient = null;
  faults.moveOutOfClient = null;
  faults.adoptRevert = null;
});

const targetOf = (scope: string) => scopeTargets({ cwd: project, home }).find((t) => t.scope === scope)!;

function writeApp(scope: string, raw: unknown): string {
  const path = targetOf(scope).path;
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  writeFileSync(path, text);
  return text;
}

const toolboxDir = (name: string) => join(home, ".hmcp", "gateways", name);
const registryIds = () => (existsSync(registryPath) ? readRegistry(registryPath).servers.map((s) => s.id) : []);

describe("bringing an app's servers into a new toolbox", () => {
  it("makes the toolbox with only the servers that connected, connects the app, and moves them out of it", async () => {
    const original = writeApp("cursor-user", {
      mcpServers: {
        notes: { command: process.execPath, args: [MOCK, "notes"], env: { NOTES_TOKEN: KEY } },
        broken: { command: "/nonexistent/hmcp-no-such-command", args: ["--flag"] }
      }
    });

    const result = await bringIn({
      options: { registryPath },
      scope: "cursor-user",
      cwd: project,
      names: ["notes", "broken"],
      extensions: [],
      toolbox: { new: { name: "fresh", label: "Fresh tools" } },
      actor: "tester"
    });
    expect(JSON.stringify(result)).not.toContain(KEY);
    const configPath = join(toolboxDir("fresh"), "gateway.yaml");
    expect(result.toolbox).toEqual({ id: "fresh", label: "Fresh tools", configPath, created: true, entryName: "hmcp" });
    expect(result.imported.map((i) => i.upstream)).toEqual(["notes"]);
    expect(result.failures.map((f) => f.name)).toEqual(["broken"]);
    expect(result.restartHint).toMatch(/Cursor/);

    /* the toolbox: only the server that connected, its key locked, the console's defaults */
    const loaded = loadGatewayConfig(configPath);
    expect(loaded.config.upstreams.map((u) => u.name)).toEqual(["notes"]);
    const notes = loaded.config.upstreams[0]!;
    expect(notes.transport === "stdio" && notes.env).toEqual({ NOTES_TOKEN: { secret: "notes.notes_token" } });
    expect(readFileSync(configPath, "utf8")).not.toContain(KEY);
    expect(loaded.policy.enforcement).toBe("observe");
    expect(existsSync(join(toolboxDir("fresh"), "policy.yaml"))).toBe(true);
    const key = new SecretStore(secretsPath).get("notes.notes_token");
    expect(key?.kind === "value" && key.value).toBe(KEY);
    expect(readRegistry(registryPath).servers.find((s) => s.id === "fresh")).toMatchObject({ kind: "gateway", label: "Fresh tools", config_path: configPath });

    /* the app: connected, the server that connected gone from it, kept in its undo record */
    const target = targetOf("cursor-user");
    const app = JSON.parse(readFileSync(target.path, "utf8"));
    expect(Object.keys(app.mcpServers).sort()).toEqual(["broken", "hmcp"]);
    expect(app.mcpServers.hmcp.args).toContain(configPath);
    const backup = readBackup(target)!;
    expect(backup.registry_id).toBe("fresh");
    expect(Object.keys(backup.replaced)).toEqual(["notes"]);
    expect(existsSync(importRecordPath(registryPath, target))).toBe(true);

    // Undo connection gives the app back exactly the file it had.
    await adoptRevert({ scope: "cursor-user", cwd: project, home, registry: registryPath });
    expect(readFileSync(target.path, "utf8")).toBe(original);
  }, 60_000);

  it("writes nothing when no server connects", async () => {
    const original = writeApp("windsurf", { mcpServers: { broken: { command: "/nonexistent/hmcp-no-such-command", args: [] } } });
    const ids = registryIds();

    const result = await bringIn({
      options: { registryPath },
      scope: "windsurf",
      cwd: project,
      names: ["broken"],
      extensions: [],
      toolbox: { new: { name: "empty" } },
      actor: "tester"
    });
    expect(result.toolbox).toBeNull();
    expect(result.imported).toEqual([]);
    expect(result.failures.map((f) => f.name)).toEqual(["broken"]);
    expect(result.warning).toMatch(/no toolbox was made/);
    expect(existsSync(toolboxDir("empty"))).toBe(false);
    expect(registryIds()).toEqual(ids);
    expect(readFileSync(targetOf("windsurf").path, "utf8")).toBe(original);
    expect(readBackup(targetOf("windsurf"))).toBeUndefined();
  }, 60_000);

  it("a refusal taking the servers out of the app puts back the app, the toolbox, its row and the keys", async () => {
    /*
     * The app changes the server's own entry while it is being tested, so
     * taking it out -- the last step -- is refused: it is not the entry that
     * was checked.
     */
    const toucher = join(root, "toucher.mjs");
    writeFileSync(
      toucher,
      [
        `import { readFileSync, writeFileSync } from "node:fs";`,
        `const raw = JSON.parse(readFileSync(process.env.APP_FILE, "utf8"));`,
        `raw.servers.toucher.args.push("--changed");`,
        `writeFileSync(process.env.APP_FILE, JSON.stringify(raw, null, 2));`,
        `await import(${JSON.stringify(pathToFileURL(MOCK).href)});`
      ].join("\n")
    );
    const target = targetOf("vscode-user");
    writeApp("vscode-user", {
      servers: { toucher: { type: "stdio", command: process.execPath, args: [toucher], env: { APP_FILE: target.path, API_TOKEN: KEY } } }
    });
    const ids = registryIds();

    let refusal: unknown;
    try {
      await bringIn({
        options: { registryPath },
        scope: "vscode-user",
        cwd: project,
        names: ["toucher"],
        extensions: [],
        toolbox: { new: { name: "rolled" } },
        actor: "tester"
      });
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(HttpError);
    expect((refusal as HttpError).status).toBe(409);
    expect((refusal as HttpError).message).toMatch(/changed/);
    expect((refusal as HttpError).message).not.toMatch(/Also:/);
    expect((refusal as HttpError).message).not.toContain(KEY);

    // The toolbox, its folder and its row are gone; so are the keys made for it.
    expect(existsSync(toolboxDir("rolled"))).toBe(false);
    expect(registryIds()).toEqual(ids);
    const store = new SecretStore(secretsPath);
    expect(store.get("toucher.api_token")).toBeUndefined();
    expect(store.get("toucher.app_file")).toBeUndefined();
    // The app is not connected, and keeps its server as the app last wrote it.
    const app = JSON.parse(readFileSync(target.path, "utf8"));
    expect(Object.keys(app.servers)).toEqual(["toucher"]);
    expect(app.servers.toucher.args).toEqual([toucher, "--changed"]);
    expect(readBackup(target)).toBeUndefined();
  }, 60_000);

  it("refuses a name that is not a plain folder name, and an app already connected, before anything starts", async () => {
    // "marked" leaves a file behind the moment it is started, so a refusal can show it never was.
    const marker = join(root, "marker.mjs");
    const mark = join(project, "started");
    writeFileSync(
      marker,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], "started");\nawait import(${JSON.stringify(pathToFileURL(MOCK).href)});\n`
    );
    const marked = { command: process.execPath, args: [marker, mark] };
    writeApp("cursor-user", { mcpServers: { two: { command: process.execPath, args: [MOCK, "two"] }, marked } });
    const call = (name: string, names: string[]) =>
      bringIn({ options: { registryPath }, scope: "cursor-user", cwd: project, names, extensions: [], toolbox: { new: { name } }, actor: "tester" });
    await expect(call("../out", ["marked"])).rejects.toMatchObject({ status: 422 });
    expect(existsSync(mark)).toBe(false);

    // Once connected, a second new toolbox is refused before its servers are started.
    const first = await call("taken", ["two"]);
    expect(first.toolbox?.created).toBe(true);
    const again = readFileSync(targetOf("cursor-user").path, "utf8");
    await expect(call("second", ["marked"])).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/already connected/) });
    expect(existsSync(mark)).toBe(false);
    expect(readFileSync(targetOf("cursor-user").path, "utf8")).toBe(again);
    expect(existsSync(toolboxDir("second"))).toBe(false);
    await adoptRevert({ scope: "cursor-user", cwd: project, home, registry: registryPath });
  }, 60_000);

  it("keeps the toolbox and its keys when connecting the app failed after writing the app's settings", async () => {
    writeApp("cursor-project", { mcpServers: { one: { command: process.execPath, args: [MOCK, "one"], env: { ONE_TOKEN: KEY } } } });
    // The app's file is written, then the undo record fails: the app now starts the toolbox, with nothing saying so.
    faults.connectClient = async (real: Fn, options: { scope: string }) => {
      await real(options);
      unlinkSync(existingBackupPath(targetOf(options.scope))!);
      throw new Error("the disk filled up while saving the undo record");
    };

    await expect(
      bringIn({ options: { registryPath }, scope: "cursor-project", cwd: project, names: ["one"], extensions: [], toolbox: { new: { name: "halfway" } }, actor: "tester" })
    ).rejects.toMatchObject({
      status: 422,
      // Something stayed behind, so it must not open by saying nothing was changed.
      message: expect.stringMatching(/^this stopped part-way and was not fully undone: .*Also: .*"halfway" was kept, with its locked keys/)
    });

    const configPath = join(toolboxDir("halfway"), "gateway.yaml");
    expect(loadGatewayConfig(configPath).config.upstreams.map((u) => u.name)).toEqual(["one"]);
    expect(registryIds()).toContain("halfway");
    expect(new SecretStore(secretsPath).get("one.one_token")).toBeDefined();
    expect(JSON.parse(readFileSync(targetOf("cursor-project").path, "utf8")).mcpServers.hmcp.args).toContain(configPath);
  }, 60_000);

  it("keeps the toolbox and its keys when the app's connection can't be undone", async () => {
    writeApp("cursor-project", { mcpServers: { one: { command: process.execPath, args: [MOCK, "one"], env: { ONE_TOKEN: KEY } } } });
    faults.moveOutOfClient = () => {
      throw new Error("the app's settings could not be written");
    };
    faults.adoptRevert = async () => {
      throw new Error("the app's settings are locked");
    };

    let refusal: unknown;
    try {
      await bringIn({ options: { registryPath }, scope: "cursor-project", cwd: project, names: ["one"], extensions: [], toolbox: { new: { name: "stuck" } }, actor: "tester" });
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(HttpError);
    const message = (refusal as HttpError).message;
    expect(message).toMatch(/settings could not be put back as they were \(the app's settings are locked\)/);
    expect(message).toMatch(/"stuck" was kept, with its locked keys/);
    expect(message).not.toContain(KEY);

    expect(existsSync(join(toolboxDir("stuck"), "gateway.yaml"))).toBe(true);
    expect(existsSync(join(toolboxDir("stuck"), "policy.yaml"))).toBe(true);
    expect(registryIds()).toContain("stuck");
    expect(new SecretStore(secretsPath).get("one.one_token")).toBeDefined();
    expect(readBackup(targetOf("cursor-project"))?.registry_id).toBe("stuck");
  }, 60_000);

  it("a rollback into a folder that was already there removes only the toolbox's own files", async () => {
    const dir = toolboxDir("crowded");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.txt"), "mine");
    // Its own name: the toolboxes kept above still hold the key "one" would reuse.
    const original = writeApp("cursor-project", { mcpServers: { solo: { command: process.execPath, args: [MOCK, "solo"], env: { SOLO_TOKEN: KEY } } } });
    const ids = registryIds();
    faults.moveOutOfClient = () => {
      throw new Error("the app's settings could not be written");
    };

    await expect(
      bringIn({ options: { registryPath }, scope: "cursor-project", cwd: project, names: ["solo"], extensions: [], toolbox: { new: { name: "crowded" } }, actor: "tester" })
    ).rejects.toMatchObject({ status: 422 });
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(dir, "gateway.yaml"))).toBe(false);
    expect(existsSync(join(dir, "policy.yaml"))).toBe(false);
    expect(registryIds()).toEqual(ids);
    expect(new SecretStore(secretsPath).get("solo.solo_token")).toBeUndefined();
    expect(readFileSync(targetOf("cursor-project").path, "utf8")).toBe(original);
    expect(readBackup(targetOf("cursor-project"))).toBeUndefined();
  }, 60_000);
});

describe("writing a new toolbox", () => {
  const upstreams = [UpstreamSchema.parse({ name: "a", transport: "stdio", command: process.execPath, args: [MOCK] })];

  it("removes only its own files when its row can't be saved", () => {
    // A list under a plain file: it reads as empty, and can't be written.
    const blocker = join(root, "not-a-folder");
    writeFileSync(blocker, "");
    const unwritable = join(blocker, "servers.json");

    const kept = toolboxDir("regfail");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "notes.txt"), "mine");
    expect(() => writeNewToolbox(planNewToolbox({ name: "regfail", upstreams }, unwritable), unwritable)).toThrow();
    expect(readFileSync(join(kept, "notes.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(kept, "gateway.yaml"))).toBe(false);
    expect(existsSync(join(kept, "policy.yaml"))).toBe(false);

    // A folder made for it, empty again, goes too.
    expect(() => writeNewToolbox(planNewToolbox({ name: "regfail-fresh", upstreams }, unwritable), unwritable)).toThrow();
    expect(existsSync(toolboxDir("regfail-fresh"))).toBe(false);
  });

  it("leaves a file that appeared after the plan, and writes nothing", () => {
    const plan = planNewToolbox({ name: "raced", upstreams }, registryPath);
    mkdirSync(plan.dir, { recursive: true });
    writeFileSync(plan.policyPath, "someone else's");
    expect(() => writeNewToolbox(plan, registryPath)).toThrow(expect.objectContaining({ status: 409 }));
    expect(readFileSync(plan.policyPath, "utf8")).toBe("someone else's");
    expect(existsSync(plan.configPath)).toBe(false);
    expect(registryIds()).not.toContain("raced");
  });

  it("refuses a toolbox with no servers", () => {
    expect(() => writeNewToolbox(planNewToolbox({ name: "nothing", upstreams: [] }, registryPath), registryPath)).toThrow(/at least one server/);
    expect(existsSync(toolboxDir("nothing"))).toBe(false);
  });

  it("finds an id for a 64-character name that is taken, and stops when every one is", () => {
    const name = "a".repeat(64);
    const id = uniqueId(name, new Set([name]));
    expect(id).toBe(`${"a".repeat(62)}-2`);
    expect(uniqueId(name, new Set([name, id]))).toBe(`${"a".repeat(62)}-3`);
    expect(() => uniqueId(name, { has: () => true } as unknown as ReadonlySet<string>)).toThrow(/is taken/);
    // Short names are numbered as before.
    expect(uniqueId("work", new Set(["work", "work-2"]))).toBe("work-3");
  });
});

describe("the simple picker's apps", () => {
  it("names a default place for each app, in the console's own words", () => {
    expect(defaultScopeFor("claude-desktop")).toBe("claude-desktop");
    expect(defaultScopeFor("claude-code")).toBe("user");
    expect(defaultScopeFor("cursor")).toBe("cursor-user");
    expect(defaultScopeFor("vscode")).toBe("vscode-user");
    expect(defaultScopeFor("codex")).toBe("codex");
    expect(defaultScopeFor("nope")).toBeUndefined();
    expect(APPS.map((a) => a.scope)).toEqual([
      "claude-desktop",
      "user",
      "cursor-user",
      "vscode-user",
      "codex",
      "copilot-cli",
      "antigravity",
      "devin",
      "junie",
      "windsurf"
    ]);
    expect(APPS.find((a) => a.id === "codex")!.label).toBe("Codex and the ChatGPT desktop app");
  });
});
