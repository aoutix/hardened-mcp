import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearToolRule,
  decide,
  loadPolicy,
  parseToolRuleDraft,
  policyDigest,
  previewClearToolRule,
  previewToolRule,
  PolicyWriteError,
  requiredInputsCaught,
  ruleIdFor,
  ruleToYaml,
  writeToolRule,
  writeUnclassifiedPosture,
  type ToolRuleDraft
} from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A policy with comments, a bounded rule and a deny carrying a reason — the
 * three shapes this writer has to get right. Comments are a requirement and not
 * a nicety: the product tells people to review this file in git, and a writer
 * that strips the explanation out of it destroys the artifact it was asked to
 * edit.
 */
const COMMENTED = `version: 1

# Nothing is reachable until it is classified.
defaults:
  mode: read-only
  on_unclassified: deny # the whole point

rules:
  # Reads from any upstream.
  - id: allow-reads
    match: "get_*"
    effect: read
    decision: allow

  # A write allowed to run while its arguments stay inside these limits.
  - id: small-notes
    match: create_note
    effect: write
    decision: allow
    on_violation: approve
    unknown_args: deny
    args:
      body: { maxLength: 120 }

  # Deletes are refused outright.
  - id: refuse-deletes
    match: "delete_*"
    effect: destructive
    decision: deny
    reason: this deployment never deletes records

audit:
  path: ./audit.jsonl
`;

const LIVE = ["get_note", "create_note", "delete_note", "frobnicate"];

function workspace(text = COMMENTED): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "hmcp-policy-write-"));
  dirs.push(dir);
  const path = join(dir, "policy.yaml");
  writeFileSync(path, text, "utf8");
  return { dir, path };
}

function draft(over: Partial<ToolRuleDraft> = {}): ToolRuleDraft {
  return { tool: "frobnicate", effect: "read", decision: "allow", actor: "reviewer", ...over };
}

function write(path: string, d: ToolRuleDraft, over: Record<string, unknown> = {}) {
  return writeToolRule({
    policyPath: path,
    draft: d,
    expectedDigest: policyDigest(loadPolicy(path)),
    knownToLiveSurface: true,
    liveTools: LIVE,
    now: new Date("2026-11-08T00:00:00Z"),
    ...over
  });
}

/** The verdict a real call lands on, bounds and all — not the posture. */
function verdictFor(path: string, tool: string, args: Record<string, unknown>) {
  return decide({ tool, policy: loadPolicy(path), args });
}

describe("setting a rule for a tool nothing classified", () => {
  it("writes an effect, which is the only field that can classify", () => {
    const { path } = workspace();
    expect(write(path, draft()).kind).toBe("written");
    const rule = loadPolicy(path).rules.find((r) => r.id === ruleIdFor("frobnicate"))!;
    expect(rule.effect).toBe("read");
    expect(decide({ tool: "frobnicate", policy: loadPolicy(path), argsUnknown: true }).kind).toBe("allow");
  });

  it("does not write the person's login name into the file", () => {
    const { path } = workspace();
    write(path, draft({ actor: "adityadas" }));
    const text = readFileSync(path, "utf8");
    expect(text).toContain("# Set from the console on 2026-11-08:");
    expect(text).not.toContain("adityadas");
  });

  it("keeps every comment in the file", () => {
    const { path } = workspace();
    write(path, draft());
    const text = readFileSync(path, "utf8");
    expect(text).toContain("# Nothing is reachable until it is classified.");
    expect(text).toContain("# the whole point");
    expect(text).toContain("# Deletes are refused outright.");
  });

  it("replaces the file by rename and leaves no temporary file", () => {
    const { dir, path } = workspace();
    const before = statSync(path).ino;
    write(path, draft());
    expect(statSync(path).ino).not.toBe(before);
    expect(readdirSync(dir).filter((f) => f.includes("tmp"))).toEqual([]);
  });

  it("preserves the file's mode rather than tightening it", () => {
    const { path } = workspace();
    const mode = statSync(path).mode & 0o777;
    write(path, draft());
    expect(statSync(path).mode & 0o777).toBe(mode);
  });
});

