import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdoptCommand, runRevertCommand } from "../src/adopt-cli.js";

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");

/**
 * Once the gateway is enforcing, a write is asked about twice: the client
 * prompts for permission to call the gateway's tool at all, and then the
 * gateway holds the call for approval. The first question is the one that
 * teaches people to click through, and it is about a tool whose every call the
 * gateway is already deciding. `adopt` therefore offers to allow the gateway's
 * tools in the client.
 *
 * Only when the gateway is enforcing. In observe mode the client's prompt is
 * the only thing standing between the agent and a tool, and removing it would
 * leave nothing asking at all.
 */
let root: string;
let home: string;
let project: string;
let registry: string;
let out: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-allow-"));
  home = join(root, "home");
  project = join(root, "project");
  registry = join(root, "servers.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, ".mcp.json"),
    JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: [MOCK] } } }, null, 2)
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function adopt(extra: Record<string, unknown> = {}): Promise<string> {
  out = [];
  await runAdoptCommand({
    cwd: project,
    home,
    scope: "project",
    registry,
    local: true,
    apply: true,
    write: (line) => out.push(line),
    ...extra
  });
  return out.join("\n");
}
async function revert(): Promise<string> {
  out = [];
  await runRevertCommand({ cwd: project, home, scope: "project", registry, write: (line) => out.push(line) });
  return out.join("\n");
}

const settingsPath = () => join(project, ".claude", "settings.local.json");
const settings = () =>
  JSON.parse(readFileSync(settingsPath(), "utf8")) as { permissions?: { allow?: string[]; deny?: string[] }; [k: string]: unknown };

describe("the client allow rule, when the gateway enforces", () => {
  it("is added when asked for, and adopt says what it did and why", async () => {
    const output = await adopt({ mode: "enforce", clientAllow: true });
    expect(settings().permissions!.allow).toEqual(["mcp__hmcp"]);
    expect(output).toContain(settingsPath());
    expect(output).toMatch(/asked twice/);
    expect(output).toMatch(/the gateway/i);
  });

  it("keeps everything already in the client's settings", async () => {
    mkdirSync(dirname(settingsPath()), { recursive: true });
    writeFileSync(
      settingsPath(),
      JSON.stringify({ model: "x", permissions: { allow: ["Bash(npm test)"], deny: ["Read(./.env)"] } }, null, 2)
    );
    await adopt({ mode: "enforce", clientAllow: true });
    expect(settings()).toMatchObject({ model: "x", permissions: { deny: ["Read(./.env)"] } });
    expect(settings().permissions!.allow).toEqual(["Bash(npm test)", "mcp__hmcp"]);
  });

  it("uses the name the gateway's entry was given", async () => {
    await adopt({ mode: "enforce", clientAllow: true, entryName: "guard" });
    expect(settings().permissions!.allow).toEqual(["mcp__guard"]);
  });

  it("is not added unasked: it prints the rule, the file and the reason instead", async () => {
    const output = await adopt({ mode: "enforce" });
    expect(existsSync(settingsPath())).toBe(false);
    expect(output).toContain('"mcp__hmcp"');
    expect(output).toContain(settingsPath());
    expect(output).toMatch(/--client-allow/);
  });

  it("is offered when there is someone to ask, and a plain Enter accepts", async () => {
    const questions: string[] = [];
    await adopt({
      mode: "enforce",
      ask: async (question: string) => {
        questions.push(question);
        return "";
      }
    });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/asked twice/);
    expect(settings().permissions!.allow).toEqual(["mcp__hmcp"]);
  });

  it("is left out when the answer is no", async () => {
    await adopt({ mode: "enforce", ask: async () => "n" });
    expect(existsSync(settingsPath())).toBe(false);
  });

  it("refuses to touch a settings file it cannot read, before changing anything", async () => {
    mkdirSync(dirname(settingsPath()), { recursive: true });
    writeFileSync(settingsPath(), "{ not json");
    const before = readFileSync(join(project, ".mcp.json"), "utf8");
    await expect(adopt({ mode: "enforce", clientAllow: true })).rejects.toThrow(/settings\.local\.json/);
    expect(readFileSync(join(project, ".mcp.json"), "utf8")).toBe(before);
    expect(readFileSync(settingsPath(), "utf8")).toBe("{ not json");
  });
});

describe("the client allow rule, when the gateway only observes", () => {
  it("is refused outright, because nothing would be left asking", async () => {
    const before = readFileSync(join(project, ".mcp.json"), "utf8");
    await expect(adopt({ mode: "observe", clientAllow: true })).rejects.toThrow(/observe/);
    expect(existsSync(settingsPath())).toBe(false);
    expect(readFileSync(join(project, ".mcp.json"), "utf8")).toBe(before);
  });

  it("is not offered, and adopt says the client's own prompts are still the ones asking", async () => {
    let asked = 0;
    const output = await adopt({
      mode: "observe",
      ask: async () => {
        asked++;
        return "";
      }
    });
    expect(asked).toBe(0);
    expect(existsSync(settingsPath())).toBe(false);
    expect(output).toMatch(/client's own (permission )?prompts/);
  });
});

describe("undoing it", () => {
  it("removes the rule adopt added, and nothing else", async () => {
    mkdirSync(dirname(settingsPath()), { recursive: true });
    writeFileSync(settingsPath(), JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }, null, 2));
    await adopt({ mode: "enforce", clientAllow: true });
    const output = await revert();
    expect(settings().permissions!.allow).toEqual(["Bash(npm test)"]);
    expect(output).toMatch(/mcp__hmcp/);
  });

  it("leaves a rule that was already there before adopt ran", async () => {
    mkdirSync(dirname(settingsPath()), { recursive: true });
    writeFileSync(settingsPath(), JSON.stringify({ permissions: { allow: ["mcp__hmcp"] } }, null, 2));
    await adopt({ mode: "enforce", clientAllow: true });
    await revert();
    expect(settings().permissions!.allow).toEqual(["mcp__hmcp"]);
  });
});

describe("adding the rule later, to a gateway that is already in place", () => {
  it("works once that gateway is enforcing", async () => {
    await adopt({ mode: "enforce" });
    const output = await adopt({ clientAllow: true });
    expect(settings().permissions!.allow).toEqual(["mcp__hmcp"]);
    expect(output).toMatch(/asked twice/);
    await revert();
    expect(settings().permissions!.allow).toEqual([]);
  });

  it("is refused while that gateway is still observing", async () => {
    await adopt({ mode: "observe" });
    await expect(adopt({ clientAllow: true })).rejects.toThrow(/observe/);
    expect(existsSync(settingsPath())).toBe(false);
  });
});
