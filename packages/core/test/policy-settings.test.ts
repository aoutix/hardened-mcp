import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessPolicyChange,
  loadPolicy,
  parsePolicy,
  parsePolicySetting,
  parseRuleInput,
  policyDigest,
  previewPolicyFile,
  previewRulesOp,
  settingLoosens,
  writePolicyFile,
  writePolicyRules,
  writePolicySetting,
  type PolicyToolRef
} from "../src/index.js";

/**
 * The general policy writers: one setting, any rule, the whole file. Each is
 * held to the same rules as the narrow writers -- digest lock, validation, a
 * proof that only the intended part changed, and an acknowledgement for
 * anything that lets more through.
 */

const POLICY = `# Reviewed in git. Keep this comment.
version: 1
enforcement: enforce # applied, not only recorded
defaults:
  mode: read-only # reads run
rules:
  # Lookups are harmless.
  - id: allow-reads
    match: "get_*"
    effect: read
    decision: allow
  - id: approve-writes
    match: "create_*"
    effect: write
    decision: approve
  - id: refuse-deletes
    match: "delete_*"
    effect: destructive
    decision: deny
    reason: never delete
egress:
  allow: ["api.example.com"]
  methods: [GET, HEAD]
approvals:
  mode: cli
  ttl_seconds: 300
audit:
  enabled: true
  redact: [ssn]
`;

const TOOLS: PolicyToolRef[] = [
  { name: "get_note", effect: "read" },
  { name: "create_note", effect: "write" },
  { name: "delete_note", effect: "destructive" }
];

let dir: string;
let path: string;
const digest = () => policyDigest(loadPolicy(path));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-policy-settings-"));
  path = join(dir, "policy.yaml");
  writeFileSync(path, POLICY);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("writePolicySetting", () => {
  it("changes one value and keeps every comment and every other line", () => {
    const result = writePolicySetting({ policyPath: path, path: "defaults.mode", value: "locked", expectedDigest: digest() });
    expect(result.kind).toBe("written");
    const text = readFileSync(path, "utf8");
    expect(text).toBe(POLICY.replace("mode: read-only # reads run", "mode: locked # reads run"));
    expect(loadPolicy(path).defaults.mode).toBe("locked");
  });

  it("rewrites a one-line list in place, quoting what would not read back as itself", () => {
    const result = writePolicySetting({
      policyPath: path,
      path: "egress.allow",
      value: ["api.example.com", "*.internal.example.com"],
      expectedDigest: digest(),
      acknowledged: { loosens: true }
    });
    expect(result.kind).toBe("written");
    expect(readFileSync(path, "utf8")).toContain('allow: [api.example.com, "*.internal.example.com"]');
    expect(loadPolicy(path).egress.allow).toEqual(["api.example.com", "*.internal.example.com"]);
  });

  it("adds a key that is not written yet, and leaves the comments", () => {
    const result = writePolicySetting({
      policyPath: path,
      path: "results.on_injection",
      value: "quarantine",
      expectedDigest: digest()
    });
    expect(result.kind).toBe("written");
    const text = readFileSync(path, "utf8");
    expect(text).toContain("# Reviewed in git. Keep this comment.");
    expect(text).toContain("# Lookups are harmless.");
    expect(loadPolicy(path).results.on_injection).toBe("quarantine");
  });

  it("refuses a loosening without the acknowledgement, and says it needs one", () => {
    const result = writePolicySetting({ policyPath: path, path: "enforcement", value: "observe", expectedDigest: digest() });
    expect(result).toMatchObject({ kind: "refused", needs: "loosens" });
    expect(readFileSync(path, "utf8")).toBe(POLICY);
    const ok = writePolicySetting({
      policyPath: path,
      path: "enforcement",
      value: "observe",
      expectedDigest: digest(),
      acknowledged: { loosens: true }
    });
    expect(ok).toMatchObject({ kind: "written", loosens: true, before: "enforce", after: "observe" });
  });

  it("refuses a loosening outright under policy_overrides: false, but still tightens", () => {
    const loose = writePolicySetting({
      policyPath: path,
      path: "approvals.ttl_seconds",
      value: 3600,
      expectedDigest: digest(),
      overridesAllowed: false,
      acknowledged: { loosens: true }
    });
    expect(loose.kind).toBe("refused");
    expect((loose as { why: string }).why).toContain("policy_overrides");
    const tight = writePolicySetting({
      policyPath: path,
      path: "approvals.ttl_seconds",
      value: 60,
      expectedDigest: digest(),
      overridesAllowed: false
    });
    expect(tight.kind).toBe("written");
  });

  it("refuses a stale digest, policy_writes off, an unknown path and a bad value", () => {
    expect(writePolicySetting({ policyPath: path, path: "defaults.mode", value: "locked", expectedDigest: "nope" }).kind).toBe("stale");
    expect(
      writePolicySetting({ policyPath: path, path: "defaults.mode", value: "locked", expectedDigest: digest(), writesAllowed: false }).kind
    ).toBe("refused");
    expect(writePolicySetting({ policyPath: path, path: "audit.path", value: "/tmp/x", expectedDigest: digest() }).kind).toBe("refused");
    expect(() => parsePolicySetting("defaults.mode", "wide-open")).toThrow(/invalid value/);
    expect(() => parsePolicySetting("admin.scope", "x")).toThrow(/not a setting/);
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });

  it("refuses the tenant switches when there is no tenant block", () => {
    const result = writePolicySetting({ policyPath: path, path: "tenant.required", value: true, expectedDigest: digest() });
    expect(result.kind).toBe("refused");
  });
});

