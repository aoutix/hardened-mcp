import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "hmcp-core";
import { adoptApply, adoptRevert } from "../src/adopt-cli.js";
import { backupPath, readBackup, sameJson, scopeTargets } from "../src/client-config.js";
import { connectClient } from "../src/connect-client.js";
import { importCandidates, moveOutOfClient, planImportSecrets, putBackInClient } from "../src/import-client.js";

/**
 * Bringing an app's own servers into a toolbox connected from the console:
 * which ones can come, under what name, where their keys go, and taking them
 * out of the app and putting them back -- all in a temp HOME.
 */

let root: string;
let home: string;
let project: string;
let gatewayYaml: string;

/* A key-shaped value assembled at run time, so no live-looking literal is committed. */
const KEY = ["ghp", "_", "a".repeat(36)].join("");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-import-"));
  home = join(root, "home");
  project = join(root, "project");
  const dir = join(home, ".hmcp", "gateways", "main");
  mkdirSync(project, { recursive: true });
  mkdirSync(dir, { recursive: true });
  gatewayYaml = join(dir, "gateway.yaml");
  writeFileSync(
    gatewayYaml,
    "# Created in the hardened-mcp console.\nversion: 1\nname: main\npolicy: ./policy.yaml\nupstreams:\n" +
      "  - name: notes\n    transport: stdio\n    command: node\n    args: [notes.js]\n"
  );
  writeFileSync(join(dir, "policy.yaml"), "# Created in the hardened-mcp console.\nversion: 1\n");
  opts = { scope: "user", cwd: project, home, platform: "darwin" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const claudeJson = () => join(home, ".claude.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
/** Read when called, so it is always this test's temp HOME and never the real one. */
let opts: { scope: "user"; cwd: string; home: string; platform: string };

const APP = {
  numStartups: 3,
  mcpServers: {
    notes: { command: "node", args: ["other-notes.js"] },
    same: { command: "node", args: ["notes.js"] },
    github: { command: "npx", args: ["-y", "github-mcp"], env: { GITHUB_TOKEN: KEY, LOG_LEVEL: "debug" } },
    fromenv: { command: "npx", args: ["x"], env: { API_KEY: "${MY_KEY}" } },
    old: { type: "sse", url: "https://old.example.com/sse" },
    web: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" } },
    local: { type: "http", url: "http://127.0.0.1:8931/mcp" }
  }
};

async function attached(): Promise<string> {
  const text = `${JSON.stringify(APP, null, 2)}\n`;
  writeFileSync(claudeJson(), text);
  await connectClient({ scope: "user", cwd: project, home, gatewayConfigPath: gatewayYaml, platform: "darwin" });
  return text;
}

describe("importCandidates", () => {
  it("lists every server but the toolbox, names clashes _2, and says why some can't come", async () => {
    await attached();
    const { candidates } = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml });
    const by = Object.fromEntries(candidates.map((c) => [c.key, c]));
    expect(Object.keys(by).sort()).toEqual(["fromenv", "github", "local", "notes", "old", "same", "web"]);
    expect(by["notes"]).toMatchObject({ importable: true, upstreamName: "notes_2" });
    expect(by["same"]).toMatchObject({ importable: true, inToolbox: "notes" });
    expect(by["fromenv"]!.importable).toBe(false);
    expect(by["fromenv"]!.reason).toMatch(/variable.*can't see/);
    expect(by["old"]).toMatchObject({ importable: false, transport: "sse" });
    expect(by["github"]).toMatchObject({ importable: true, upstreamName: "github", keySettings: ["GITHUB_TOKEN"] });
    expect(by["web"]).toMatchObject({ importable: true, keySettings: ["Authorization"] });
    expect(by["local"]).toMatchObject({ importable: true, needsLocalHttp: true });
  });
});

describe("planImportSecrets", () => {
  it("locks key-looking values, keeps plain ones as written, and writes nothing", async () => {
    await attached();
    const { candidates } = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml });
    const storePath = join(root, "secrets.json");
    const store = new SecretStore(storePath);
    const taken = new Map<string, string>();

    const github = planImportSecrets(candidates.find((c) => c.key === "github")!.plan!, store, taken);
    const u = github.plan.upstreams[0]!.upstream;
    expect(u.transport === "stdio" && u.env).toEqual({ GITHUB_TOKEN: { secret: "github.github_token" }, LOG_LEVEL: "debug" });
    expect(u.transport === "stdio" && u.pass_env).toEqual([]);
    expect(github.locks).toEqual([{ name: "github.github_token", value: KEY, label: "GITHUB_TOKEN for github" }]);

    const web = planImportSecrets(candidates.find((c) => c.key === "web")!.plan!, store, taken);
    const w = web.plan.upstreams[0]!.upstream;
    expect(w.transport === "http" && w.headers).toEqual({
      Authorization: { secret: "web.authorization", prefix: "Bearer " },
      Accept: "application/json"
    });
    expect(web.locks[0]).toMatchObject({ name: "web.authorization", value: KEY });
    expect(existsSync(storePath)).toBe(false);
  });
});

