import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { AuditLog, decide, parsePolicy, redactArgs, type Rule } from "hmcp-core";
import { runSuggestCommand, type Suggestion } from "../src/suggest-cli.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * Observe mode is only half of an on-ramp. The other half is turning what was
 * observed into a policy somebody can adopt: which tools nothing classified,
 * which calls would have waited for a person, and -- for the ones that would
 * have waited often -- a rule bounded by what was actually seen, so the
 * ordinary case runs unasked and anything outside it still stops.
 */
let dir: string;

const basePolicy = {
  version: 1,
  enforcement: "observe",
  defaults: { mode: "approve-writes" },
  rules: [
    { id: "reads", match: "notes__get_*", effect: "read", decision: "allow" },
    { id: "no-deletes", match: "notes__delete_*", effect: "destructive", decision: "deny", reason: "no deletes" }
  ],
  approvals: { mode: "cli", store_path: "./approvals.sqlite" },
  audit: { path: "./audit.jsonl" }
};

interface Observed {
  tool: string;
  effect?: "read" | "write" | "destructive";
  args: Record<string, unknown>;
}

const observed: Observed[] = [
  ...Array.from({ length: 6 }, (_, i) => ({ tool: "notes__get_note", effect: "read" as const, args: { id: `n${i}` } })),
  { tool: "notes__create_note", effect: "write", args: { body: "short note", folder: "inbox" } },
  { tool: "notes__create_note", effect: "write", args: { body: "a somewhat longer note than that", folder: "inbox" } },
  { tool: "notes__create_note", effect: "write", args: { body: "third", folder: "work" } },
  { tool: "notes__create_note", effect: "write", args: { body: "fourth", folder: "work" } },
  { tool: "pay__transfer", effect: "write", args: { amount: 120, api_token: "sk_live_abcdefghijklmnop1234" } },
  { tool: "pay__transfer", effect: "write", args: { amount: 480, api_token: "sk_live_abcdefghijklmnop1234" } },
  { tool: "pay__transfer", effect: "write", args: { amount: 75, api_token: "sk_live_abcdefghijklmnop1234" } },
  { tool: "notes__frobnicate", args: {} },
  { tool: "notes__frobnicate", args: {} },
  { tool: "notes__delete_note", effect: "destructive", args: { id: "n1" } },
  { tool: "notes__update_note", effect: "write", args: { id: "n1", body: "once" } }
];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-suggest-"));
  writeFileSync(join(dir, "policy.yaml"), stringifyYaml(basePolicy));
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "demo",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes records exactly as an observing gateway does: the verdict it would have given, marked. */
function record(calls: Observed[], observe = true): void {
  const policy = parsePolicy({ ...basePolicy, approvals: { mode: "cli" }, audit: { path: join(dir, "audit.jsonl") } });
  const log = new AuditLog({ config: policy.audit, component: "gateway:demo", actor: "agent" });
  for (const call of calls) {
    const verdict = decide({ tool: call.tool, effect: call.effect, args: call.args, policy });
    log.append({
      tool: call.tool,
      effect: verdict.effect,
      decision: verdict.kind,
      rule_id: verdict.ruleId,
      reason: verdict.reason,
      outcome: "completed",
      args_redacted: redactArgs(call.args),
      observe
    });
  }
}

async function suggest(json = false): Promise<string> {
  const lines: string[] = [];
  await runSuggestCommand({ config: join(dir, "gateway.yaml"), json, write: (line) => lines.push(line) });
  return lines.join("\n");
}

describe("hmcp-gateway suggest", () => {
  it("says there is nothing to go on when nothing was observed", async () => {
    const text = await suggest();
    expect(text).toMatch(/no observed calls/i);
    expect(text).toMatch(/enforcement: observe/);
  });

  it("ignores calls that were made under enforcement", async () => {
    record(observed.slice(0, 3), false);
    expect(await suggest()).toMatch(/no observed calls/i);
  });

  it("totals what enforcement would have done", async () => {
    record(observed);
    const s = JSON.parse(await suggest(true)) as Suggestion;
    expect(s.calls).toBe(observed.length);
    expect(s.wouldRun).toBe(6);
    expect(s.wouldAsk).toBe(8);
    expect(s.wouldRefuse).toBe(3);
  });

  it("names the tools nothing classified and gives each a rule to fill in", async () => {
    record(observed);
    const text = await suggest();
    expect(text).toMatch(/notes__frobnicate/);
    expect(text).toMatch(/called 2 times/);
    expect(text).toMatch(/hmcp-gateway rule notes__frobnicate/);
  });

  it("proposes a bounded rule for a write that would have asked repeatedly", async () => {
    record(observed);
    const s = JSON.parse(await suggest(true)) as Suggestion;
    const rule = s.rules.find((r) => r.match === "notes__create_note")!;
    expect(rule).toMatchObject({ effect: "write", decision: "allow", on_violation: "approve", unknown_args: "deny" });
    // A handful of short values seen: those values. Free text: a length.
    expect(rule.args!["folder"]).toEqual({ enum: ["inbox", "work"] });
    expect(rule.args!["body"]!.maxLength).toBeGreaterThanOrEqual("a somewhat longer note than that".length);

    const pay = s.rules.find((r) => r.match === "pay__transfer")!;
    expect(pay.args!["amount"]).toEqual({ max: 480 });
    // The log never held the token, so nothing can be said about it except
    // that the argument exists. It is claimed, not bounded.
    expect(pay.args!["api_token"]).toEqual({});
    expect(JSON.stringify(s)).not.toContain("sk_live_");
  });

  it("does not propose anything for a call seen once, or for one a rule refuses", async () => {
    record(observed);
    const s = JSON.parse(await suggest(true)) as Suggestion;
    expect(s.rules.find((r) => r.match === "notes__update_note")).toBeUndefined();
    expect(s.rules.find((r) => r.match === "notes__delete_note")).toBeUndefined();
    const text = await suggest();
    expect(text).toMatch(/notes__delete_note[\s\S]*no-deletes/);
  });

  it("proposes rules under which every call it was built from would run", async () => {
    record(observed);
    const s = JSON.parse(await suggest(true)) as Suggestion;
    const policy = parsePolicy({ ...basePolicy, enforcement: "enforce", rules: [...s.rules, ...basePolicy.rules] });
    for (const call of observed.filter((c) => c.tool === "notes__create_note")) {
      expect(decide({ tool: call.tool, effect: call.effect, args: call.args, policy }).kind).toBe("allow");
    }
    // And one outside what was seen still stops for a person.
    const outside = decide({
      tool: "notes__create_note",
      effect: "write",
      args: { body: "x".repeat(5000), folder: "inbox" },
      policy
    });
    expect(outside.kind).toBe("approve");
    const elsewhere = decide({
      tool: "notes__create_note",
      effect: "write",
      args: { body: "ok", folder: "/etc" },
      policy
    });
    expect(elsewhere.kind).toBe("approve");
  });

  it("prints rules that are valid policy as written", async () => {
    record(observed);
    const text = await suggest();
    const yaml = text.slice(text.indexOf("rules:"), text.indexOf("# end of suggested rules"));
    const parsed = parseYaml(yaml) as { rules: Rule[] };
    expect(() => parsePolicy({ version: 1, rules: parsed.rules })).not.toThrow();
    expect(text).toMatch(/enforcement: enforce/);
  });
});
