import { describe, expect, it } from "vitest";
import { BOUNDS_AGENT_NOTICE, decide, parsePolicy, type Policy } from "../src/index.js";

function policy(overrides: Record<string, unknown> = {}): Policy {
  return parsePolicy({ version: 1, ...overrides });
}

describe("posture defaults", () => {
  it("allows reads and refuses everything that mutates, by default", () => {
    const p = policy();
    expect(decide({ tool: "get_pet", effect: "read", policy: p }).kind).toBe("allow");
    expect(decide({ tool: "create_pet", effect: "write", policy: p }).kind).toBe("deny");
    expect(decide({ tool: "delete_pet", effect: "destructive", policy: p }).kind).toBe("deny");
  });

  it("escalates writes to approval under the approve-writes posture", () => {
    const p = policy({ defaults: { mode: "approve-writes" } });
    expect(decide({ tool: "get_pet", effect: "read", policy: p }).kind).toBe("allow");
    expect(decide({ tool: "create_pet", effect: "write", policy: p }).kind).toBe("approve");
    expect(decide({ tool: "delete_pet", effect: "destructive", policy: p }).kind).toBe("approve");
  });

  it("refuses reads too under the locked posture", () => {
    const p = policy({ defaults: { mode: "locked" } });
    expect(decide({ tool: "get_pet", effect: "read", policy: p }).kind).toBe("deny");
  });

  it("names the posture as the deciding rule so the log explains itself", () => {
    const d = decide({ tool: "create_pet", effect: "write", policy: policy() });
    expect(d.ruleId).toBe("defaults.mode");
    expect(d.reason).toMatch(/read-only posture refuses write/);
  });
});

describe("unclassified tools", () => {
  it("denies a tool with no effect - a newly added upstream tool is not reachable", () => {
    const d = decide({ tool: "mystery_tool", policy: policy() });
    expect(d.kind).toBe("deny");
    expect(d.ruleId).toBe("defaults.on_unclassified");
  });

  it("denies unclassified even when a rule would allow it", () => {
    const p = policy({ rules: [{ id: "wide-open", match: "*", decision: "allow" }] });
    expect(decide({ tool: "mystery_tool", policy: p }).kind).toBe("deny");
  });

  it("can be configured to ask instead of refuse", () => {
    const p = policy({ defaults: { on_unclassified: "approve" } });
    expect(decide({ tool: "mystery_tool", policy: p }).kind).toBe("approve");
  });
});

describe("rules", () => {
  const p = policy({
    rules: [
      { id: "reads", match: "get_*", effect: "read", decision: "allow" },
      { id: "no-delete", match: "delete_*", decision: "deny", reason: "deletes are never permitted here" },
      { id: "invoices", match: "create_invoice", effect: "write", decision: "approve" },
      { id: "catch-all", match: "*", effect: "read", decision: "allow" }
    ]
  });

  it("uses the first matching rule, not the most specific one", () => {
    const d = decide({ tool: "get_pet", policy: p });
    expect(d.ruleId).toBe("reads");
  });

  it("lets a rule reclassify effect, which is how a POST /search becomes a read", () => {
    const d = decide({ tool: "search_pets", effect: "write", policy: p });
    expect(d.effect).toBe("read");
    expect(d.ruleId).toBe("catch-all");
    expect(d.kind).toBe("allow");
  });

  it("surfaces a rule's own reason text", () => {
    expect(decide({ tool: "delete_pet", effect: "destructive", policy: p }).reason).toBe(
      "deletes are never permitted here"
    );
  });

  it("falls through to the posture when no rule matches", () => {
    const narrow = policy({ rules: [{ id: "only-pets", match: "get_pet", effect: "read", decision: "allow" }] });
    expect(decide({ tool: "get_order", effect: "write", policy: narrow }).ruleId).toBe("defaults.mode");
  });
});

