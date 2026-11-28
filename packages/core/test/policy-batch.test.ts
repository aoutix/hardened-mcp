import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { applyPolicyBatch, parsePolicy, policyDigest, PolicyWriteError, writePolicyBatch } from "../src/index.js";

const POLICY = `# My policy. Written by hand; keep this comment.
version: 1
defaults:
  mode: read-only # reads run, writes refused
egress:
  # hosts Your toolbox may reach
  allow:
    - api.example.com # the one I use
rules:
  # the broad one
  - id: creates
    match: "*__create_*"
    effect: write
    decision: approve
`;

const packRule = (tool: string, decision = "allow", effect = "read") => ({
  id: `pack-github-${tool.split("__")[1]}`,
  match: tool,
  effect,
  decision
});

const install = {
  egressAllowAdd: ["api.github.com"],
  egressMethodsAdd: ["POST"],
  rules: [packRule("github__get_issue"), packRule("github__create_issue", "approve", "write")],
  comment: "added with GitHub from the catalog"
};

describe("applying a batch of policy changes", () => {
  it("keeps every comment and says what loosens", () => {
    const out = applyPolicyBatch(POLICY, install);
    for (const comment of ["# My policy. Written by hand; keep this comment.", "# reads run, writes refused", "# hosts Your toolbox may reach", "# the one I use", "# the broad one", "# added with GitHub from the catalog"]) {
      expect(out.text).toContain(comment);
    }
    expect(out.changed).toBe(true);
    expect(out.egressAdded).toEqual(["api.github.com"]);
    expect(out.methodsAdded).toEqual(["POST"]);
    expect(out.rulesAdded).toEqual(["pack-github-get_issue", "pack-github-create_issue"]);
    expect(out.loosens).toEqual(
      expect.arrayContaining(["Your toolbox may connect to api.github.com", "Your toolbox may send POST requests"])
    );
    expect(out.loosens.some((l) => l.includes("pack-github-get_issue"))).toBe(true);
    expect(out.digest).toBe(policyDigest(out.policy));
  });

  it("writes the methods defaults along with the addition when the file has none", () => {
    const out = applyPolicyBatch(POLICY, install);
    expect(out.policy.egress.methods).toEqual(["GET", "HEAD", "POST"]);
    expect(out.policy.egress.allow).toEqual(["api.example.com", "api.github.com"]);
  });

  it("places a tool's rule above the glob that would otherwise decide it", () => {
    const out = applyPolicyBatch(POLICY, install);
    expect(out.policy.rules.map((r) => r.id)).toEqual(["pack-github-create_issue", "creates", "pack-github-get_issue"]);
    // The comment written above the broad rule still sits above it.
    expect(out.text).toMatch(/# the broad one\n\s*- id: creates/);
  });

  it("is idempotent: applying it again changes nothing and loosens nothing", () => {
    const once = applyPolicyBatch(POLICY, install);
    const twice = applyPolicyBatch(once.text, install);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
    expect(twice.loosens).toEqual([]);
  });

  it("replaces a pack's rule by id, in place, keeping its comment", () => {
    const once = applyPolicyBatch(POLICY, install);
    const out = applyPolicyBatch(once.text, { rules: [packRule("github__get_issue", "approve")] });
    expect(out.rulesReplaced).toEqual(["pack-github-get_issue"]);
    expect(out.policy.rules.find((r) => r.id === "pack-github-get_issue")!.decision).toBe("approve");
    expect(out.policy.rules.map((r) => r.id)).toEqual(once.policy.rules.map((r) => r.id));
    expect(out.loosens).toEqual([]);
    expect(out.text).toContain("# added with GitHub from the catalog");
  });

  it("never overwrites a rule a person wrote for the same tool", () => {
    const text = POLICY + `  - id: mine\n    match: github__get_issue\n    effect: read\n    decision: deny\n`;
    const out = applyPolicyBatch(text, { rules: [packRule("github__get_issue")] });
    expect(out.changed).toBe(false);
    expect(out.rulesSkipped[0]!.why).toMatch(/mine/);
  });

  it("opens the local network in words a person can read", () => {
    const out = applyPolicyBatch(POLICY, {
      egressAllowAdd: ["127.0.0.1:8080"],
      egress: { block_private_ips: false, allow_http: true, allow_ip_literals: true }
    });
    expect(out.policy.egress).toMatchObject({ block_private_ips: false, allow_http: true, allow_ip_literals: true });
    expect(out.loosens).toEqual(
      expect.arrayContaining([
        "Your toolbox may connect to addresses on this computer and your local network",
        "Your toolbox may use unencrypted http:// connections",
        "Your toolbox may connect to bare IP addresses, not just names"
      ])
    );
  });

  it("does not call a tightening a loosening", () => {
    const loose = POLICY.replace("egress:\n", "egress:\n  allow_http: true # for the dev box\n");
    const out = applyPolicyBatch(loose, { egress: { allow_http: false } });
    expect(out.changed).toBe(true);
    expect(out.loosens).toEqual([]);
    expect(out.text).toContain("allow_http: false # for the dev box");
  });

  it("starts from an empty file and from `rules: []`", () => {
    const empty = applyPolicyBatch("", install);
    expect(parsePolicy(parseYaml(empty.text)).rules).toHaveLength(2);
    const flow = applyPolicyBatch("version: 1\nrules: [] # none yet\n", install);
    expect(flow.policy.rules).toHaveLength(2);
    expect(flow.text).not.toMatch(/rules: \[/);
  });

  it("refuses what the console could not write one at a time", () => {
    expect(() => applyPolicyBatch(POLICY, { egress: { allow: ["x"] } as never })).toThrow(/egressAllowAdd/);
    expect(() => applyPolicyBatch(POLICY, { egressAllowAdd: ["https://evil.example.com/"] })).toThrow(PolicyWriteError);
    expect(() => applyPolicyBatch(POLICY, { rules: [{ ...packRule("x"), match: "*" }] })).toThrow(/pattern/);
    expect(() =>
      applyPolicyBatch(POLICY, { rules: [{ ...packRule("a__b"), args: { q: { pattern: "(a+)+" } } }] })
    ).toThrow(PolicyWriteError);
    expect(() => applyPolicyBatch("version: [", install)).toThrow(/YAML/);
  });
});

describe("writing a batch", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const file = () => {
    const d = mkdtempSync(join(tmpdir(), "hmcp-batch-"));
    dirs.push(d);
    const p = join(d, "policy.yaml");
    writeFileSync(p, POLICY);
    return p;
  };

  it("refuses a loosening until it is acknowledged, then writes once", () => {
    const policyPath = file();
    const refused = writePolicyBatch({ policyPath, changes: install });
    expect(refused).toMatchObject({ kind: "refused", needs: "loosens" });
    expect(readFileSync(policyPath, "utf8")).toBe(POLICY);

    const written = writePolicyBatch({ policyPath, changes: install, acknowledged: { loosens: true } });
    expect(written.kind).toBe("written");
    expect(readFileSync(policyPath, "utf8")).toContain("api.github.com");
    expect(writePolicyBatch({ policyPath, changes: install }).kind).toBe("unchanged");
  });

  it("refuses under policy_overrides: false and on a stale digest", () => {
    const policyPath = file();
    expect(
      writePolicyBatch({ policyPath, changes: install, overridesAllowed: false, acknowledged: { loosens: true } })
    ).toMatchObject({ kind: "refused" });
    expect(writePolicyBatch({ policyPath, changes: install, expectedDigest: "nope" }).kind).toBe("stale");
    expect(writePolicyBatch({ policyPath, changes: install, writesAllowed: false }).kind).toBe("refused");
  });
});