describe("changing a tool something already classified", () => {
  it("changes the decision of a tool an earlier glob governs, and nothing else", () => {
    const { path } = workspace();
    const before = loadPolicy(path);
    const result = write(path, draft({ tool: "get_note", effect: "read", decision: "approve" }));
    expect(result.kind).toBe("written");

    const after = loadPolicy(path);
    expect(decide({ tool: "get_note", policy: after, argsUnknown: true }).kind).toBe("approve");
    // Every other rule is untouched and in the same order.
    expect(after.rules.filter((r) => !r.id.startsWith("console-"))).toEqual(before.rules);
  });

  it("changes a tool's effect", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", effect: "write", decision: "approve" }));
    const rule = loadPolicy(path).rules.find((r) => r.id === ruleIdFor("get_note"))!;
    expect(rule.effect).toBe("write");
  });

  it("goes above the rule that governed it, so it is the one consulted", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", effect: "read", decision: "deny" }));
    const after = loadPolicy(path);
    expect(after.rules.map((r) => r.id)).toEqual([
      ruleIdFor("get_note"),
      "allow-reads",
      "small-notes",
      "refuse-deletes"
    ]);
  });

  it("rewrites its own rule in place rather than moving it", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", decision: "approve" }));
    const first = loadPolicy(path).rules.map((r) => r.id);

    const second = write(path, draft({ tool: "get_note", decision: "deny" }));
    expect(second.kind).toBe("written");
    expect(second.kind === "written" && second.action).toBe("update");
    expect(loadPolicy(path).rules.map((r) => r.id)).toEqual(first);
    expect(decide({ tool: "get_note", policy: loadPolicy(path), argsUnknown: true }).kind).toBe("deny");
  });

  it("does not change any other served tool's verdict", () => {
    const { path } = workspace();
    const before = loadPolicy(path);
    const others = LIVE.filter((t) => t !== "get_note");
    const was = others.map((t) => decide({ tool: t, policy: before, argsUnknown: true }));

    write(path, draft({ tool: "get_note", decision: "deny" }));

    const after = loadPolicy(path);
    others.forEach((t, i) => {
      const now = decide({ tool: t, policy: after, argsUnknown: true });
      expect(now.kind).toBe(was[i]!.kind);
      expect(now.ruleId).toBe(was[i]!.ruleId);
    });
  });
});

/**
 * The regression this whole feature risks.
 *
 * `decide()` takes the effect, the decision AND the bounds from one rule — the
 * first whose glob matches. A per-tool rule placed above a bounding rule
 * therefore unbounds the tool unless its bounds come along, and the outcome is
 * invisible in the file: a tool more bounded in policy than in practice.
 */
