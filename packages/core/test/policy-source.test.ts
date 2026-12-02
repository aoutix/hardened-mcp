import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  describeReload,
  LIVE_POLICY_FIELDS,
  parsePolicy,
  PolicySource,
  type Policy
} from "../src/index.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "hmcp-policy-"));
  dirs.push(dir);
  return dir;
}

const base = {
  version: 1,
  defaults: { mode: "read-only" },
  rules: [
    { id: "transfers", match: "transfer_funds", effect: "write", decision: "allow", args: { amount: { max: 500 } } }
  ]
} as const;

function write(dir: string, body: unknown, name = "policy.yaml"): string {
  const path = join(dir, name);
  writeFileSync(path, typeof body === "string" ? body : stringifyYaml(body));
  return path;
}

function source(dir: string, body: unknown = base): { src: PolicySource; path: string; initial: Policy } {
  const path = write(dir, body);
  const initial = parsePolicy(body);
  return { src: new PolicySource(initial, { path }), path, initial };
}

describe("reloading a policy", () => {
  it("adopts a tightened bound without a restart", () => {
    const dir = workspace();
    const { src, path } = source(dir);
    expect(src.current().rules[0]!.args!["amount"]!.max).toBe(500);

    write(dir, { ...base, rules: [{ ...base.rules[0], args: { amount: { max: 10 } } }] });
    const result = src.reload();

    expect(result.kind).toBe("applied");
    expect(src.current().rules[0]!.args!["amount"]!.max).toBe(10);
    expect(path).toContain("policy.yaml");
  });

  it("names what changed, so the log says more than that something did", () => {
    const dir = workspace();
    const { src } = source(dir);
    write(dir, {
      ...base,
      defaults: { mode: "approve-writes" },
      rules: [...base.rules, { id: "no-deletes", match: "delete_*", decision: "deny" }]
    });
    const result = src.reload();
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    expect(result.summary).toMatch(/posture read-only → approve-writes/);
    expect(result.summary).toMatch(/rules added: no-deletes/);
    expect(result.from).not.toBe(result.to);
  });

  it("notices a reorder, because the first matching rule is the one that wins", () => {
    const dir = workspace();
    const two = {
      ...base,
      rules: [
        { id: "a", match: "transfer_*", decision: "deny" },
        { id: "b", match: "*", effect: "read", decision: "allow" }
      ]
    };
    const { src } = source(dir, two);
    write(dir, { ...two, rules: [two.rules[1], two.rules[0]] });
    const result = src.reload();
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    expect(result.summary).toMatch(/reordered/);
  });

  it("reports no change when the file is only reformatted", () => {
    const dir = workspace();
    const { src } = source(dir);
    // Same policy, different text: the digest is over the parsed policy.
    write(dir, `${stringifyYaml(base)}\n\n# a comment\n`);
    expect(src.reload().kind).toBe("unchanged");
  });
});

describe("a reload that cannot be trusted", () => {
  it("keeps the previous policy when the file does not parse", () => {
    const dir = workspace();
    const { src } = source(dir);
    write(dir, "rules: [this is : not : yaml");
    const result = src.reload();

    expect(result.kind).toBe("invalid");
    expect(src.current().rules[0]!.args!["amount"]!.max).toBe(500);
  });

  it("keeps the previous policy when the file is valid yaml but not a valid policy", () => {
    const dir = workspace();
    const { src } = source(dir);
    write(dir, { version: 1, defaults: { mode: "wide-open" } });
    const result = src.reload();

    expect(result.kind).toBe("invalid");
    expect(src.current().defaults.mode).toBe("read-only");
  });

  it("reads an empty file as invalid rather than as a policy that allows everything", () => {
    // What a reader sees mid-save. Failing closed here is the whole reason
    // this is safe to leave on by default.
    const dir = workspace();
    const { src } = source(dir);
    write(dir, "");
    expect(src.reload().kind).toBe("invalid");
    expect(src.current().rules).toHaveLength(1);
  });
});

