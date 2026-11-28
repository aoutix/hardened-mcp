import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy } from "../src/policy.js";
import { clearToolRule, parseToolRuleDraft, writeToolRule } from "../src/policy-write.js";
import { policyDigest } from "../src/runtime-state.js";

/**
 * A policy with no rules yet writes them as `rules: []`, because YAML has no
 * other way to say "an empty list". That is exactly the file `adopt`
 * generates -- and the writer refused every single-line list, so the commands
 * `adopt` tells a new user to run (`hmcp-gateway rule`, the console's
 * Functions page) all failed on the file it had just written for them.
 *
 * An *empty* single-line list has nothing in it to reformat, so it can be
 * opened into a block list without touching anything else.
 */
const FILE = [
  "# Generated. This file is the one worth reviewing.",
  "version: 1",
  "",
  "defaults:",
  "  mode: approve-writes",
  "  on_unclassified: approve",
  "",
  "# Deliberately empty.",
  "rules: []",
  "",
  "# Approvals.",
  "approvals:",
  "  mode: both",
  ""
].join("\n");

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-emptyrules-"));
  path = join(dir, "policy.yaml");
  writeFileSync(path, FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function set(tool: string) {
  return writeToolRule({
    policyPath: path,
    draft: parseToolRuleDraft({ tool, effect: "read", decision: "allow", actor: "ada" }),
    expectedDigest: policyDigest(loadPolicy(path)),
    knownToLiveSurface: true,
    writesAllowed: true
  });
}

describe("a policy whose rules are written as an empty single-line list", () => {
  it("can have its first rule written", () => {
    const result = set("notes__frobnicate");
    expect(result.kind).toBe("written");
    const policy = loadPolicy(path);
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0]).toMatchObject({ match: "notes__frobnicate", effect: "read", decision: "allow" });
  });

  it("changes nothing else in the file", () => {
    set("notes__frobnicate");
    const after = readFileSync(path, "utf8").split("\n");
    for (const line of FILE.split("\n").filter((l) => l !== "rules: []")) expect(after).toContain(line);
    expect(after).toContain("rules:");
    expect(after).not.toContain("rules: []");
  });

  it("can take a second rule, and go back to empty when both are cleared", () => {
    set("notes__frobnicate");
    set("notes__other");
    expect(loadPolicy(path).rules).toHaveLength(2);
    for (const tool of ["notes__frobnicate", "notes__other"]) {
      const cleared = clearToolRule({
        policyPath: path,
        tool,
        expectedDigest: policyDigest(loadPolicy(path)),
        writesAllowed: true
      });
      expect(cleared.kind).toBe("written");
    }
    // An empty block list is not valid YAML for a list, so it has to be put
    // back the way it was found.
    expect(loadPolicy(path).rules).toEqual([]);
    expect(readFileSync(path, "utf8")).toContain("rules: []");
  });
});

describe("a policy whose rules are a single-line list with something in it", () => {
  it("is still refused, since that cannot be edited without reformatting it", () => {
    writeFileSync(path, FILE.replace("rules: []", 'rules: [{ id: a, match: "x", effect: read, decision: allow }]'));
    const result = set("notes__frobnicate");
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.why).toMatch(/single-line list/);
  });
});