describe("bounds", () => {
  it("carries the governing rule's bounds, proven by a call that breaks them", () => {
    const { path } = workspace();
    const long = "x".repeat(200);
    expect(verdictFor(path, "create_note", { body: long }).kind).toBe("approve");

    const result = write(path, draft({ tool: "create_note", effect: "write", decision: "approve" }));
    expect(result.kind).toBe("written");

    const rule = loadPolicy(path).rules.find((r) => r.id === ruleIdFor("create_note"))!;
    expect(rule.args).toEqual({ body: { maxLength: 120 } });
    expect(rule.unknown_args).toBe("deny");
    expect(rule.on_violation).toBe("approve");

    // The bound still bites, and an unclaimed argument is still refused.
    expect(verdictFor(path, "create_note", { body: long }).kind).toBe("approve");
    expect(verdictFor(path, "create_note", { body: "ok", force: true }).kind).toBe("deny");
  });

  it("says where the bounds came from", () => {
    const { path } = workspace();
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ tool: "create_note", effect: "write", decision: "approve" })
    });
    expect(preview.carriedFrom).toBe("small-notes");
    expect(preview.bounds?.constraints).toEqual({ body: { maxLength: 120 } });
  });

  /**
   * The preview's verdict is computed with `argsUnknown`, which skips bounds
   * entirely — so it describes the tool's posture, not any real call. A preview
   * that printed only the verdict would tell someone their bounded tool "runs"
   * when half its calls are held.
   */
  it("reports bounds separately from the verdict, because the verdict ignores them", () => {
    const { path } = workspace();
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ tool: "create_note", effect: "write", decision: "allow" })
    });
    expect(preview.verdict.kind).toBe("allow");
    expect(preview.bounds).not.toBeNull();
    expect(preview.bounds!.onViolation).toBe("approve");
    expect(preview.bounds!.unknownArgs).toBe("deny");
  });

  it("refuses to drop bounds unless that is acknowledged", () => {
    const { path } = workspace();
    const d = draft({ tool: "create_note", effect: "write", decision: "allow", args: {} });
    const refused = write(path, d);
    expect(refused.kind).toBe("refused");
    expect(refused.kind === "refused" && refused.needs).toBe("dropBounds");
    expect(readFileSync(path, "utf8")).toBe(COMMENTED);

    const ok = write(path, { ...d, acknowledged: { dropBounds: true } });
    expect(ok.kind).toBe("written");
    expect(verdictFor(path, "create_note", { body: "x".repeat(200) }).kind).toBe("allow");
  });

  it("writes bounds that were chosen rather than carried", () => {
    const { path } = workspace();
    write(
      path,
      draft({
        tool: "create_note",
        effect: "write",
        decision: "allow",
        args: { body: { maxLength: 80 } },
        on_violation: "deny",
        unknown_args: "deny"
      })
    );
    expect(verdictFor(path, "create_note", { body: "x".repeat(100) }).kind).toBe("deny");
    expect(verdictFor(path, "create_note", { body: "short" }).kind).toBe("allow");
  });

  it("refuses a regular expression, because policy runs it on every call", () => {
    expect(() => parseToolRuleDraft(draft({ args: { body: { pattern: "(a+)+$" } } }))).toThrow(
      /regular expression/
    );
  });

  it("refuses coerce and required", () => {
    expect(() => parseToolRuleDraft(draft({ args: { n: { max: 5, coerce: true } } }))).toThrow(/coerce/);
    expect(() => parseToolRuleDraft(draft({ args: { n: { max: 5, required: true } } }))).toThrow(/required/);
  });

  it("refuses an argument path policy could not use", () => {
    expect(() => parseToolRuleDraft(draft({ args: { "items[2]": { max: 1 } } }))).toThrow(
      PolicyWriteError
    );
  });

  it("refuses more bounds than a person can read in a diff", () => {
    const args: Record<string, { max: number }> = {};
    for (let i = 0; i < 40; i++) args[`a${i}`] = { max: 1 };
    expect(() => parseToolRuleDraft(draft({ args }))).toThrow(/at most 32/);
  });
});

describe("overriding a decision a person wrote down", () => {
  it("refuses without the acknowledgement, and quotes their reason", () => {
    const { path } = workspace();
    const d = draft({ tool: "delete_note", effect: "destructive", decision: "approve" });
    const refused = write(path, d);
    expect(refused.kind).toBe("refused");
    expect(refused.kind === "refused" && refused.needs).toBe("overrideDeny");
    expect(refused.kind === "refused" && refused.why).toContain("never deletes records");
    expect(readFileSync(path, "utf8")).toBe(COMMENTED);
  });

  it("goes through with it", () => {
    const { path } = workspace();
    const result = write(path, {
      ...draft({ tool: "delete_note", effect: "destructive", decision: "approve" }),
      acknowledged: { overrideDeny: "refuse-deletes" }
    });
    expect(result.kind).toBe("written");
    expect(decide({ tool: "delete_note", policy: loadPolicy(path), argsUnknown: true }).kind).toBe("approve");
    expect(readFileSync(path, "utf8")).toContain('Overrides "refuse-deletes"');
  });

  it("refuses entirely when the deployment has policy_overrides off", () => {
    const { path } = workspace();
    const result = write(
      path,
      {
        ...draft({ tool: "delete_note", effect: "destructive", decision: "approve" }),
        acknowledged: { overrideDeny: "refuse-deletes" }
      },
      { overridesAllowed: false }
    );
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.why).toContain("policy_overrides");
    expect(readFileSync(path, "utf8")).toBe(COMMENTED);
  });

  it("still refuses a destructive tool running unasked without the nerve to say so", () => {
    const { path } = workspace();
    const d = {
      ...draft({ tool: "delete_note", effect: "destructive", decision: "allow" }),
      acknowledged: { overrideDeny: "refuse-deletes" }
    };
    expect(write(path, d).kind).toBe("refused");
    const ok = write(path, { ...d, acknowledged: { overrideDeny: "refuse-deletes", destructiveAllow: true } });
    expect(ok.kind).toBe("written");
  });

  it("warns when the chosen effect contradicts the tool's own name", () => {
    const { path } = workspace();
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ tool: "delete_note", effect: "read", decision: "allow" })
    });
    expect(preview.nameContradiction).toContain("destructive");
  });
});

