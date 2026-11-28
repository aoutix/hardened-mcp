import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePolicy, readRegistry } from "hmcp-core";
import { parse as parseYaml } from "yaml";
import { AdoptCommandError, runAdoptCommand, runRevertCommand } from "../src/adopt-cli.js";
import { loadGatewayConfig } from "../src/config.js";
import { stableNodePath } from "../src/connect-client.js";

/**
 * Editing a config the client owns, and being able to put it back.
 *
 * The property that matters most is that `--revert` restores exactly what was
 * there. Everything else in this command is recoverable by editing a file; an
 * adoption that cannot be undone is not.
 */

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");

let root: string;
let home: string;
let project: string;
let registry: string;
let out: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-install-"));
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

function stdio(): Record<string, unknown> {
  return { command: process.execPath, args: [MOCK] };
}

function writeProjectFile(value: unknown): void {
  writeFileSync(join(project, ".mcp.json"), JSON.stringify(value, null, 2));
}

function readProjectFile(): { mcpServers: Record<string, unknown>; [k: string]: unknown } {
  return JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8"));
}

async function adopt(extra: Record<string, unknown> = {}): Promise<string> {
  out = [];
  await runAdoptCommand({
    cwd: project,
    home,
    scope: "project",
    registry,
    local: true,
    write: (line) => out.push(line),
    ...extra
  });
  return out.join("\n");
}

async function revert(extra: Record<string, unknown> = {}): Promise<string> {
  out = [];
  await runRevertCommand({
    cwd: project,
    home,
    scope: "project",
    registry,
    write: (line) => out.push(line),
    ...extra
  });
  return out.join("\n");
}

