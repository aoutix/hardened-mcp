import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { parsePolicy } from "hmcp-core";
import { runAdoptCommand } from "../src/adopt-cli.js";

/**
 * The whole chain, against a running server: recognise it from what the
 * client runs, ask it what it offers, and write rules only for the tools it
 * actually answered with.
 *
 * The fixture advertises the filesystem server's tool names and is launched
 * with its package name in the arguments, which is exactly what detection
 * reads. Nothing here installs the real server -- the point is the chain, and
 * a pack that matched the wrong names would be caught by the probe either way.
 */
const FS_LIKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fs-like-upstream.mjs");

let root: string;
let home: string;
let project: string;
let registry: string;
let out: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-packadopt-"));
  home = join(root, "home");
  project = join(root, "project");
  registry = join(root, "servers.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  out = [];
  writeFileSync(
    join(project, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        // The package name is what detection reads, and it is in the args
        // exactly as a real `npx` invocation would carry it.
        files: { command: process.execPath, args: [FS_LIKE, "@modelcontextprotocol/server-filesystem"] }
      }
    })
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function adopt(extra: Record<string, unknown> = {}): Promise<string> {
  out = [];
  await runAdoptCommand({
    cwd: project,
    home,
    scope: "project",
    registry,
    local: true,
    apply: true,
    mode: "enforce",
    write: (line) => out.push(line),
    ...extra
  });
  return out.join("\n");
}

const policy = (): Record<string, never> =>
  parseYaml(readFileSync(join(project, ".hmcp", "policy.yaml"), "utf8"));

describe("adopting a server the gateway recognises", () => {
  it("classifies its tools, and says so rather than leaving it in the file", async () => {
    const report = await adopt();

    const rules = (policy() as unknown as { rules: { match: string; effect: string }[] }).rules;
    expect(rules.map((r) => r.match).sort()).toEqual(["files__move_file", "files__read_text_file", "files__write_file"]);
    expect(rules.find((r) => r.match === "files__read_text_file")!.effect).toBe("read");

    // Said out loud: a rule written for you is a rule you did not choose.
    expect(report).toMatch(/ready-made Filesystem MCP server classification/);
    // And honest about what it did not write, since the pack knows more tools
    // than this server advertised.
    expect(report).toMatch(/tool\(s\) the pack knows were not advertised/);
  });

  it("bounds a write to the folder the server was given, not the folder adopt ran from", async () => {
    // UT5: the bound was the console's working folder (often HOME), wider than
    // the server itself.
    const given = join(home, "Documents");
    mkdirSync(given, { recursive: true });
    // Written as its real path (the temp folder is under a symlink on macOS: /var is /private/var).
    const docs = realpathSync(given);
    writeFileSync(
      join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [FS_LIKE, "@modelcontextprotocol/server-filesystem", "~/Documents"] } } })
    );
    await adopt();
    const rules = (policy() as unknown as { rules: { match: string; args?: Record<string, unknown> }[] }).rules;

    expect(rules.find((r) => r.match === "files__write_file")!.args).toEqual({ path: { within: docs } });
    expect(rules.find((r) => r.match === "files__move_file")!.args).toEqual({
      source: { within: docs },
      destination: { within: docs }
    });
  });

  it("writes no bound, and says so, when the server was given no folder", async () => {
    const text = await adopt();
    const rules = (policy() as unknown as { rules: { match: string; args?: Record<string, unknown> }[] }).rules;
    expect(rules.find((r) => r.match === "files__write_file")!.args).toBeUndefined();
    expect(text).toMatch(/no path bound was written/);
  });

  it("writes a policy the gateway will actually load", async () => {
    await adopt();
    // The real check on a generated file: not that it looks right, but that
    // the loader it was generated for accepts it.
    expect(() => parsePolicy(policy())).not.toThrow();
  });

  it("writes none of it under --no-packs", async () => {
    await adopt({ noPacks: true });
    expect((policy() as unknown as { rules: unknown[] }).rules).toEqual([]);
  });
});

describe("the plan shows what the written rules will do", () => {
  it("decides each tool a ready-made rule names by that rule, even one the probe saw as unlabelled (UT5)", async () => {
    const { adoptPlan } = await import("../src/adopt-cli.js");
    const report = await adoptPlan({ cwd: project, home, scope: "project", registry, local: true });
    const ruled = report.tools.filter((t) => report.packs.some((p) => p.rules.some((r) => r.match === t.name)));
    expect(ruled.length).toBeGreaterThan(0);
    for (const t of ruled) expect(t.decidedBy).toMatch(/^pack-/);
  });

  it("a tool the probe left unlabelled, but a rule names, gets the rule's verdict", async () => {
    const { verdictFor } = await import("../src/adopt-cli.js");
    const tool = { localName: "memory__open_nodes", upstream: "memory", effect: null, effectSource: "unclassified", hidden: false, injection: null };
    const starting = { posture: "approve-writes", onUnclassified: "approve" } as never;
    expect(verdictFor(tool as never, starting, new Map([["memory__open_nodes", ["pack-memory-open_nodes", "allow"]]]))).toEqual(["run", "pack-memory-open_nodes"]);
  });
});