describe("reverting to policy", () => {
  it("removes only our rule and restores what governed before", () => {
    const { path } = workspace();
    const before = readFileSync(path, "utf8");
    write(path, draft({ tool: "get_note", decision: "deny" }));
    expect(decide({ tool: "get_note", policy: loadPolicy(path), argsUnknown: true }).kind).toBe("deny");

    const cleared = clearToolRule({
      policyPath: path,
      tool: "get_note",
      expectedDigest: policyDigest(loadPolicy(path)),
      liveTools: LIVE
    });
    expect(cleared.kind).toBe("written");
    expect(decide({ tool: "get_note", policy: loadPolicy(path), argsUnknown: true }).ruleId).toBe("allow-reads");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("brings a stranded rule and its bounds back", () => {
    const { path } = workspace();
    write(path, {
      ...draft({ tool: "create_note", effect: "write", decision: "allow", args: {} }),
      acknowledged: { dropBounds: true }
    });
    expect(verdictFor(path, "create_note", { body: "x".repeat(200) }).kind).toBe("allow");

    clearToolRule({
      policyPath: path,
      tool: "create_note",
      expectedDigest: policyDigest(loadPolicy(path)),
      liveTools: LIVE
    });
    expect(verdictFor(path, "create_note", { body: "x".repeat(200) }).kind).toBe("approve");
  });

  /** "Revert to policy" sounds strictly safe and is not. */
  it("says when reverting would leave the tool unclassified and therefore refused", () => {
    const { path } = workspace();
    write(path, draft({ tool: "frobnicate", effect: "read", decision: "allow" }));
    const preview = previewClearToolRule({ policy: loadPolicy(path), tool: "frobnicate" })!;
    expect(preview.becomesUnclassified).toBe(true);
    expect(preview.verdict.kind).toBe("deny");
  });

  it("refuses a second clear rather than silently succeeding", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", decision: "deny" }));
    const once = clearToolRule({
      policyPath: path,
      tool: "get_note",
      expectedDigest: policyDigest(loadPolicy(path))
    });
    expect(once.kind).toBe("written");
    const twice = clearToolRule({
      policyPath: path,
      tool: "get_note",
      expectedDigest: policyDigest(loadPolicy(path))
    });
    expect(twice.kind).toBe("refused");
  });
});

/**
 * A comment before the *first* item of a block sequence belongs to the
 * sequence, not the item — so every splice at index 0 can move a comment onto
 * a rule it does not describe. Both directions corrupt a file somebody else
 * wrote, and both are invisible until a human reads the diff.
 */
/**
 * The claim the whole "review it in git" argument rests on: a one-rule change
 * produces a one-rule diff. Re-serialising the parsed document would quietly
 * reformat flow collections and fold long lines across the whole file, so the
 * edit is a line splice and this is what proves it.
 */
describe("the diff shows only what changed", () => {
  it("leaves every other line of the file byte-identical", () => {
    const { path } = workspace();
    write(path, draft({ tool: "create_note", effect: "write", decision: "approve" }));
    const after = readFileSync(path, "utf8").split("\n");
    const before = COMMENTED.split("\n");

    // Remove the inserted block and the file is exactly what it was.
    const added = after.length - before.length;
    expect(added).toBeGreaterThan(0);
    const start = after.findIndex((l, i) => l !== before[i]);
    const rest = [...after.slice(0, start), ...after.slice(start + added)];
    expect(rest.join("\n")).toBe(COMMENTED);
  });

  it("does not reformat a flow collection it did not touch", () => {
    const { path } = workspace(COMMENTED.replace("audit:", 'egress:\n  allow: ["api.example.com"]\naudit:'));
    const before = readFileSync(path, "utf8");
    write(path, draft());
    expect(readFileSync(path, "utf8")).toContain('allow: ["api.example.com"]');
    expect(before).toContain('allow: ["api.example.com"]');
  });

  it("changes one line for a posture flip, keeping the note beside it", () => {
    const { path } = workspace();
    writeUnclassifiedPosture({
      policyPath: path,
      value: "approve",
      expectedDigest: policyDigest(loadPolicy(path)),
      actor: "ada"
    });
    const after = readFileSync(path, "utf8");
    expect(after).toContain("on_unclassified: approve # the whole point");
    expect(after.split("\n").length).toBe(COMMENTED.split("\n").length);
  });
});

describe("comments stay with the rule they describe", () => {
  it("does not steal the first rule's comment when inserting above it", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", decision: "deny" }));
    const text = readFileSync(path, "utf8");
    const ours = text.indexOf(`id: ${ruleIdFor("get_note")}`);
    const theirs = text.indexOf("id: allow-reads");
    const note = text.indexOf("# Reads from any upstream.");
    // Their comment is still above their rule, below ours.
    expect(note).toBeGreaterThan(ours);
    expect(note).toBeLessThan(theirs);
  });

  it("takes its own comment away again when the rule is removed", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", decision: "deny" }));
    clearToolRule({
      policyPath: path,
      tool: "get_note",
      expectedDigest: policyDigest(loadPolicy(path)),
      liveTools: LIVE
    });
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("Set from the console");
    expect(text).toBe(COMMENTED);
  });
});