describe("moving servers out and back", () => {
  it("keeps each server in the undo record before taking it out, and puts it back exactly", async () => {
    await attached();
    const afterAttach = read(claudeJson());
    const target = scopeTargets({ cwd: project, home, platform: "darwin" }).find((t) => t.scope === "user")!;
    const { candidates } = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml });
    const github = candidates.find((c) => c.key === "github")!;

    moveOutOfClient(opts, { github: github.entry });
    expect(read(claudeJson()).mcpServers.github).toBeUndefined();
    expect(read(claudeJson()).mcpServers.hmcp).toBeDefined();
    expect(readBackup(target)!.replaced).toEqual({ github: APP.mcpServers.github });

    putBackInClient(opts, ["github"]);
    expect(sameJson(read(claudeJson()), afterAttach)).toBe(true);
    expect(readBackup(target)!.replaced).toEqual({});
  });

  it("refuses an entry that changed since it was checked, and a name taken again", async () => {
    await attached();
    const { candidates } = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml });
    expect(() => moveOutOfClient(opts, { github: { command: "something-else" } })).toThrow(/changed/);

    moveOutOfClient(opts, { github: candidates.find((c) => c.key === "github")!.entry });
    const raw = read(claudeJson());
    raw.mcpServers.github = { command: "mine" };
    writeFileSync(claudeJson(), JSON.stringify(raw));
    expect(() => putBackInClient(opts, ["github"])).toThrow(/again/);
    expect(read(claudeJson()).mcpServers.github).toEqual({ command: "mine" });
  });

  it.skipIf(process.getuid?.() === 0)("puts the record back when the app's file can't be written", async () => {
    await attached();
    const before = readFileSync(claudeJson(), "utf8");
    const target = scopeTargets({ cwd: project, home, platform: "darwin" }).find((t) => t.scope === "user")!;
    const record = readFileSync(backupPath(target), "utf8");
    const { candidates } = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml });
    // The record lives in ~/.hmcp; the app's file in the home folder itself, made read-only here.
    chmodSync(home, 0o500);
    try {
      expect(() => moveOutOfClient(opts, { github: candidates.find((c) => c.key === "github")!.entry })).toThrow();
    } finally {
      chmodSync(home, 0o700);
    }
    expect(readFileSync(claudeJson(), "utf8")).toBe(before);
    expect(readBackup(target)).toEqual(JSON.parse(record));
  });

  it("undoing the whole connection gives the app back every server, byte for byte", async () => {
    const original = await attached();
    const { candidates } = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml });
    const picked = candidates.filter((c) => c.key === "github" || c.key === "notes");
    moveOutOfClient(opts, Object.fromEntries(picked.map((c) => [c.key, c.entry])));

    const result = await adoptRevert({ scope: "user", cwd: project, home, registry: join(root, "r.json") });
    expect([...result.restored].sort()).toEqual(["github", "notes"]);
    expect(result.fileRestored).toBe("bytes");
    expect(readFileSync(claudeJson(), "utf8")).toBe(original);
    expect(existsSync(gatewayYaml)).toBe(true);
  });

  it("adopt still refuses a console toolbox, and now says where to bring servers in", async () => {
    await attached();
    await expect(adoptApply({ scope: "user", cwd: project, home, registry: join(root, "r.json") })).rejects.toThrow(/Bring in servers/);
  });

  it("refuses an app that isn't connected", () => {
    writeFileSync(claudeJson(), JSON.stringify(APP));
    expect(() => moveOutOfClient(opts, { github: APP.mcpServers.github })).toThrow(/Connect the app first/);
    expect(read(claudeJson())).toEqual(APP);
  });
});