describe("the loosening table", () => {
  it.each([
    ["enforcement", "enforce", "observe", true],
    ["enforcement", "observe", "enforce", false],
    ["defaults.mode", "read-only", "approve-writes", true],
    ["defaults.mode", "locked", "read-only", true],
    ["defaults.mode", "approve-writes", "locked", false],
    ["defaults.on_unclassified", "deny", "approve", true],
    ["on_tool_change", "deny", "warn", true],
    ["results.on_injection", "quarantine", "label", true],
    ["results.on_secret", "warn", "quarantine", false],
    ["approvals.mode", "cli", "deny", false],
    ["approvals.mode", "deny", "cli", true],
    ["approvals.single_use", true, false, true],
    ["egress.allow", ["a.com"], ["a.com", "b.com"], true],
    ["egress.allow", ["a.com", "b.com"], ["a.com"], false],
    ["egress.methods", ["GET"], ["get"], false],
    ["egress.block_private_ips", true, false, true],
    ["egress.allow_http", false, true, true],
    ["audit.hash_chain", true, false, true],
    ["audit.redact", ["ssn"], [], true],
    ["audit.on_failure", "refuse", "continue", true],
    ["tenant.on_mismatch", "deny", "override", true]
  ])("%s %j → %j loosens: %s", (p, a, b, expected) => {
    expect(settingLoosens(p, a, b)).toBe(expected);
  });
});