describe("the reserved id is not a licence", () => {
  /**
   * The prefix is forgeable, so it is not the authority. What makes a rewrite
   * safe is that the rule is *shaped* like one of ours. A rule that is not is
   * neither clobbered nor silently ignored.
   */
  it("refuses to rewrite a rule at our id that we did not shape", () => {
    const { path } = workspace(
      COMMENTED.replace(
        "  - id: allow-reads",
        "  - id: console-get_note\n" +
          "    match: \"get_*\"\n" +
          "    effect: read\n" +
          "    decision: allow\n" +
          "  - id: allow-reads"
      )
    );
    const result = write(path, draft({ tool: "get_note", decision: "deny" }));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.why).toContain("not one this console wrote");
    expect(result.kind === "refused" && result.why).toContain("rather than this tool's name exactly");
  });

  it("refuses to remove one either", () => {
    const { path } = workspace(
      COMMENTED.replace(
        "  - id: allow-reads",
        "  - id: console-get_note\n" +
          "    match: \"get_*\"\n" +
          "    effect: read\n" +
          "    decision: allow\n" +
          "  - id: allow-reads"
      )
    );
    const result = clearToolRule({
      policyPath: path,
      tool: "get_note",
      expectedDigest: policyDigest(loadPolicy(path))
    });
    expect(result.kind).toBe("refused");
  });

  it("refuses to update rather than reorder when a human put a rule above ours", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", decision: "approve" }));
    // Someone adds a broad rule above it by hand.
    const edited = readFileSync(path, "utf8").replace(
      "rules:",
      'rules:\n  - id: freeze\n    match: "*"\n    effect: read\n    decision: deny'
    );
    writeFileSync(path, edited, "utf8");

    const result = write(path, draft({ tool: "get_note", decision: "allow" }));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.why).toContain("consulted first");
    expect(readFileSync(path, "utf8")).toBe(edited);
  });
});

describe("reading the file's shape", () => {
  /**
   * A key called `id` nested inside `args:` is not the rule's id. Reading it
   * as one would look the rule up under the wrong name, so an update would
   * insert a duplicate rather than replace.
   */
  it("does not mistake a nested key for the rule's id", () => {
    const { path } = workspace(
      COMMENTED.replace(
        "    args:\n      body: { maxLength: 120 }",
        "    args:\n      id: { maxLength: 8 }\n      body: { maxLength: 120 }"
      )
    );
    // Setting a different tool must still place and read rules correctly.
    expect(write(path, draft({ tool: "get_note", decision: "approve" })).kind).toBe("written");
    const after = loadPolicy(path);
    expect(after.rules.map((r) => r.id)).toEqual([
      ruleIdFor("get_note"),
      "allow-reads",
      "small-notes",
      "refuse-deletes"
    ]);
    // And the nested bound is untouched.
    expect(after.rules.find((r) => r.id === "small-notes")!.args).toEqual({
      id: { maxLength: 8 },
      body: { maxLength: 120 }
    });
  });

  it("replaces its own rule rather than duplicating it, twice over", () => {
    const { path } = workspace();
    write(path, draft({ tool: "get_note", decision: "approve" }));
    write(path, draft({ tool: "get_note", decision: "deny" }));
    write(path, draft({ tool: "get_note", decision: "allow" }));
    const ours = loadPolicy(path).rules.filter((r) => r.id === ruleIdFor("get_note"));
    expect(ours).toHaveLength(1);
    expect(ours[0]!.decision).toBe("allow");
  });
});