describe("argument constraints", () => {
  const p = policy({
    rules: [
      {
        id: "small-transfers",
        match: "create_transfer",
        effect: "write",
        decision: "approve",
        args: { amount: { max: 50000, min: 1 }, currency: { enum: ["usd"] } }
      }
    ]
  });

  it("honors the rule when the arguments are in bounds", () => {
    const d = decide({ tool: "create_transfer", args: { amount: 100, currency: "usd" }, policy: p });
    expect(d.kind).toBe("approve");
  });

  it("denies rather than approves when a bound is exceeded", () => {
    const d = decide({ tool: "create_transfer", args: { amount: 50001, currency: "usd" }, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/exceeds the policy maximum of 50000/);
  });

  it("denies a value outside an enum", () => {
    const d = decide({ tool: "create_transfer", args: { amount: 10, currency: "btc" }, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/not one of/);
  });

  it("denies when a required argument is missing", () => {
    const req = policy({
      rules: [{ id: "r", match: "t", effect: "read", decision: "allow", args: { limit: { required: true } } }]
    });
    expect(decide({ tool: "t", args: {}, policy: req }).kind).toBe("deny");
  });

  it("denies when a pattern does not match", () => {
    const pat = policy({
      rules: [{ id: "r", match: "t", effect: "read", decision: "allow", args: { id: { pattern: "^[0-9]+$" } } }]
    });
    expect(decide({ tool: "t", args: { id: "../../etc/passwd" }, policy: pat }).kind).toBe("deny");
    expect(decide({ tool: "t", args: { id: "42" }, policy: pat }).kind).toBe("allow");
  });

  it("denies a numeric bound applied to a non-numeric value instead of coercing past it", () => {
    const d = decide({ tool: "create_transfer", args: { amount: "lots", currency: "usd" }, policy: p });
    expect(d.kind).toBe("deny");
  });
});

describe("argument bounds as an admission gate", () => {
  const bounded = (overrides: Record<string, unknown> = {}) =>
    policy({
      rules: [
        {
          id: "transfers",
          match: "transfer_funds",
          effect: "write",
          decision: "allow",
          args: { amount: { max: 500, min: 1 } },
          ...overrides
        }
      ]
    });

  it("lets the call run untouched while the arguments are inside the limits", () => {
    const d = decide({ tool: "transfer_funds", args: { amount: 500 }, policy: bounded() });
    expect(d.kind).toBe("allow");
  });

  it("holds the call for a human when they are not, under on_violation: approve", () => {
    const d = decide({
      tool: "transfer_funds",
      args: { amount: 5000 },
      policy: bounded({ on_violation: "approve" })
    });
    expect(d.kind).toBe("approve");
    expect(d.reason).toMatch(/exceeds the policy maximum of 500/);
  });

  it("still refuses outright when on_violation is unset, so no existing policy changes meaning", () => {
    expect(decide({ tool: "transfer_funds", args: { amount: 5000 }, policy: bounded() }).kind).toBe("deny");
  });

  it("never tells the agent what the limit is", () => {
    // The detailed reason names the bound, which makes it an oracle a model
    // can binary-search, and echoes a value `audit.redact` may be configured
    // to keep out of the record.
    const d = decide({
      tool: "transfer_funds",
      args: { amount: 5000 },
      policy: bounded({ on_violation: "approve" })
    });
    expect(d.agentReason).toBe(BOUNDS_AGENT_NOTICE);
    expect(d.agentReason).not.toMatch(/500/);
  });

  it("carries the individual bounds that failed, for the reviewer to read", () => {
    const d = decide({ tool: "transfer_funds", args: { amount: 5000 }, policy: bounded() });
    expect(d.violations).toHaveLength(1);
    expect(d.violations![0]).toMatch(/amount=5000 exceeds/);
  });

  it("treats an absent bounded argument as out of bounds, not as satisfying the bound", () => {
    // Omitting it leaves the upstream to apply its own default, which is the
    // unbounded value the bound existed to prevent.
    const d = decide({ tool: "transfer_funds", args: {}, policy: bounded() });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/bounded by policy but absent/);
  });

  it("lets a bounded argument be omitted when the policy says it is optional", () => {
    const p = policy({
      rules: [
        {
          id: "transfers",
          match: "transfer_funds",
          effect: "write",
          decision: "allow",
          args: { amount: { max: 500, optional: true } }
        }
      ]
    });
    expect(decide({ tool: "transfer_funds", args: {}, policy: p }).kind).toBe("allow");
  });

  it("describes a tool's posture rather than judging a call when there are no arguments to judge", () => {
    // The console asks this for every tool it lists. A bounded tool reported
    // as refused would describe a tool nobody can call, which is false.
    const d = decide({ tool: "transfer_funds", argsUnknown: true, policy: bounded() });
    expect(d.kind).toBe("allow");
  });

  it("does not let a string, a boolean or a one-element array satisfy a numeric bound", () => {
    for (const amount of ["500", true, [500], " 1 "]) {
      const d = decide({ tool: "transfer_funds", args: { amount }, policy: bounded() });
      expect(d.kind, JSON.stringify(amount)).toBe("deny");
      expect(d.reason).toMatch(/must be a number/);
    }
  });

  it("converts one anyway where the policy explicitly opts in", () => {
    const p = bounded({ args: { amount: { max: 500, coerce: true } } });
    expect(decide({ tool: "transfer_funds", args: { amount: "499" }, policy: p }).kind).toBe("allow");
    expect(decide({ tool: "transfer_funds", args: { amount: "501" }, policy: p }).kind).toBe("deny");
  });

  it("reaches an argument nested below the top level", () => {
    const p = bounded({ args: { "transfer.amount": { max: 500 } } });
    expect(decide({ tool: "transfer_funds", args: { transfer: { amount: 1 } }, policy: p }).kind).toBe("allow");
    const d = decide({ tool: "transfer_funds", args: { transfer: { amount: 1e9 } }, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/transfer\.amount=1000000000 exceeds/);
  });

  it("bounds every element of an array and names the one that broke it", () => {
    const p = bounded({ args: { "items[].qty": { max: 10 } } });
    const d = decide({
      tool: "transfer_funds",
      args: { items: [{ qty: 1 }, { qty: 99 }] },
      policy: p
    });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/items\[1\]\.qty=99 exceeds/);
  });

  it("bounds the total too, because per-item bounds alone permit a thousand items of ten", () => {
    const p = bounded({ args: { "items[].qty": { max: 10, sum_max: 50 } } });
    const inBounds = { items: Array.from({ length: 5 }, () => ({ qty: 10 })) };
    const overTotal = { items: Array.from({ length: 6 }, () => ({ qty: 10 })) };
    expect(decide({ tool: "transfer_funds", args: inBounds, policy: p }).kind).toBe("allow");
    const d = decide({ tool: "transfer_funds", args: overTotal, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/totals 60 across 6 values/);
  });

  it("bounds how many places a fanned-out path may match", () => {
    const p = bounded({ args: { "items[].qty": { max: 10, count_max: 2 } } });
    const two = { items: [{ qty: 1 }, { qty: 2 }] };
    const three = { items: [{ qty: 1 }, { qty: 2 }, { qty: 3 }] };
    expect(decide({ tool: "transfer_funds", args: two, policy: p }).kind).toBe("allow");
    const d = decide({ tool: "transfer_funds", args: three, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/matched 3 values, exceeding the policy maximum of 2/);
  });

  it("refuses a nested argument no bound claims, not just a top-level one", () => {
    // Leaves are compared segment by segment, so burying an unclaimed value
    // inside an object the rule does mention does not exempt it.
    const p = bounded({ args: { "transfer.amount": { max: 500 } }, unknown_args: "deny" });
    const ok = { transfer: { amount: 1 } };
    const smuggled = { transfer: { amount: 1, override: true } };
    expect(decide({ tool: "transfer_funds", args: ok, policy: p }).kind).toBe("allow");
    const d = decide({ tool: "transfer_funds", args: smuggled, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/"transfer\.override"/);
  });

  it("bounds how many items an array may carry", () => {
    const p = bounded({ args: { items: { maxItems: 2 } } });
    expect(decide({ tool: "transfer_funds", args: { items: [1, 2] }, policy: p }).kind).toBe("allow");
    expect(decide({ tool: "transfer_funds", args: { items: [1, 2, 3] }, policy: p }).kind).toBe("deny");
  });

  it("does not require array elements to exist, because nothing to bound is not an absence", () => {
    const p = bounded({ args: { "items[].qty": { max: 10 } } });
    expect(decide({ tool: "transfer_funds", args: { items: [] }, policy: p }).kind).toBe("allow");
  });

  it("refuses an argument no bound claims, under unknown_args: deny", () => {
    const p = bounded({ unknown_args: "deny" });
    expect(decide({ tool: "transfer_funds", args: { amount: 1 }, policy: p }).kind).toBe("allow");
    const d = decide({ tool: "transfer_funds", args: { amount: 1, force: true }, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/"force"/);
  });

  it("holds an unclaimed argument instead, under unknown_args: approve", () => {
    const p = bounded({ unknown_args: "approve" });
    expect(decide({ tool: "transfer_funds", args: { amount: 1, note: "hi" }, policy: p }).kind).toBe("approve");
  });

  it("passes an unclaimed argument when the rule leaves the world open, which is the default", () => {
    expect(decide({ tool: "transfer_funds", args: { amount: 1, force: true }, policy: bounded() }).kind).toBe(
      "allow"
    );
  });

  it("counts a bound on a container as claiming everything under it", () => {
    const p = bounded({ args: { items: { maxItems: 5 } }, unknown_args: "deny" });
    expect(decide({ tool: "transfer_funds", args: { items: [{ qty: 1 }] }, policy: p }).kind).toBe("allow");
  });

  it("applies the stricter of the two when a bound holds and an unclaimed argument is refused", () => {
    const p = bounded({ on_violation: "approve", unknown_args: "deny" });
    const d = decide({ tool: "transfer_funds", args: { amount: 5000, force: true }, policy: p });
    expect(d.kind).toBe("deny");
  });

  it("applies a rule's bounds to a tool the upstream never classified", () => {
    // These used to be skipped entirely: the unclassified return came first,
    // so the call was held with none of its bounds applied.
    const p = policy({
      defaults: { on_unclassified: "approve" },
      rules: [
        { id: "t", match: "transfer_funds", decision: "allow", args: { amount: { max: 500 } } }
      ]
    });
    const d = decide({ tool: "transfer_funds", args: { amount: 5000 }, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.ruleId).toBe("t");
  });

  it("does not let a bound soften an unclassified tool policy says to refuse", () => {
    const p = policy({
      defaults: { on_unclassified: "deny" },
      rules: [
        {
          id: "t",
          match: "transfer_funds",
          decision: "allow",
          on_violation: "approve",
          args: { amount: { max: 500 } }
        }
      ]
    });
    const d = decide({ tool: "transfer_funds", args: { amount: 5000 }, policy: p });
    expect(d.kind).toBe("deny");
  });

  it("keeps a redacted value out of the violation message", () => {
    // The message goes into the audit log and in front of a human, so
    // `audit.redact` has to mean the value is kept out of both.
    const p = policy({
      audit: { redact: ["amount"] },
      rules: [
        { id: "t", match: "transfer_funds", effect: "write", decision: "allow", args: { amount: { max: 500 } } }
      ]
    });
    const d = decide({ tool: "transfer_funds", args: { amount: 49000 }, policy: p });
    expect(d.kind).toBe("deny");
    expect(d.reason).toContain("<redacted>");
    expect(d.reason).not.toContain("49000");
    // The bound itself is still named: that is policy, not caller data.
    expect(d.reason).toMatch(/maximum of 500/);
  });

  it("redacts a value sitting under a redacted parent, as redactArgs does", () => {
    const p = policy({
      audit: { redact: ["secrets"] },
      rules: [
        {
          id: "t",
          match: "t",
          effect: "write",
          decision: "allow",
          args: { "secrets.amount": { max: 10 } }
        }
      ]
    });
    const d = decide({ tool: "t", args: { secrets: { amount: 99 } }, policy: p });
    expect(d.reason).not.toContain("99");
  });

  it("refuses a policy whose argument path cannot be read, at load time", () => {
    expect(() =>
      policy({
        rules: [{ id: "t", match: "t", decision: "allow", args: { "items[0]": { max: 1 } } }]
      })
    ).toThrow(/not a usable argument path/);
  });

  it("refuses a constraint that is both required and optional", () => {
    expect(() =>
      policy({
        rules: [
          { id: "t", match: "t", decision: "allow", args: { a: { required: true, optional: true } } }
        ]
      })
    ).toThrow(/cannot both be set/);
  });

  it("refuses on_violation: allow, because a bound that permits is not a bound", () => {
    expect(() =>
      policy({ rules: [{ id: "t", match: "t", decision: "allow", on_violation: "allow" }] })
    ).toThrow();
  });
});

describe("tenant scoping", () => {
  const p = policy({
    rules: [{ id: "reads", match: "*", effect: "read", decision: "allow" }],
    tenant: { field: "org_id", aliases: ["organization_id"], source: { kind: "env", name: "ORG" } }
  });

  it("allows a call that names its own tenant", () => {
    const d = decide({ tool: "list_invoices", args: { org_id: "acme" }, policy: p, tenant: { expected: "acme" } });
    expect(d.kind).toBe("allow");
  });

  it("denies a call that names a different tenant, whatever the rules say", () => {
    const d = decide({ tool: "list_invoices", args: { org_id: "globex" }, policy: p, tenant: { expected: "acme" } });
    expect(d.kind).toBe("deny");
    expect(d.ruleId).toBe("tenant.on_mismatch");
    expect(d.reason).toMatch(/tenant scope violation/);
  });

  it("catches a foreign tenant supplied under an alias", () => {
    const d = decide({
      tool: "list_invoices",
      args: { organization_id: "globex" },
      policy: p,
      tenant: { expected: "acme" }
    });
    expect(d.kind).toBe("deny");
  });

  it("catches a foreign tenant supplied under a differently-cased key", () => {
    const d = decide({ tool: "list_invoices", args: { Org_Id: "globex" }, policy: p, tenant: { expected: "acme" } });
    expect(d.kind).toBe("deny");
  });

  it("refuses to run at all when a required tenant cannot be resolved", () => {
    const d = decide({ tool: "list_invoices", policy: p, tenant: { expected: undefined } });
    expect(d.kind).toBe("deny");
    expect(d.ruleId).toBe("tenant.required");
  });

  it("silently overrides instead of denying when configured to", () => {
    const overriding = policy({
      rules: [{ id: "reads", match: "*", effect: "read", decision: "allow" }],
      tenant: { field: "org_id", source: { kind: "env", name: "ORG" }, on_mismatch: "override" }
    });
    const d = decide({
      tool: "list_invoices",
      args: { org_id: "globex" },
      policy: overriding,
      tenant: { expected: "acme" }
    });
    expect(d.kind).toBe("allow");
  });

  it("tenant checks run ahead of effect classification, so an unclassified cross-tenant call reports the real cause", () => {
    const d = decide({ tool: "mystery", args: { org_id: "globex" }, policy: p, tenant: { expected: "acme" } });
    expect(d.ruleId).toBe("tenant.on_mismatch");
  });
});

describe("policy validation", () => {
  it("rejects duplicate rule ids, which would make the audit log ambiguous", () => {
    expect(() =>
      parsePolicy({
        version: 1,
        rules: [
          { id: "dup", match: "a", decision: "allow" },
          { id: "dup", match: "b", decision: "deny" }
        ]
      })
    ).toThrow(/duplicate rule id/);
  });

  it("rejects an unparseable argument pattern instead of failing open at call time", () => {
    expect(() =>
      parsePolicy({
        version: 1,
        rules: [{ id: "r", match: "a", decision: "allow", args: { x: { pattern: "([" } } }]
      })
    ).toThrow(/invalid regular expression/);
  });

  it("rejects unknown keys so a typo cannot silently disable a control", () => {
    expect(() => parsePolicy({ version: 1, egress: { allow: ["a.com"], blok_private_ips: true } })).toThrow();
  });

  it("requires a header name when tenant injection targets a header", () => {
    expect(() =>
      parsePolicy({
        version: 1,
        tenant: { field: "org", source: { kind: "static", value: "x" }, inject: ["header"] }
      })
    ).toThrow(/header_name is required/);
  });

  it("defaults to read-only with private IPs blocked and no egress allowed", () => {
    const p = parsePolicy({ version: 1 });
    expect(p.defaults.mode).toBe("read-only");
    expect(p.egress.block_private_ips).toBe(true);
    expect(p.egress.allow).toEqual([]);
    expect(p.egress.allow_http).toBe(false);
    expect(p.audit.hash_chain).toBe(true);
  });
});

describe("exposure overrides", () => {
  it("refuses a switched-off tool that every rule and the posture would allow", () => {
    const p = policy({ rules: [{ id: "reads", match: "get_*", effect: "read", decision: "allow" }] });
    expect(decide({ tool: "get_pet", effect: "read", policy: p }).kind).toBe("allow");

    const off = decide({ tool: "get_pet", effect: "read", policy: p, disabled: true });
    expect(off.kind).toBe("deny");
    expect(off.ruleId).toBe("exposure.disabled");
  });

  it("carries the supplied reason, so a refusal names the switch rather than a rule", () => {
    const off = decide({
      tool: "get_pet",
      effect: "read",
      policy: policy(),
      disabled: true,
      disabledReason: "switched off by alice while we investigate"
    });
    expect(off.reason).toBe("switched off by alice while we investigate");
  });

  it("is decided before tenant integrity, so one refusal is not reported as the other", () => {
    const p = policy({
      tenant: { field: "org_id", source: { kind: "static", value: "acme" } }
    });
    const crossTenant = {
      tool: "get_pet",
      effect: "read" as const,
      args: { org_id: "other" },
      policy: p,
      tenant: { expected: "acme" }
    };
    expect(decide(crossTenant).ruleId).toBe("tenant.on_mismatch");
    expect(decide({ ...crossTenant, disabled: true }).ruleId).toBe("exposure.disabled");
  });

  it("can only ever subtract: there is no value of `disabled` that permits a denied call", () => {
    // The whole safety argument for letting a console own this switch. A tool
    // policy refuses stays refused whether it is switched off or not, so
    // clearing an override can never widen what decide() permits.
    const p = policy({ rules: [{ id: "no-deletes", match: "delete_*", decision: "deny" }] });
    for (const disabled of [true, false, undefined]) {
      expect(decide({ tool: "delete_pet", effect: "destructive", policy: p, disabled }).kind).toBe("deny");
    }
  });
});

/**
 * The refusal that is nobody's decision — it is the absence of one — and so
 * the one that should say how to make one.
 */
describe("what an unclassified tool's caller is told", () => {
  const policy = parsePolicy({ version: 1, defaults: { mode: "read-only" }, rules: [] });

  it("keeps the record's wording and gives the caller the fix", () => {
    const d = decide({ tool: "notes__frobnicate", policy, argsUnknown: true });
    expect(d.kind).toBe("deny");
    expect(d.reason).toContain("has no effect classification");
    expect(d.reason).toContain("policy says deny");
    expect(d.agentReason).toBeDefined();
    expect(d.agentReason).not.toBe(d.reason);
    expect(d.agentReason).toContain("hmcp-gateway rule notes__frobnicate");
    expect(d.agentReason).toContain("Tools page");
  });

  it("names the tool it was actually asked about", () => {
    const d = decide({ tool: "other__thing", policy, argsUnknown: true });
    expect(d.agentReason).toContain("hmcp-gateway rule other__thing");
  });
});

/**
 * The fact the per-tool rule writer is built on.
 *
 * `decide()` selects ONE rule — the first whose glob matches — and takes the
 * effect, the decision and the bounds from it. So a per-tool rule placed above
 * a bounding rule is the only rule consulted, and the bounding rule's `args`
 * do not apply at all. Everything about carrying bounds forward exists because
 * of this. If a future change to `firstMatch` or `boundsVerdict` breaks the
 * assumption, it should break here rather than silently unbound a tool in
 * production.
 */
describe("one rule decides, bounds included", () => {
  const bounded = () =>
    parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      rules: [
        { id: "small-notes", match: "create_note", effect: "write", decision: "allow", args: { body: { maxLength: 10 } } }
      ]
    });

  it("applies the bound when that rule is the one consulted", () => {
    expect(decide({ tool: "create_note", policy: bounded(), args: { body: "x".repeat(50) } }).kind).toBe("deny");
  });

  it("drops it entirely when an earlier rule matches first", () => {
    const shadowed = parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      rules: [
        { id: "console-create_note", match: "create_note", effect: "write", decision: "allow" },
        { id: "small-notes", match: "create_note", effect: "write", decision: "allow", args: { body: { maxLength: 10 } } }
      ]
    });
    const d = decide({ tool: "create_note", policy: shadowed, args: { body: "x".repeat(50) } });
    expect(d.kind).toBe("allow");
    expect(d.ruleId).toBe("console-create_note");
  });

  it("keeps the bound when the rule above carries it too", () => {
    const carried = parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      rules: [
        {
          id: "console-create_note",
          match: "create_note",
          effect: "write",
          decision: "allow",
          args: { body: { maxLength: 10 } }
        },
        { id: "small-notes", match: "create_note", effect: "write", decision: "allow", args: { body: { maxLength: 10 } } }
      ]
    });
    expect(decide({ tool: "create_note", policy: carried, args: { body: "x".repeat(50) } }).kind).toBe("deny");
  });

  /** The posture is only the fallback; a matching rule's decision is final. */
  it("is not overridden by the posture", () => {
    const locked = parsePolicy({
      version: 1,
      defaults: { mode: "locked" },
      rules: [{ id: "console-get_note", match: "get_note", effect: "read", decision: "allow" }]
    });
    expect(decide({ tool: "get_note", policy: locked, argsUnknown: true }).kind).toBe("allow");
  });
});
