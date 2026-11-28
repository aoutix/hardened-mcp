import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { ApprovalBroker, ApprovalStore, type ScopedApprovals } from "../src/approvals.js";
import { classifyHeldTool } from "../src/classify-held.js";
import { UNCLASSIFIED_RULE, decide } from "../src/decide.js";
import { loadPolicy, parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * A tool nothing classified is held for a person, every call, until someone
 * says what it does. The moment that question is in front of them is the
 * moment a call to the tool is waiting -- so answering it is part of
 * approving, rather than a second errand in a different command.
 */
let dir: string;
let policyPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-classify-"));
  policyPath = join(dir, "policy.yaml");
  writeFileSync(
    policyPath,
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes", on_unclassified: "approve" },
      rules: [],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    })
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const held = { tool: "notes__frobnicate", rule_id: UNCLASSIFIED_RULE };

describe("classifying a tool while approving a call to it", () => {
  it("writes a rule that gives the tool an effect", () => {
    const { ruleId } = classifyHeldTool({ policyPath, row: held, effect: "write", decision: "approve", actor: "ada" });
    const policy = loadPolicy(policyPath);
    const rule = policy.rules.find((r) => r.id === ruleId)!;
    expect(rule).toMatchObject({ match: "notes__frobnicate", effect: "write", decision: "approve" });
    // The next call is no longer "unclassified": it is a write, held as writes are.
    const next = decide({ tool: "notes__frobnicate", args: {}, policy });
    expect(next).toMatchObject({ kind: "approve", effect: "write", ruleId });
  });

  it("can let a read run from then on, when the caller says so", () => {
    classifyHeldTool({ policyPath, row: held, effect: "read", decision: "allow", actor: "ada" });
    expect(decide({ tool: "notes__frobnicate", args: {}, policy: loadPolicy(policyPath) }).kind).toBe("allow");
  });

  it("says how it was set in the file, but not the person's login name", () => {
    classifyHeldTool({ policyPath, row: held, effect: "write", decision: "approve", actor: "ada" });
    const text = readFileSync(policyPath, "utf8");
    expect(text).toMatch(/Set via an approval on/);
    expect(text).not.toMatch(/\bada\b/);
  });

  it("refuses when the call was held for some other reason", () => {
    expect(() =>
      classifyHeldTool({
        policyPath,
        row: { tool: "notes__create_note", rule_id: "defaults.mode" },
        effect: "read",
        decision: "allow",
        actor: "ada"
      })
    ).toThrow(/not for want of a classification/);
    expect(loadPolicy(policyPath).rules).toEqual([]);
  });

  it("refuses to write a refusal: approving a call must not be what blocks it", () => {
    expect(() =>
      classifyHeldTool({ policyPath, row: held, effect: "destructive", decision: "deny" as never, actor: "ada" })
    ).toThrow(/allow or approve/);
  });

  it("refuses where this gateway's policy may not be written", () => {
    expect(() =>
      classifyHeldTool({ policyPath, row: held, effect: "read", decision: "allow", actor: "ada", writesAllowed: false })
    ).toThrow(/policy_writes/);
  });
});

describe("the approval prompt for a tool nothing classified", () => {
  let store: ApprovalStore;
  let scoped: ScopedApprovals;
  beforeEach(() => {
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
    scoped = store.scoped(componentScope("gateway:test"));
  });
  afterEach(() => store.close());

  const config = parsePolicy({ version: 1, approvals: { mode: "elicit" } }).approvals;
  type Asked = Parameters<NonNullable<ConstructorParameters<typeof ApprovalBroker>[0]["elicit"]>>[0];

  function broker(answer: Record<string, unknown>, classify?: (tool: string, effect: string) => string) {
    const asked: Asked[] = [];
    const classified: [string, string][] = [];
    const b = new ApprovalBroker({
      config,
      store: scoped,
      elicit: async (request) => {
        asked.push(request);
        return { action: "accept", content: answer };
      },
      ...(classify
        ? {
            classify: (tool: string, effect: "read" | "write" | "destructive") => {
              classified.push([tool, effect]);
              return classify(tool, effect);
            }
          }
        : {})
    });
    return { b, asked, classified };
  }
  const request = (ruleId: string) => ({
    tool: "notes__frobnicate",
    effect: null,
    args: {},
    reason: "nothing classifies it",
    actor: "agent",
    session: "s",
    ruleId
  });

  it("offers to say what the tool does, and records the answer", async () => {
    const { b, asked, classified } = broker({ approve: true, classify: "write" }, () => "console-rule");
    const outcome = await b.request(request(UNCLASSIFIED_RULE));
    expect(outcome.granted).toBe(true);
    expect(Object.keys(asked[0]!.requestedSchema.properties)).toContain("classify");
    expect(asked[0]!.message).toMatch(/what it does/i);
    expect(classified).toEqual([["notes__frobnicate", "write"]]);
  });

  it("does not offer it for a call held for any other reason, or when nothing can record it", async () => {
    const withHook = broker({ approve: true }, () => "x");
    await withHook.b.request(request("defaults.mode"));
    expect(Object.keys(withHook.asked[0]!.requestedSchema.properties)).not.toContain("classify");

    const noHook = broker({ approve: true });
    await noHook.b.request(request(UNCLASSIFIED_RULE));
    expect(Object.keys(noHook.asked[0]!.requestedSchema.properties)).not.toContain("classify");
  });

  it("classifies nothing when the reviewer declines, or leaves the question unanswered", async () => {
    const declined = broker({ approve: false, classify: "read" }, () => "x");
    expect((await declined.b.request(request(UNCLASSIFIED_RULE))).granted).toBe(false);
    expect(declined.classified).toEqual([]);

    // A different call: the one just declined is now refused without asking.
    const unanswered = broker({ approve: true }, () => "x");
    expect((await unanswered.b.request({ ...request(UNCLASSIFIED_RULE), args: { other: 1 } })).granted).toBe(true);
    expect(unanswered.classified).toEqual([]);
  });

  it("still releases the call when recording the classification fails", async () => {
    const { b } = broker({ approve: true, classify: "read" }, () => {
      throw new Error("policy file is read-only");
    });
    // The human said yes to this call. A failure to write a rule is a
    // separate problem and must not turn their yes into a no.
    expect((await b.request(request(UNCLASSIFIED_RULE))).granted).toBe(true);
  });
});