describe("the rest of the boundary", () => {
  it("refuses a glob in place of a tool name", () => {
    expect(() => parseToolRuleDraft(draft({ tool: "get_*" }))).toThrow(PolicyWriteError);
    expect(() => parseToolRuleDraft(draft({ tool: "a{b,c}" }))).toThrow(PolicyWriteError);
  });

  it("refuses a tool no running gateway serves", () => {
    const { path } = workspace();
    const result = write(path, draft(), { knownToLiveSurface: false });
    expect(result.kind).toBe("refused");
    expect(readFileSync(path, "utf8")).toBe(COMMENTED);
  });

  it("refuses when policy_writes is off", () => {
    const { path } = workspace();
    expect(write(path, draft(), { writesAllowed: false }).kind).toBe("refused");
    expect(readFileSync(path, "utf8")).toBe(COMMENTED);
  });

  it("refuses a file that does not already validate", () => {
    const { path } = workspace("version: 1\nrules: [{ id: x }]\n");
    const result = writeToolRule({
      policyPath: path,
      draft: draft(),
      expectedDigest: "whatever",
      knownToLiveSurface: true
    });
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.why).toContain("does not validate");
  });

  it("reports a conflict rather than overwriting a file that changed", () => {
    const { path } = workspace();
    const stale = policyDigest(loadPolicy(path));
    writeFileSync(path, COMMENTED.replace("mode: read-only", "mode: approve-writes"), "utf8");
    const edited = readFileSync(path, "utf8");

    const result = writeToolRule({
      policyPath: path,
      draft: draft(),
      expectedDigest: stale,
      knownToLiveSurface: true
    });
    expect(result.kind).toBe("stale");
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it("writes only the fields that were decided, not the schema's defaults", () => {
    const { path } = workspace();
    write(path, draft());
    const written = loadPolicy(path).rules.find((r) => r.id === ruleIdFor("frobnicate"))!;
    // Defaults are filled in by the schema; what matters is that they are not
    // written into a file people read as though somebody chose them.
    const text = readFileSync(path, "utf8");
    const block = text.slice(text.indexOf(`id: ${ruleIdFor("frobnicate")}`));
    expect(block).not.toContain("on_violation");
    expect(block).not.toContain("unknown_args");
    expect(written.on_violation).toBe("deny");
  });

  it("renders the rule the same way the file does", () => {
    const { path } = workspace();
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ tool: "create_note", effect: "write", decision: "approve" })
    });
    const shown = ruleToYaml(preview.rule);
    expect(shown).toContain("maxLength: 120");
    expect(shown).toContain("unknown_args: deny");
    write(path, draft({ tool: "create_note", effect: "write", decision: "approve" }));
    // Everything the preview showed is in the file.
    const text = readFileSync(path, "utf8");
    for (const line of shown.split("\n")) expect(text).toContain(line.trim());
  });
});

/**
 * What a console-made rule does with an input its limits don't mention.
 *
 * The schema's default is `allow`, and stays so: changing it would change what
 * every existing policy does on upgrade. But a person who sets limits from the
 * console means "only calls like this", and a rule that bounds `amount` while
 * letting `force: true` straight through protects less than it reads. So when
 * a draft sets limits and says nothing about the rest, the rest is treated the
 * way the person chose for a call outside the limits. Without limits it stays
 * `allow`: `deny` there would refuse every call that has any input at all.
 */