describe("installing", () => {
  it("replaces the adopted entries with a single gateway entry", async () => {
    writeProjectFile({ mcpServers: { notes: stdio(), other: stdio() } });
    await adopt({ apply: true });

    const after = readProjectFile();
    expect(Object.keys(after.mcpServers)).toEqual(["hmcp"]);
    expect(after.mcpServers["hmcp"]).toMatchObject({
      command: stableNodePath(),
      args: [expect.stringContaining("cli.js"), "serve", "-c", join(project, ".hmcp", "gateway.yaml")]
    });
  });

  it("leaves keys it does not own alone", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() }, someOtherTool: { keep: "this" } });
    await adopt({ apply: true });
    expect(readProjectFile().someOtherTool).toEqual({ keep: "this" });
  });

  it("writes a config that loads, fronting the adopted servers", async () => {
    writeProjectFile({ mcpServers: { notes: stdio(), "My-Other": stdio() } });
    await adopt({ apply: true });

    const loaded = loadGatewayConfig(join(project, ".hmcp", "gateway.yaml"));
    expect(loaded.config.upstreams.map((u) => u.name).sort()).toEqual(["my_other", "notes"]);
    expect(loaded.policy.defaults.mode).toBe("approve-writes");
  });

  it("moves the environment onto the gateway's entry so pass_env can find it", async () => {
    writeProjectFile({ mcpServers: { notes: { ...stdio(), env: { LOG_LEVEL: "debug", DATA_DIR: "/srv/notes" } } } });
    await adopt({ apply: true });

    expect(readProjectFile().mcpServers["hmcp"]).toMatchObject({ env: { LOG_LEVEL: "debug", DATA_DIR: "/srv/notes" } });
    const config = parseYaml(readFileSync(join(project, ".hmcp", "gateway.yaml"), "utf8")) as {
      upstreams: { pass_env?: string[] }[];
    };
    expect(config.upstreams[0]!.pass_env).toEqual(["DATA_DIR", "LOG_LEVEL"]);
    // And the values are not duplicated into the generated file.
    expect(readFileSync(join(project, ".hmcp", "gateway.yaml"), "utf8")).not.toMatch(/debug|\/srv\/notes/);
  });

  /*
   * R2 round 4, R4-3: a project's .mcp.json is a file people commit, so a key
   * in a server's env doesn't move onto the toolbox's entry there. It goes
   * into the locked keys, as a header key does, and gateway.yaml names it.
   */
  it("in a project, keeps env keys in the locked keys, not in the committed file", async () => {
    const key = "sk-R4projectKEY0123456789abcdefghij";
    writeProjectFile({
      mcpServers: { notes: { ...stdio(), env: { API_KEY: key, GH: "ghp_0123456789abcdefghijABCDEFGHIJ012345", LOG_LEVEL: "debug", HOST: "${HOST}" } } }
    });
    const original = readFileSync(join(project, ".mcp.json"));
    const report = await adopt({ apply: true });

    const committed = readFileSync(join(project, ".mcp.json"), "utf8");
    expect(committed).not.toContain(key);
    expect(committed).not.toContain("ghp_0123");
    // A setting that is not a key, and a ${VAR} the app expands, stay on the toolbox's entry as before.
    expect(readProjectFile().mcpServers["hmcp"]).toMatchObject({ env: { LOG_LEVEL: "debug", HOST: "${HOST}" } });
    expect(Object.keys((readProjectFile().mcpServers["hmcp"] as { env: Record<string, string> }).env).sort()).toEqual(
      ["HMCP_SECRETS_FILE", "HOST", "LOG_LEVEL"]
    );

    const yaml = readFileSync(join(project, ".hmcp", "gateway.yaml"), "utf8");
    expect(yaml).not.toContain(key);
    const config = parseYaml(yaml) as { upstreams: { env?: Record<string, unknown>; pass_env?: string[] }[] };
    expect(config.upstreams[0]!.env).toEqual({ API_KEY: { secret: "notes.api_key" }, GH: { secret: "notes.gh" } });
    expect(config.upstreams[0]!.pass_env).toEqual(["HOST", "LOG_LEVEL"]);
    const secrets = JSON.parse(readFileSync(join(home, ".hmcp", "secrets.json"), "utf8")) as Record<string, unknown>;
    expect(JSON.stringify(secrets)).toContain(key);
    expect(report).toMatch(/Kept API_KEY of "notes" in your locked keys as "notes.api_key"/);
    // It still loads.
    expect(loadGatewayConfig(join(project, ".hmcp", "gateway.yaml")).config.upstreams).toHaveLength(1);

    // Undo puts the original bytes back, and says which locked keys stay.
    const undone = await revert({ purge: true });
    expect(readFileSync(join(project, ".mcp.json")).equals(original)).toBe(true);
    expect(undone).toMatch(/These keys stay in your locked keys: notes\.api_key, notes\.gh\./);
  });

  it("outside a project, leaves env keys on the toolbox's entry, as before", async () => {
    const file = join(home, ".claude.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { notes: { ...stdio(), env: { API_KEY: "sk-user-scope-123" } } } }, null, 2));
    await adopt({ apply: true, scope: "user" });
    const after = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, { env?: Record<string, string> }> };
    expect(after.mcpServers["hmcp"]!.env).toMatchObject({ API_KEY: "sk-user-scope-123" });
  });

  it("keeps a skipped server configured directly in the client", async () => {
    writeProjectFile({ mcpServers: { notes: stdio(), legacy: { type: "sse", url: "https://x/sse" } } });
    await adopt({ apply: true });
    expect(Object.keys(readProjectFile().mcpServers).sort()).toEqual(["hmcp", "legacy"]);
  });

  it("writes a verbatim copy of the original file", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const before = readProjectFile();
    await adopt({ apply: true });
    expect(JSON.parse(readFileSync(join(project, ".hmcp", "backups", ".mcp.json.hmcp-backup"), "utf8"))).toEqual(before);
  });

  it("warns when the backups now hold a literal credential", async () => {
    // The backups copy the replaced entries verbatim, and whatever protected
    // the original file does not cover two new ones.
    writeProjectFile({ mcpServers: { notes: { ...stdio(), env: { TOKEN: "ghp_literal" } } } });
    const report = await adopt({ apply: true });
    expect(report).toMatch(/held a literal value/);
    expect(readFileSync(join(project, ".hmcp", "backups", ".mcp.json.hmcp-backup"), "utf8")).toMatch(/ghp_literal/);
  });

  it("says nothing about literals when every value was a ${VAR}", async () => {
    writeProjectFile({ mcpServers: { notes: { ...stdio(), env: { TOKEN: "${GH_PAT}" } } } });
    expect(await adopt({ apply: true })).not.toMatch(/held a literal value/);
  });

  it("pins the published version when not pointed at a local build", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, local: false, pinVersion: "0.1.0" });
    expect(readProjectFile().mcpServers["hmcp"]).toMatchObject({
      command: "npx",
      args: ["-y", "hmcp-gateway@0.1.0", "serve", "-c", join(project, ".hmcp", "gateway.yaml")]
    });
  });

  it("writes a relative -c path on request, for a config meant to be shared", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, relativeConfig: true });
    const entry = readProjectFile().mcpServers["hmcp"] as { args: string[] };
    expect(entry.args[entry.args.length - 1]).toBe(join(".hmcp", "gateway.yaml"));
  });

  it("prints the checklist, including why the console looks empty", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const report = await adopt({ apply: true, mode: "enforce" });
    expect(report).toMatch(/To confirm it is actually enforcing/);
    expect(report).toMatch(/NO tools/);
    expect(report).toMatch(/adopt --revert/);
  });

  it("prints the console note and the way back in observe mode too", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const report = await adopt({ apply: true });
    expect(report).toMatch(/NO tools/);
    expect(report).toMatch(/adopt --revert/);
  });
});