describe("review fixes", () => {
  it("won't move servers out of a project the toolbox isn't connected to, though local shares one undo record", async () => {
    const a = join(root, "a");
    const b = join(root, "b");
    mkdirSync(a);
    mkdirSync(b);
    const bsrv = { command: "node", args: ["b.js"] };
    writeFileSync(claudeJson(), JSON.stringify({ projects: { [a]: { mcpServers: {} }, [b]: { mcpServers: { bsrv } } } }));
    await connectClient({ scope: "local", cwd: a, home, gatewayConfigPath: gatewayYaml, platform: "darwin" });
    const before = readFileSync(claudeJson(), "utf8");
    expect(() => moveOutOfClient({ scope: "local", cwd: b, home, platform: "darwin" }, { bsrv })).toThrow(/Connect the app first/);
    expect(readFileSync(claudeJson(), "utf8")).toBe(before);
  });

  it("won't move servers out once the toolbox's own entry was removed from the app by hand", async () => {
    await attached();
    const raw = read(claudeJson());
    delete raw.mcpServers.hmcp;
    writeFileSync(claudeJson(), JSON.stringify(raw));
    expect(() => moveOutOfClient(opts, { github: APP.mcpServers.github })).toThrow(/Connect the app first/);
  });

  it("won't put servers back into a different place than the import took them from", async () => {
    await attached();
    moveOutOfClient(opts, { github: APP.mcpServers.github });
    expect(() => putBackInClient(opts, ["github"], { where: "projects[/somewhere/else].mcpServers" })).toThrow(/different/);
    expect(read(claudeJson()).mcpServers.github).toBeUndefined();
    putBackInClient(opts, ["github"], { where: "mcpServers" });
    expect(read(claudeJson()).mcpServers.github).toEqual(APP.mcpServers.github);
  });

  it("a key in a command line or a web address can't be locked, so the server can't come in", async () => {
    const pg = ["postgresql://u", ":pw", "@db.example.com/app"].join("");
    writeFileSync(
      claudeJson(),
      JSON.stringify({
        mcpServers: {
          pg: { command: "npx", args: ["-y", "pg-mcp", pg] },
          query: { type: "http", url: "https://mcp.example.com/mcp?api_key=abc12345" },
          flag: { command: "npx", args: ["-y", "x-mcp", "--token", "abcdefgh1234"] },
          token: { command: "npx", args: ["-y", "x-mcp", KEY] },
          fine: { type: "http", url: "https://mcp.example.com/mcp?region=eu" }
        }
      })
    );
    await connectClient({ scope: "user", cwd: project, home, gatewayConfigPath: gatewayYaml, platform: "darwin" });
    const by = Object.fromEntries(importCandidates({ ...opts, gatewayConfigPath: gatewayYaml }).candidates.map((c) => [c.key, c]));
    for (const name of ["pg", "query", "flag", "token"]) {
      expect(by[name]!.importable).toBe(false);
      expect(by[name]!.reason).toMatch(/contains a key, which the toolbox can't lock/);
      expect(by[name]!.reason).not.toContain("abc12345");
    }
    expect(by["fine"]!.importable).toBe(true);
  });

  it("locks every env value but a few clearly harmless ones", async () => {
    writeFileSync(
      claudeJson(),
      JSON.stringify({
        mcpServers: {
          db: {
            command: "node",
            args: ["db.js"],
            env: {
              DB_PASS: "hunter2-not-keyish",
              CONN: "Server=x;Password=y",
              LOG_LEVEL: "debug",
              DATA_DIR: "/srv/data",
              CACHE_PATH: "redis://:pw@cache",
              LC_ALL: "C"
            }
          }
        }
      })
    );
    await connectClient({ scope: "user", cwd: project, home, gatewayConfigPath: gatewayYaml, platform: "darwin" });
    const c = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml }).candidates.find((x) => x.key === "db")!;
    expect([...c.keySettings].sort()).toEqual(["CACHE_PATH", "CONN", "DB_PASS"]);
    const { plan } = planImportSecrets(c.plan!, new SecretStore(join(root, "s.json")));
    const u = plan.upstreams[0]!.upstream;
    expect(u.transport === "stdio" && u.env).toEqual({
      DB_PASS: { secret: "db.db_pass" },
      CONN: { secret: "db.conn" },
      CACHE_PATH: { secret: "db.cache_path" },
      LOG_LEVEL: "debug",
      DATA_DIR: "/srv/data",
      LC_ALL: "C"
    });
  });

  it("is 'in both' only when the toolbox's copy uses the same settings and key, never just the same command", async () => {
    const WORK = ["ghp", "_", "w".repeat(36)].join("");
    writeFileSync(
      gatewayYaml,
      "version: 1\nname: main\npolicy: ./policy.yaml\nupstreams:\n" +
        "  - name: github\n    transport: stdio\n    command: npx\n    args: [-y, github-mcp]\n" +
        "    env:\n      GITHUB_TOKEN: { secret: work.github }\n      LOG_LEVEL: debug\n"
    );
    await attached();
    const store = new SecretStore(join(root, "s.json"));
    const stamp = new Date().toISOString();
    store.set("work.github", { kind: "value", value: WORK, label: "work", created_at: stamp, updated_at: stamp });
    const github = () => importCandidates({ ...opts, gatewayConfigPath: gatewayYaml, secrets: store }).candidates.find((c) => c.key === "github")!;
    // The app's own (personal) key is not the toolbox's work key: a normal import, under another name.
    expect(github()).toMatchObject({ upstreamName: "github_2" });
    expect(github().inToolbox).toBeUndefined();
    // A key that can't be read is not taken as the same either.
    const unread = importCandidates({ ...opts, gatewayConfigPath: gatewayYaml }).candidates.find((c) => c.key === "github")!;
    expect(unread.inToolbox).toBeUndefined();
    // The same key and the same settings: in both.
    store.set("work.github", { kind: "value", value: KEY, label: "work", created_at: stamp, updated_at: stamp });
    expect(github()).toMatchObject({ inToolbox: "github" });
  });

  it("an identical copy back in the app is not a clash for moving, putting back, or undoing the connection", async () => {
    const original = await attached();
    const target = scopeTargets({ cwd: project, home, platform: "darwin" }).find((t) => t.scope === "user")!;
    const putBackSame = () => {
      const raw = read(claudeJson());
      raw.mcpServers.github = APP.mcpServers.github;
      writeFileSync(claudeJson(), JSON.stringify(raw, null, 2));
    };
    moveOutOfClient(opts, { github: APP.mcpServers.github });
    putBackSame(); // the app wrote its old list back
    moveOutOfClient(opts, { github: APP.mcpServers.github });
    expect(read(claudeJson()).mcpServers.github).toBeUndefined();

    putBackSame();
    expect(putBackInClient(opts, ["github"]).restored).toEqual(["github"]);
    expect(read(claudeJson()).mcpServers.github).toEqual(APP.mcpServers.github);
    expect(readBackup(target)!.replaced).toEqual({});

    moveOutOfClient(opts, { github: APP.mcpServers.github });
    putBackSame();
    const result = await adoptRevert({ scope: "user", cwd: project, home, registry: join(root, "r.json") });
    expect(result.restored).toEqual(["github"]);
    expect(sameJson(read(claudeJson()), JSON.parse(original))).toBe(true);
  });
});