describe("inputs the limits don't mention", () => {
  const unbounding = COMMENTED.replace("    unknown_args: deny\n", "");

  it("follows on_violation when the draft sets limits and says nothing else", () => {
    const { path } = workspace();
    const refused = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ effect: "write", args: { amount: { max: 10 } } })
    });
    expect(refused.rule.unknown_args).toBe("deny");
    const held = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ effect: "write", args: { amount: { max: 10 } }, on_violation: "approve" })
    });
    expect(held.rule.unknown_args).toBe("approve");

    write(path, draft({ effect: "write", args: { amount: { max: 10 } } }));
    expect(verdictFor(path, "frobnicate", { amount: 5 }).kind).toBe("allow");
    expect(verdictFor(path, "frobnicate", { amount: 5, force: true }).kind).toBe("deny");
  });

  it("follows on_violation over a governing rule when the draft chose its own limits", () => {
    const { path } = workspace(unbounding);
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ tool: "create_note", effect: "write", args: { body: { maxLength: 80 } }, on_violation: "approve" })
    });
    expect(preview.rule.unknown_args).toBe("approve");
  });

  it("stays allow when the rule has no limits", () => {
    const { path } = workspace();
    const preview = previewToolRule({ policy: loadPolicy(path), draft: draft() });
    expect(preview.rule.unknown_args).toBe("allow");
    write(path, draft());
    expect(verdictFor(path, "frobnicate", { anything: 1 }).kind).toBe("allow");
  });

  it("keeps an explicit choice", () => {
    const { path } = workspace();
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ effect: "write", args: { amount: { max: 10 } }, unknown_args: "allow" })
    });
    expect(preview.rule.unknown_args).toBe("allow");
  });

  /*
   * The trap in that default: bound `amount` on pay(to*, amount) and every
   * real call sends `to`, which no limit mentions, so every call is caught.
   * The preview's verdict skips bounds and cannot show it, so this names them.
   */
  it("names the required inputs it would catch on every call", () => {
    const schema = {
      type: "object",
      properties: { to: { type: "string" }, amount: { type: "integer" }, items: { type: "array" }, note: { type: "string" } },
      required: ["to", "amount", "items"]
    };
    const rule = (over: Record<string, unknown>) =>
      previewToolRule({ policy: loadPolicy(workspace().path), draft: draft({ effect: "write", ...over }) }).rule;
    expect(requiredInputsCaught(schema, rule({ args: { amount: { max: 10 } } }))).toEqual(["to", "items"]);
    // A bound under an input reaches it: not every call is caught on its account.
    expect(requiredInputsCaught(schema, rule({ args: { amount: { max: 10 }, "items[].qty": { max: 5 } } }))).toEqual(["to"]);
    // Let through, nothing is caught.
    expect(requiredInputsCaught(schema, rule({ args: { amount: { max: 10 } }, unknown_args: "allow" }))).toEqual([]);
    expect(requiredInputsCaught(undefined, rule({ args: { amount: { max: 10 } } }))).toEqual([]);
  });

  /** An empty bound claims an input with no limit on it: how "allow any value" is written. */
  it("lets an empty bound claim an input with no limit", () => {
    const { path } = workspace();
    write(path, draft({ effect: "write", args: { amount: { max: 10 }, to: {} } }));
    expect(loadPolicy(path).rules.find((r) => r.id === ruleIdFor("frobnicate"))!.args).toEqual({ amount: { max: 10 }, to: {} });
    expect(verdictFor(path, "frobnicate", { amount: 5, to: "ada" }).kind).toBe("allow");
    expect(verdictFor(path, "frobnicate", { amount: 5 }).kind).toBe("allow");
    expect(verdictFor(path, "frobnicate", { amount: 50, to: "ada" }).kind).toBe("deny");
    expect(verdictFor(path, "frobnicate", { amount: 5, to: "ada", force: true }).kind).toBe("deny");
  });

  /*
   * Our own rule for the tool, when one is already there, is what decides it
   * today: it sits above any pattern rule. A draft that says nothing about the
   * rest keeps what that rule says, so editing a rule never quietly lets more
   * through. The one exception is an edit that removes its last limit: with
   * no limits left, "let it through" is the only safe default.
   */
  const withOwn = (own: string) =>
    COMMENTED.replace(
      "  # Reads from any upstream.",
      `  - id: ${ruleIdFor("frobnicate")}\n    match: frobnicate\n    effect: write\n    decision: allow\n${own}\n  # Reads from any upstream.`
    ).replace('match: "get_*"', 'match: "{get_*,frob*}"');

  it("keeps our own rule's value when the draft says nothing", () => {
    const { path } = workspace(withOwn("    unknown_args: deny"));
    const policy = loadPolicy(path);
    expect(previewToolRule({ policy, draft: draft({ effect: "write" }) }).rule.unknown_args).toBe("deny");
    expect(previewToolRule({ policy, draft: draft({ effect: "write", args: {} }) }).rule.unknown_args).toBe("deny");
  });

  it("keeps our own rule's value over on_violation when limits are edited", () => {
    const { path } = workspace(withOwn("    unknown_args: deny\n    args:\n      amount: { max: 10 }"));
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ effect: "write", args: { amount: { max: 20 } }, on_violation: "approve" })
    });
    expect(preview.rule.unknown_args).toBe("deny");
  });

  it("lets the rest through once an edit removes the last limit, and asks for that to be acknowledged", () => {
    const { path } = workspace(withOwn("    unknown_args: deny\n    args:\n      amount: { max: 10 }"));
    const preview = previewToolRule({ policy: loadPolicy(path), draft: draft({ effect: "write", args: {} }) });
    expect(preview.rule.unknown_args).toBe("allow");
    // Named after the rule that limits it today: ours, not the pattern rule below it.
    expect(preview.dropsBounds).toBe(ruleIdFor("frobnicate"));
    expect(preview.currentBounds?.unknownArgs).toBe("deny");
  });

  /*
   * The reviewer's case: our rule limits `amount` and blocks the rest, nothing
   * below it, and an edit changes only the reason. The draft has no `args`,
   * so the limit goes; keeping "block the rest" without it would refuse every
   * call that has any input, with no prompt. Instead the drop is asked about.
   */
  it("asks before an edit that drops our rule's limits, however the draft leaves them out", () => {
    const own = "    unknown_args: deny\n    args:\n      amount: { max: 10 }";
    const solo = `version: 1\ndefaults:\n  mode: read-only\nrules:\n  - id: ${ruleIdFor("frobnicate")}\n    match: frobnicate\n    effect: write\n    decision: allow\n${own}\n`;
    for (const d of [draft({ effect: "write", reason: "new words" }), draft({ effect: "write", args: {} })]) {
      const preview = previewToolRule({ policy: loadPolicy(workspace(solo).path), draft: d });
      expect(preview.rule.args).toBeUndefined();
      expect(preview.rule.unknown_args).toBe("allow");
      expect(preview.dropsBounds).toBe(ruleIdFor("frobnicate"));
    }
  });

  it("counts letting the rest through as loosening, even when the verdict stays the same", () => {
    const { path } = workspace(withOwn("    unknown_args: deny\n    args:\n      amount: { max: 10 }"));
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ effect: "write", args: { amount: { max: 10 } }, unknown_args: "allow" })
    });
    expect(preview.verdict.kind).toBe(preview.current.kind);
    expect(preview.loosens).toBe(true);
    const kept = previewToolRule({ policy: loadPolicy(path), draft: draft({ effect: "write", args: { amount: { max: 10 } } }) });
    expect(kept.loosens).toBe(false);
  });

  it("carries the governing rule's value unchanged when the limits are carried", () => {
    const { path } = workspace(unbounding);
    const preview = previewToolRule({
      policy: loadPolicy(path),
      draft: draft({ tool: "create_note", effect: "write", decision: "approve" })
    });
    expect(preview.carriedFrom).toBe("small-notes");
    expect(preview.rule.on_violation).toBe("approve");
    expect(preview.rule.unknown_args).toBe("allow");
  });
});