describe("running it twice", () => {
  it("is a no-op when nothing new has appeared", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });
    const after = readProjectFile();

    const report = await adopt({ apply: true });
    expect(report).toMatch(/Already adopted/);
    expect(report).toMatch(/Nothing to do/);
    expect(readProjectFile()).toEqual(after);
  });

  it("merges only the server that appeared since", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });

    const current = readProjectFile();
    writeProjectFile({ mcpServers: { ...current.mcpServers, later: stdio() } });
    const report = await adopt({ apply: true });

    expect(report).toMatch(/1 new server\(s\) appeared/);
    const loaded = loadGatewayConfig(join(project, ".hmcp", "gateway.yaml"));
    expect(loaded.config.upstreams.map((u) => u.name).sort()).toEqual(["later", "notes"]);
    expect(Object.keys(readProjectFile().mcpServers)).toEqual(["hmcp"]);
  });

  it("does not give a merged upstream a name the gateway already uses", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });

    const current = readProjectFile();
    // A second server whose name normalizes onto the first one's.
    writeProjectFile({ mcpServers: { ...current.mcpServers, "Notes": stdio() } });
    await adopt({ apply: true });

    const loaded = loadGatewayConfig(join(project, ".hmcp", "gateway.yaml"));
    expect(loaded.config.upstreams.map((u) => u.name).sort()).toEqual(["notes", "notes_2"]);
  });

  it("refuses a gateway entry it has no backup for", async () => {
    // Replacing an entry we cannot restore is not an operation with an undo.
    writeProjectFile({
      mcpServers: { hmcp: { command: "npx", args: ["-y", "hmcp-gateway", "serve"] }, notes: stdio() }
    });
    await expect(adopt({ apply: true })).rejects.toThrow(AdoptCommandError);
    await expect(adopt({ apply: true })).rejects.toThrow(/no adoption backup/);
  });

  it("recognises a renamed gateway entry by what it runs", async () => {
    writeProjectFile({ mcpServers: { "my-proxy": { command: "npx", args: ["-y", "hmcp-gateway", "serve"] } } });
    await expect(adopt({ apply: true })).rejects.toThrow(/already an hmcp gateway/);
  });
});