describe("a change this process cannot actually apply", () => {
  it("adopts an egress change and tells the guard's holder to reconfigure", () => {
    // Egress used to be pinned here: the guard was built at startup, so
    // swapping the policy would have left it checking the old allowlist. It is
    // live now because the result says `egressChanged` and the gateway calls
    // `EgressGuard.reconfigure` in the same step.
    const dir = workspace();
    const { src } = source(dir, { ...base, egress: { allow: ["a.example.com"] } });
    write(dir, { ...base, egress: { allow: ["b.example.com"] } });
    const result = src.reload();

    expect(result).toMatchObject({ kind: "applied", egressChanged: true });
    expect(src.current().egress.allow).toEqual(["b.example.com"]);
  });

  it("refuses a change to where approvals or the audit log live", () => {
    const dir = workspace();
    for (const change of [
      { approvals: { store_path: "/tmp/elsewhere.sqlite" } },
      { audit: { path: "/tmp/elsewhere.jsonl" } },
      { tenant: { field: "org_id", source: { kind: "static", value: "acme" } } }
    ]) {
      const { src } = source(dir, base);
      write(dir, { ...base, ...change });
      const result = src.reload();
      expect(result.kind, JSON.stringify(change)).toBe("needs-restart");
    }
  });

  it("says a restart is needed, in words an operator can act on", () => {
    const dir = workspace();
    const { src } = source(dir, base);
    write(dir, { ...base, tool_budget: 5 });
    const result = src.reload();
    expect(describeReload(result)).toMatch(/tool_budget/);
    expect(describeReload(result)).toMatch(/Restart to pick it up/);
  });

  it("still adopts the approval mode and ttl, which are read per call", () => {
    const dir = workspace();
    const { src } = source(dir, base);
    write(dir, { ...base, approvals: { mode: "cli", ttl_seconds: 60 } });
    const result = src.reload();
    expect(result.kind).toBe("applied");
    expect(src.current().approvals.ttl_seconds).toBe(60);
  });
});