describe("the unclassified posture", () => {
  it("flips deny to approve and nothing else", () => {
    const { path } = workspace();
    const before = loadPolicy(path);
    const result = writeUnclassifiedPosture({
      policyPath: path,
      value: "approve",
      expectedDigest: policyDigest(before),
      actor: "ada"
    });
    expect(result.kind).toBe("written");

    const after = loadPolicy(path);
    expect(after.defaults.on_unclassified).toBe("approve");
    expect(after.rules).toEqual(before.rules);
    expect(readFileSync(path, "utf8")).toContain("# Nothing is reachable until it is classified.");
    expect(decide({ tool: "frobnicate", policy: after, argsUnknown: true }).kind).toBe("approve");
  });

  it("refuses a value that is already set, and when policy_writes is off", () => {
    const { path } = workspace();
    expect(
      writeUnclassifiedPosture({
        policyPath: path,
        value: "deny",
        expectedDigest: policyDigest(loadPolicy(path)),
        actor: "ada"
      }).kind
    ).toBe("refused");
    expect(
      writeUnclassifiedPosture({
        policyPath: path,
        value: "approve",
        expectedDigest: policyDigest(loadPolicy(path)),
        actor: "ada",
        writesAllowed: false
      }).kind
    ).toBe("refused");
    expect(readFileSync(path, "utf8")).toBe(COMMENTED);
  });
});