describe("reverting", () => {
  it("restores exactly what was there", async () => {
    const before = { mcpServers: { notes: stdio(), other: { ...stdio(), env: { K: "v" } } }, extra: { x: 1 } };
    writeProjectFile(before);
    await adopt({ apply: true });
    await revert();
    expect(readProjectFile()).toEqual(before);
  });

  it("removes the gateway entry and the backup record", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });
    // While connected, nothing sits loose in the project folder beside the file people commit (UT5 round 3).
    expect(existsSync(join(project, ".hmcp", "backups", ".mcp.json.adopt-backup.json"))).toBe(true);
    expect(readFileSync(join(project, ".hmcp", "backups", ".gitignore"), "utf8")).toMatch(/^\*$/m);
    expect(existsSync(join(project, ".hmcp-adopt-backup.json"))).toBe(false);
    expect(existsSync(join(project, ".mcp.json.hmcp-backup"))).toBe(false);
    await revert();
    expect(readProjectFile().mcpServers["hmcp"]).toBeUndefined();
    expect(existsSync(join(project, ".hmcp", "backups"))).toBe(false);
  });

  it("leaves the generated files unless asked to purge them", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });

    const report = await revert();
    expect(report).toMatch(/Left in place/);
    expect(existsSync(join(project, ".hmcp", "gateway.yaml"))).toBe(true);
  });

  it("deletes them with --purge", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });
    await revert({ purge: true });
    expect(existsSync(join(project, ".hmcp", "gateway.yaml"))).toBe(false);
  });

  it("refuses rather than clobbering a name taken since adoption", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });

    // Something else now answers to "notes". It is not this command's to
    // discard on the way to undoing its own work.
    const current = readProjectFile();
    writeProjectFile({ mcpServers: { ...current.mcpServers, notes: { command: "something-else" } } });

    await expect(revert()).rejects.toThrow(/now has a different server under each/);
    expect(readProjectFile().mcpServers["notes"]).toEqual({ command: "something-else" });
  });

  it("errors when there is no backup to revert from", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await expect(revert()).rejects.toThrow(/no adoption backup/);
  });

  it("restores the originals even if the gateway entry was removed by hand", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });
    writeProjectFile({ mcpServers: {} });

    const report = await revert();
    expect(report).toMatch(/is not in .* any more/);
    expect(Object.keys(readProjectFile().mcpServers)).toEqual(["notes"]);
  });
});

describe("the console registry", () => {
  it("records an absolute config path, because the console resolves it elsewhere", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });

    const entries = readRegistry(registry).servers;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.config_path).toBe(join(project, ".hmcp", "gateway.yaml"));
    expect(entries[0]!.kind).toBe("gateway");
  });

  it("derives an id a registry row accepts", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });
    expect(readRegistry(registry).servers[0]!.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
  });

  it("honours an explicit id", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, id: "my-gateway" });
    expect(readRegistry(registry).servers[0]!.id).toBe("my-gateway");
  });

  it("refuses an id already taken, before touching the client config", async () => {
    // The refusal has to come first. Rewriting the client config and then
    // failing to register would leave a gateway entry with no backup beside
    // it, which is the one state adopt itself refuses to touch -- reachable
    // here by a name clash in an unrelated file.
    writeFileSync(
      registry,
      JSON.stringify(
        {
          version: 1,
          servers: [
            {
              id: "taken",
              kind: "gateway",
              label: "other",
              config_path: "/x/gateway.yaml",
              added_at: "2026-01-01T00:00:00.000Z"
            }
          ]
        },
        null,
        2
      )
    );
    const before = { mcpServers: { notes: stdio() } };
    writeProjectFile(before);

    await expect(adopt({ apply: true, id: "taken" })).rejects.toThrow(/already has a server with id "taken"/);
    expect(readProjectFile()).toEqual(before);
    expect(existsSync(join(project, ".hmcp-adopt-backup.json"))).toBe(false);
    expect(readRegistry(registry).servers).toHaveLength(1);
  });

  it("skips registration on --no-register", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, register: false });
    expect(readRegistry(registry).servers).toEqual([]);
  });

  it("removes its own row on revert and leaves others alone", async () => {
    writeFileSync(
      registry,
      JSON.stringify(
        {
          version: 1,
          servers: [
            { id: "someone-else", kind: "gateway", label: "other", config_path: "/x/gateway.yaml", added_at: "2026-01-01T00:00:00.000Z" }
          ]
        },
        null,
        2
      )
    );
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });
    expect(readRegistry(registry).servers).toHaveLength(2);

    await revert();
    expect(readRegistry(registry).servers.map((s) => s.id)).toEqual(["someone-else"]);
  });

  it("does not add a second row when merging into an existing gateway", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true });

    const current = readProjectFile();
    writeProjectFile({ mcpServers: { ...current.mcpServers, later: stdio() } });
    await adopt({ apply: true });

    expect(readRegistry(registry).servers).toHaveLength(1);
  });
});