describe("rules", () => {
  it("rewrites a hand-written glob rule in place and keeps its comment", () => {
    const rule = parseRuleInput({ id: "allow-reads", match: "get_*", effect: "read", decision: "approve" });
    const result = writePolicyRules({
      policyPath: path,
      op: { kind: "set", ruleId: "allow-reads", rule },
      expectedDigest: digest(),
      tools: TOOLS
    });
    expect(result).toMatchObject({ kind: "written", loosens: false });
    const text = readFileSync(path, "utf8");
    expect(text).toContain("  # Lookups are harmless.\n  - id: allow-reads");
    expect(loadPolicy(path).rules[0]!.decision).toBe("approve");
  });

  it("grades a change by what it does to each served tool", () => {
    const before = loadPolicy(path);
    const preview = previewRulesOp(before, { kind: "delete", ruleId: "refuse-deletes" }, TOOLS);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    // Under read-only, a delete with no rule is still refused by the posture...
    expect(preview.changes).toEqual([
      expect.objectContaining({ tool: "delete_note", before: "deny", after: "deny", afterRule: "defaults.mode" })
    ]);
    // ...but removing a refusal is graded by its shape too: the tool it covered
    // may be one the gateway is not serving right now.
    expect(preview.loosenReasons).toEqual(['rule "refuse-deletes", which said deny, is removed']);
  });

  it("calls allowing a write a loosening, and needs it confirmed", () => {
    const rule = parseRuleInput({ id: "allow-creates", match: "create_*", effect: "write", decision: "allow" });
    const op = { kind: "add" as const, rule, index: 0 };
    const refused = writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools: TOOLS });
    expect(refused).toMatchObject({ kind: "refused", needs: "loosens" });
    const written = writePolicyRules({
      policyPath: path,
      op,
      expectedDigest: digest(),
      tools: TOOLS,
      acknowledged: { loosens: true }
    });
    expect(written).toMatchObject({ kind: "written", loosens: true });
    expect(loadPolicy(path).rules.map((r) => r.id)).toEqual(["allow-creates", "allow-reads", "approve-writes", "refuse-deletes"]);
  });

  it("reorders, carrying each rule's comment, and refuses anything that is not a permutation", () => {
    const bad = writePolicyRules({
      policyPath: path,
      op: { kind: "order", order: ["allow-reads", "approve-writes"] },
      expectedDigest: digest(),
      tools: TOOLS
    });
    expect(bad).toMatchObject({ ok: false });
    const ok = writePolicyRules({
      policyPath: path,
      op: { kind: "order", order: ["refuse-deletes", "approve-writes", "allow-reads"] },
      expectedDigest: digest(),
      tools: TOOLS
    });
    expect(ok.kind).toBe("written");
    const text = readFileSync(path, "utf8");
    expect(text.indexOf("# Lookups are harmless.")).toBeGreaterThan(text.indexOf("id: refuse-deletes"));
    expect(text.indexOf("# Lookups are harmless.")).toBe(text.indexOf("- id: allow-reads") - "# Lookups are harmless.\n  ".length);
  });

  it("with no served tools to compare, a reorder that only moves refusals up is not loosening", () => {
    const result = writePolicyRules({
      policyPath: path,
      op: { kind: "order", order: ["refuse-deletes", "approve-writes", "allow-reads"] },
      expectedDigest: digest(),
      tools: []
    });
    expect(result).toMatchObject({ kind: "written", loosens: false });
  });

  it("never authors a regular expression, but carries one already there", () => {
    expect(() =>
      parseRuleInput({ id: "x", match: "get_*", decision: "allow", args: { q: { pattern: "^(a+)+$" } } })
    ).toThrow(/regular expression/);
    const existing = parseRuleInput({ id: "x", match: "get_*", decision: "allow", args: { q: { maxLength: 5 } } });
    const carried = { ...existing, args: { q: { maxLength: 5, pattern: "^a$" } } };
    expect(() => parseRuleInput(carried, carried)).not.toThrow();
  });

  it("removes the last rule as an empty list, once the refusal it lifts is confirmed", () => {
    writeFileSync(path, "version: 1\nrules:\n  - id: only\n    match: x\n    decision: deny\n");
    const op = { kind: "delete" as const, ruleId: "only" };
    const tools: PolicyToolRef[] = [{ name: "x", effect: "read" }];
    // Without the rule, a read runs under read-only: that is a loosening.
    expect(writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools })).toMatchObject({ needs: "loosens" });
    const result = writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools, acknowledged: { loosens: true } });
    expect(result.kind).toBe("written");
    expect(loadPolicy(path).rules).toEqual([]);
  });
});