describe("the live/pinned contract", () => {
  /*
   * `LIVE_POLICY_FIELDS` is a claim that nothing captures those fields at
   * construction time, and this is what keeps the claim honest in both
   * directions. A field added to that list without being read per call would
   * be adopted and silently ignored; a field left off it that *is* read per
   * call would need a restart for no reason.
   *
   * The pinned half matters most. The failure it prevents is not a refusal —
   * it is a process enforcing the new rules with the old audit log or tenant,
   * publishing a digest that says it is running the new policy.
   *
   * `egress` is live because its holder reconfigures the guard on reload; the
   * result says so (`egressChanged`), and `egress-live.test.ts` proves the
   * guard really applies the new rules.
   */
  const liveChanges: Record<string, Record<string, unknown>> = {
    // Read per call by `enforceCall`, from the same snapshot as the rules, so
    // switching enforcement on is an edit rather than a restart.
    enforcement: { enforcement: "observe" },
    defaults: { defaults: { mode: "locked" } },
    rules: { rules: [{ id: "other", match: "*", effect: "read", decision: "allow" }] },
    "approvals.mode": { approvals: { mode: "cli" } },
    "approvals.ttl_seconds": { approvals: { ttl_seconds: 77 } },
    "approvals.single_use": { approvals: { single_use: false } },
    egress: { egress: { allow: ["other.example.com"] } }
  };

  it("covers every field it claims is live", () => {
    // So that adding one to the list without a case here is a failure rather
    // than an untested claim.
    expect(Object.keys(liveChanges).sort()).toEqual([...LIVE_POLICY_FIELDS].sort());
  });

  for (const [field, change] of Object.entries(liveChanges)) {
    it(`adopts a change to ${field}`, () => {
      const d = workspace();
      const path = write(d, base);
      const src = new PolicySource(parsePolicy(base), { path });

      write(d, { ...base, ...change });
      const result = src.reload();
      expect(result.kind, field).toBe("applied");
      // Only an egress change asks the guard's holder to reconfigure.
      if (result.kind === "applied") expect(result.egressChanged, field).toBe(field === "egress");
    });
  }

  it("adopts egress and rule changes together, and says the egress moved", () => {
    const d = workspace();
    const path = write(d, base);
    const src = new PolicySource(parsePolicy(base), { path });
    write(d, {
      ...base,
      rules: [{ ...base.rules[0], args: { amount: { max: 1 } } }],
      egress: { allow: ["api.example.com"], methods: ["GET", "POST"] }
    });
    const result = src.reload();
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    expect(result.egressChanged).toBe(true);
    expect(result.summary).toMatch(/egress: allowed api\.example\.com/);
    expect(result.summary).toMatch(/methods/);
    expect(src.current().egress.allow).toEqual(["api.example.com"]);
    expect(src.current().rules[0]!.args!["amount"]!.max).toBe(1);
  });

  const pinnedChanges: Record<string, Record<string, unknown>> = {
    name: { name: "renamed" },
    "approvals.store_path": { approvals: { store_path: "/tmp/other.sqlite" } },
    audit: { audit: { path: "/tmp/other.jsonl" } },
    tenant: { tenant: { field: "org_id", source: { kind: "static", value: "acme" } } },
    admin: { admin: { scope: "hmcp.admin" } },
    // Read once by the HTTP layer at startup; its refusals checked what was read then.
    authorization_server: { authorization_server: { enabled: true } },
    tool_budget: { tool_budget: 7 }
  };

  for (const [field, change] of Object.entries(pinnedChanges)) {
    it(`refuses a change to ${field} and keeps enforcing the old policy`, () => {
      const d = workspace();
      const path = write(d, base);
      const src = new PolicySource(parsePolicy(base), { path });

      write(d, { ...base, ...change });
      const result = src.reload();

      expect(result.kind, field).toBe("needs-restart");
      // The old policy is untouched, down to the bound that matters.
      expect(src.current().rules[0]!.args!["amount"]!.max).toBe(500);
    });
  }

  it("refuses a pinned change even when it arrives with rule changes attached", () => {
    // All or nothing: adopting the rules out of an edit whose other half
    // cannot be applied is the partial state this exists to prevent.
    const d = workspace();
    const path = write(d, base);
    const src = new PolicySource(parsePolicy(base), { path });

    write(d, {
      ...base,
      rules: [{ ...base.rules[0], args: { amount: { max: 1 } } }],
      tool_budget: 7
    });

    expect(src.reload().kind).toBe("needs-restart");
    expect(src.current().rules[0]!.args!["amount"]!.max).toBe(500);
  });
});

describe("watching for a change", () => {
  it("is unavailable for a policy written inline in the gateway config", () => {
    // The rest of that file configures upstream processes a reload cannot
    // touch, so adopting its rules while ignoring the rest would be worse
    // than not reloading at all.
    const src = new PolicySource(parsePolicy(base));
    expect(src.reloadable).toBe(false);
    expect(src.path).toBeNull();
    expect(src.reload().kind).toBe("unchanged");
  });

  it("sees a file replaced by rename, which is how a config is safely written", async () => {
    const dir = workspace();
    const { src, path } = source(dir);
    const seen: string[] = [];
    const stop = src.watch((r) => seen.push(r.kind), 10);

    const staged = join(dir, "policy.yaml.tmp");
    writeFileSync(staged, stringifyYaml({ ...base, rules: [{ ...base.rules[0], args: { amount: { max: 1 } } }] }));
    // A watch on the file itself follows the inode and would never fire here.
    renameSync(staged, path);

    await new Promise((r) => setTimeout(r, 120));
    stop();

    expect(seen).toContain("applied");
    expect(src.current().rules[0]!.args!["amount"]!.max).toBe(1);
  });

  it("stops when told to, and reports nothing afterwards", async () => {
    const dir = workspace();
    const { src } = source(dir);
    const seen: string[] = [];
    const stop = src.watch((r) => seen.push(r.kind), 10);
    stop();

    write(dir, { ...base, rules: [] });
    await new Promise((r) => setTimeout(r, 60));
    expect(seen).toEqual([]);
    expect(src.current().rules).toHaveLength(1);
  });
});