/**
 * What the client is told to run. The version was a literal in the source, so
 * it named 0.1.0 whatever was actually installed; and from a source checkout
 * the entry pointed at a package on the registry rather than at the build the
 * operator had just run `adopt` from -- which, before a release exists, is an
 * entry that cannot start.
 */
describe("the command adopt writes into the client's config", () => {
  it("pins the version of the package that is running, not a literal", async () => {
    const { version } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    ) as { version: string };
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, local: false, pinVersion: undefined });
    const entry = readProjectFile().mcpServers["hmcp"] as { command: string; args: string[] };
    expect(entry.command).toBe("npx");
    expect(entry.args.slice(0, 2)).toEqual(["-y", `hmcp-gateway@${version}`]);
  });

  it("points at this build when run from a source checkout and nothing says otherwise", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const output = await adopt({ apply: true, local: undefined, pinVersion: undefined });
    const entry = readProjectFile().mcpServers["hmcp"] as { command: string; args: string[] };
    expect(entry.command).toBe(stableNodePath());
    expect(entry.args[0]).toMatch(/cli\.js$/);
    expect(output).toMatch(/this checkout/);
  });

  it("uses the published package when a version is pinned explicitly", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, local: undefined, pinVersion: "9.9.9" });
    const entry = readProjectFile().mcpServers["hmcp"] as { command: string; args: string[] };
    expect(entry).toMatchObject({ command: "npx" });
    expect(entry.args[1]).toBe("hmcp-gateway@9.9.9");
  });
});

/**
 * Which mode a freshly adopted gateway starts in. Starting by enforcing is how
 * a trial ends at the first refusal, so the default is to observe -- and
 * because observing protects nothing, the choice is asked for out loud when
 * there is someone to ask, and stated either way.
 */
describe("the mode adopt starts a gateway in", () => {
  const policyOf = () =>
    parsePolicy(parseYaml(readFileSync(join(project, ".hmcp", "policy.yaml"), "utf8")), "generated");

  it("is observe when nothing says otherwise and there is nobody to ask", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const output = await adopt({ apply: true });
    expect(policyOf().enforcement).toBe("observe");
    expect(policyOf().defaults.on_unclassified).toBe("approve");
    expect(output).toMatch(/OBSERVE MODE/);
    // The next steps are the observe ones: watch, then look at what would change.
    expect(output).toMatch(/hmcp-gateway status/);
    expect(output).toMatch(/hmcp-gateway suggest/);
    expect(output).toMatch(/enforcement: enforce/);
  });

  it("is enforce when asked for, and then says how to prove it is enforcing", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const output = await adopt({ apply: true, mode: "enforce" });
    expect(policyOf().enforcement).toBe("enforce");
    expect(policyOf().defaults.on_unclassified).toBe("approve");
    expect(output).not.toMatch(/OBSERVE MODE/);
    expect(output).toMatch(/To confirm it is actually enforcing/);
  });

  it("asks, when it is applying and someone is there to answer", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    const questions: string[] = [];
    await adopt({
      apply: true,
      ask: async (question: string) => {
        questions.push(question);
        // The mode first; then, because it is enforcing, the client allow rule.
        return question.startsWith("Start in observe mode") ? "enforce" : "no";
      }
    });
    expect(questions).toHaveLength(2);
    expect(questions[0]).toMatch(/observe/);
    expect(questions[0]).toMatch(/enforce/);
    expect(questions[1]).toMatch(/asked twice/);
    expect(policyOf().enforcement).toBe("enforce");
  });

  it("takes an empty answer as observe, and refuses an answer it does not understand", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, ask: async () => "" });
    expect(policyOf().enforcement).toBe("observe");
    await revert();
    await expect(adopt({ apply: true, ask: async () => "yolo" })).rejects.toThrow(/observe or enforce/);
  });

  it("does not ask when the mode was given, or when it is only reporting", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    let asked = 0;
    const ask = async () => {
      asked++;
      return "enforce";
    };
    await adopt({ ask });
    await adopt({ apply: true, mode: "observe", ask });
    expect(asked).toBe(0);
    expect(policyOf().enforcement).toBe("observe");
  });

  it("can still be told to refuse unclassified tools outright", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, mode: "enforce", onUnclassified: "deny" });
    expect(policyOf().defaults.on_unclassified).toBe("deny");
  });
});