describe("the whole file", () => {
  it("reports invalid YAML and an invalid policy as answers, not errors", () => {
    const before = loadPolicy(path);
    expect(previewPolicyFile(before, "version: 1\nrules: [\n", TOOLS)).toMatchObject({ valid: false });
    expect(previewPolicyFile(before, "version: 2\n", TOOLS).error).toContain("invalid policy");
  });

  it("grades settings and tool verdicts together", () => {
    const before = loadPolicy(path);
    const after = parsePolicy({ ...before, enforcement: "observe" });
    expect(assessPolicyChange(before, after, TOOLS).loosenReasons).toEqual(['enforcement goes from "enforce" to "observe"']);
  });

  it("treats a change it cannot grade as loosening", () => {
    const before = loadPolicy(path);
    const after = parsePolicy({ ...before, audit: { ...before.audit, path: "/somewhere/else.jsonl" } });
    expect(assessPolicyChange(before, after, TOOLS).loosens).toBe(true);
  });

  it("refuses a new regular expression in the text", () => {
    const text = POLICY.replace("    reason: never delete\n", "    reason: never delete\n    args:\n      id: { pattern: \"^(a+)+$\" }\n");
    const result = writePolicyFile({ policyPath: path, text, expectedDigest: digest(), tools: TOOLS });
    expect(result.kind).toBe("refused");
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });

  it("writes a comment-only edit, and a tightening, without asking", () => {
    const text = POLICY.replace("mode: read-only # reads run", "mode: locked # nothing runs");
    const result = writePolicyFile({ policyPath: path, text, expectedDigest: digest(), tools: TOOLS });
    expect(result).toMatchObject({ kind: "written", loosens: false });
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});

describe("rule edits for tools that are not served right now", () => {
  // Only get_note is live; nothing it is asked about changes in any of these.
  const LIVE: PolicyToolRef[] = [{ name: "get_note", effect: "read" }];
  const GUARDED = `version: 1
rules:
  - id: refuse-wipe
    match: "wipe_*"
    decision: deny
  - id: allow-reads
    match: "get_*"
    effect: read
    decision: allow
  - id: allow-wipe-logs
    match: "wipe_logs"
    decision: allow
`;

  it("treats a new allow rule matching no live tool as loosening, and refuses it under policy_overrides: false", () => {
    const rule = parseRuleInput({ id: "allow-absent", match: "absent_*", decision: "allow" });
    const op = { kind: "add" as const, rule };
    const before = loadPolicy(path);
    const preview = previewRulesOp(before, op, LIVE);
    expect(preview.ok && preview.changes).toEqual([]);
    expect(preview.ok && preview.loosenReasons).toEqual(['new rule "allow-absent" says allow']);
    expect(writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools: LIVE })).toMatchObject({
      kind: "refused",
      needs: "loosens"
    });
    const locked = writePolicyRules({
      policyPath: path,
      op,
      expectedDigest: digest(),
      tools: LIVE,
      overridesAllowed: false,
      acknowledged: { loosens: true }
    });
    expect(locked.kind).toBe("refused");
    expect((locked as { why: string }).why).toContain("policy_overrides: false");
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });

  it("treats changing a rule to approve from deny as loosening when it covers no live tool", () => {
    const rule = parseRuleInput({ id: "refuse-deletes", match: "delete_*", effect: "destructive", decision: "approve" });
    const preview = previewRulesOp(loadPolicy(path), { kind: "set", ruleId: "refuse-deletes", rule }, LIVE);
    expect(preview.ok && preview.loosens).toBe(true);
  });

  it("treats deleting a deny rule that covers only absent tools as loosening", () => {
    writeFileSync(path, GUARDED);
    const op = { kind: "delete" as const, ruleId: "refuse-wipe" };
    expect(writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools: LIVE })).toMatchObject({
      kind: "refused",
      needs: "loosens"
    });
    expect(
      writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools: LIVE, overridesAllowed: false }).kind
    ).toBe("refused");
  });

  it("treats moving an allow rule above a deny it followed as loosening, even with no live tool affected", () => {
    writeFileSync(path, GUARDED);
    const op = { kind: "order" as const, order: ["allow-wipe-logs", "refuse-wipe", "allow-reads"] };
    const preview = previewRulesOp(loadPolicy(path), op, LIVE);
    expect(preview.ok && preview.changes).toEqual([]);
    expect(preview.ok && preview.loosenReasons).toEqual([
      'rule "allow-wipe-logs" now comes before rule "refuse-wipe", which said deny'
    ]);
    expect(
      writePolicyRules({ policyPath: path, op, expectedDigest: digest(), tools: LIVE, overridesAllowed: false }).kind
    ).toBe("refused");
  });

  it("grades a raw file edit the same way", () => {
    const text = POLICY.replace(
      "rules:\n",
      'rules:\n  - id: allow-absent\n    match: "absent_*"\n    decision: allow\n'
    );
    expect(previewPolicyFile(loadPolicy(path), text, LIVE).loosenReasons).toEqual(['new rule "allow-absent" says allow']);
    expect(writePolicyFile({ policyPath: path, text, expectedDigest: digest(), tools: LIVE })).toMatchObject({
      kind: "refused",
      needs: "loosens"
    });
    expect(
      writePolicyFile({ policyPath: path, text, expectedDigest: digest(), tools: LIVE, overridesAllowed: false }).kind
    ).toBe("refused");
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });
});