describe("review fixes, round 2: keys in command lines and addresses", () => {
  /* Opaque values assembled at run time; none is a real key. */
  const VAL = ["Zq8Wv3Lp", "0Rt6Yx2M", "n5Kd"].join("");
  const OPAQUE = ["Qx7pLm2V", "r9Tz4Kw8", "Nb3Hj6Fd"].join("");
  const HEX40 = "0123456789abcdef".repeat(3).slice(0, 40);
  const HEX64 = "0123456789abcdef".repeat(4);
  const config64 = Buffer.from(JSON.stringify({ apiKey: VAL })).toString("base64");

  const leaks: Record<string, unknown> = {
    accessToken: { type: "http", url: `https://mcp.example.com/mcp?accessToken=${VAL}` },
    authToken: { type: "http", url: `https://mcp.example.com/mcp?authToken=${VAL}` },
    apiToken: { type: "http", url: `https://mcp.example.com/mcp?apiToken=${VAL}` },
    clientSecret: { type: "http", url: `https://mcp.example.com/mcp?clientSecret=${VAL}` },
    tavily: { type: "http", url: `https://mcp.tavily.com/mcp/?tavilyApiKey=${VAL}` },
    opaquePath: { type: "http", url: `https://actions.example.com/mcp/${OPAQUE}/mcp` },
    configParam: { type: "http", url: `https://server.example.com/mcp?config=${config64}` },
    configJson: { type: "http", url: `https://server.example.com/mcp?config=${encodeURIComponent(JSON.stringify({ apiKey: VAL }))}` },
    githubToken: { command: "npx", args: ["-y", "x-mcp", "--github-token", VAL] },
    dbPassword: { command: "npx", args: ["-y", "x-mcp", "--db-password", VAL] },
    stripeKey: { command: "npx", args: ["-y", "x-mcp", `--stripe-api-key=${VAL}`] },
    bareKey: { command: "npx", args: ["-y", "x-mcp", "--key", VAL] },
    pat: { command: "npx", args: ["-y", "x-mcp", "--pat", VAL] },
    header: { command: "npx", args: ["-y", "mcp-remote", "https://x.example.com/mcp", "--header", `Authorization: Bearer ${VAL}`] },
    shortHeader: { command: "npx", args: ["-y", "mcp-remote", "https://x.example.com/mcp", "-H", `X-API-Key: ${VAL}`] },
    headerEq: { command: "npx", args: ["-y", "mcp-remote", `--header=Cookie:session=${VAL}`] },
    shortT: { command: "npx", args: ["-y", "x-mcp", "-t", KEY] }
  };
  const fine: Record<string, unknown> = {
    digest: { command: "docker", args: ["run", "-i", `ghcr.io/org/img@sha256:${HEX64}`] },
    gitHash: { command: "npx", args: ["-y", `github:org/repo#${HEX40}`] },
    atHash: { command: "npx", args: ["-y", `some-mcp@${HEX40}`] },
    authNone: { command: "npx", args: ["-y", "x-mcp", "--auth", "none"] },
    authEqNone: { command: "npx", args: ["-y", "x-mcp", "--auth=none"] },
    noAuth: { command: "npx", args: ["-y", "x-mcp", "--no-auth", "/srv/data"] },
    shortTPlain: { command: "npx", args: ["-y", "x-mcp", "-t", "stdio"] },
    tokenFile: { command: "npx", args: ["-y", "x-mcp", "--token-file", "/etc/x/token"] }
  };

  it("finds the key in each, and never says it", async () => {
    writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { ...leaks, ...fine } }));
    await connectClient({ scope: "user", cwd: project, home, gatewayConfigPath: gatewayYaml, platform: "darwin" });
    const by = Object.fromEntries(importCandidates({ ...opts, gatewayConfigPath: gatewayYaml }).candidates.map((c) => [c.key, c]));
    for (const name of Object.keys(leaks)) {
      expect({ name, importable: by[name]!.importable }).toEqual({ name, importable: false });
      expect(by[name]!.reason).toMatch(/contains a key/);
      for (const secret of [VAL, OPAQUE, config64, KEY]) expect(by[name]!.reason).not.toContain(secret);
    }
    for (const name of Object.keys(fine)) expect({ name, importable: by[name]!.importable }).toEqual({ name, importable: true });
  });

  it("names the same shapes so a failure message can have them taken out", async () => {
    const { keyWords } = await import("../src/import-client.js");
    expect(keyWords(["npx", "-y", "x-mcp", "--github-token", VAL])).toEqual([VAL]);
    expect(keyWords([`https://actions.example.com/mcp/${OPAQUE}/mcp`])).toEqual([`https://actions.example.com/mcp/${OPAQUE}/mcp`, OPAQUE]);
    expect(keyWords(["node", "server.js", "--auth", "none"])).toEqual([]);
  });
});