describe("adding a server to a gateway that is already in place", () => {
  it("keeps the mode that gateway is in, instead of resetting it to the default", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, mode: "enforce" });

    // A second server appears beside the gateway entry, and adopt is run again
    // with no mode given and nobody to ask.
    const file = readProjectFile();
    file.mcpServers["more"] = stdio();
    writeProjectFile(file);
    const questions: string[] = [];
    const output = await adopt({
      apply: true,
      ask: async (question: string) => {
        questions.push(question);
        return "no";
      }
    });

    const policy = parsePolicy(parseYaml(readFileSync(join(project, ".hmcp", "policy.yaml"), "utf8")), "generated");
    // Switching enforcement off is never something a merge does on its own,
    // and the mode is not a question a merge asks.
    expect(policy.enforcement).toBe("enforce");
    expect(questions.some((q) => q.startsWith("Start in observe mode"))).toBe(false);
    expect(output).not.toMatch(/OBSERVE MODE/);
  });
});

describe("a policy the operator has edited since adopting", () => {
  it("is left exactly as it is when a new server is merged in", async () => {
    writeProjectFile({ mcpServers: { notes: stdio() } });
    await adopt({ apply: true, mode: "enforce" });

    // What `hmcp-gateway suggest` output, pasted in, looks like.
    const policyPath = join(project, ".hmcp", "policy.yaml");
    const edited = readFileSync(policyPath, "utf8").replace(
      "rules: []",
      [
        "rules:",
        "  - id: suggested-notes__create_note",
        "    match: notes__create_note",
        "    effect: write",
        "    decision: allow",
        "    on_violation: approve",
        "    unknown_args: deny",
        "    args:",
        "      body: { maxLength: 64 }"
      ].join("\n")
    );
    expect(edited).toContain("suggested-notes__create_note");
    writeFileSync(policyPath, edited);

    const file = readProjectFile();
    file.mcpServers["more"] = stdio();
    writeProjectFile(file);
    const output = await adopt({ apply: true });

    // Regenerating the file would have thrown the rule away without a word.
    expect(readFileSync(policyPath, "utf8")).toBe(edited);
    expect(output).toMatch(/Kept\s.*policy\.yaml exactly as it is/);
    // The gateway config, which is generated, does describe both servers now.
    expect(loadGatewayConfig(join(project, ".hmcp", "gateway.yaml")).config.upstreams.map((u) => u.name).sort()).toEqual([
      "more",
      "notes"
    ]);
  });
});

describe("a second app connected for the same project folder (UT5)", () => {
  it("gets a toolbox of its own, and the first app keeps its servers", async () => {
    // VS Code, this project: one server.
    mkdirSync(join(project, ".vscode"), { recursive: true });
    writeFileSync(join(project, ".vscode", "mcp.json"), JSON.stringify({ servers: { weather: stdio() } }, null, 2));
    await adopt({ scope: "vscode-project", apply: true });
    const first = join(project, ".hmcp", "gateway.yaml");
    expect(loadGatewayConfig(first).config.upstreams.map((u) => u.name)).toEqual(["weather"]);

    // Claude Code, this project, the same folder: a different server.
    writeProjectFile({ mcpServers: { fetchy: stdio() } });
    const text = await adopt({ scope: "project", apply: true });
    expect(text).not.toMatch(/left from an earlier connection/);

    // VS Code's toolbox is untouched.
    expect(loadGatewayConfig(first).config.upstreams.map((u) => u.name)).toEqual(["weather"]);
    const vscodeEntry = (JSON.parse(readFileSync(join(project, ".vscode", "mcp.json"), "utf8")) as { servers: Record<string, { args: string[] }> }).servers["hmcp"]!;
    expect(vscodeEntry.args[vscodeEntry.args.indexOf("-c") + 1]).toBe(first);

    // Claude Code's is beside it.
    const ccEntry = readProjectFile().mcpServers["hmcp"] as { args: string[] };
    const second = ccEntry.args[ccEntry.args.indexOf("-c") + 1]!;
    expect(second).not.toBe(first);
    expect(second).toBe(join(project, ".hmcp", "claude-code", "gateway.yaml"));
    expect(loadGatewayConfig(second).config.upstreams.map((u) => u.name)).toEqual(["fetchy"]);

    // One console row per toolbox, never two for one file.
    const paths = readRegistry(registry).servers.map((s) => s.config_path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.sort()).toEqual([first, second].sort());
    // Named for the folder and the app, not for the folder the files sit in.
    expect(readRegistry(registry).servers.map((s) => s.label).sort()).toEqual(["project, Claude Code", "project, VS Code"]);
  });
});

describe("Claude Code's undo record (UT5)", () => {
  it("sits under the home folder's .hmcp, not loose in the home folder, and an older one is still found", async () => {
    const { backupPath, existingBackupPath } = await import("../src/client-config.js");
    const target = { scope: "user" as const, path: join(home, ".claude.json"), where: "mcpServers", key: "mcpServers", client: "Claude Code" };
    expect(backupPath(target)).toBe(join(home, ".hmcp", ".claude.json.adopt-backup.json"));
    writeFileSync(join(home, ".hmcp-adopt-backup.json"), "{}");
    expect(existingBackupPath(target)).toBe(join(home, ".hmcp-adopt-backup.json"));
    const project = { scope: "project" as const, path: join(root, "p", ".mcp.json"), where: "mcpServers", key: "mcpServers", client: "Claude Code" };
    expect(backupPath(project)).toBe(join(root, "p", ".hmcp", "backups", ".mcp.json.adopt-backup.json"));
  });

  it("a project's backups sit under its .hmcp/backups, kept out of git, and older ones beside the file are still found (UT5 round 3)", async () => {
    const { backupPath, wholeFileBackupPath } = await import("../src/client-config.js");
    const p = join(root, "q");
    const vscode = { scope: "vscode-project" as const, path: join(p, ".vscode", "mcp.json"), where: "servers", key: "servers", client: "VS Code" };
    expect(backupPath(vscode)).toBe(join(p, ".hmcp", "backups", ".vscode-mcp.json.adopt-backup.json"));
    expect(wholeFileBackupPath(vscode)).toBe(join(p, ".hmcp", "backups", ".vscode-mcp.json.hmcp-backup"));
    mkdirSync(join(p, ".vscode"), { recursive: true });
    writeFileSync(join(p, ".vscode", "mcp.json.hmcp-backup"), "{}");
    writeFileSync(join(p, ".vscode", ".hmcp-adopt-backup.json"), "{}");
    expect(wholeFileBackupPath(vscode)).toBe(join(p, ".vscode", "mcp.json.hmcp-backup"));
    expect(backupPath(vscode)).toBe(join(p, ".vscode", ".hmcp-adopt-backup.json"));
  });
});
