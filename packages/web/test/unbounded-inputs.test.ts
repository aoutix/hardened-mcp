import { describe, expect, it } from "vitest";
import { parsePolicy, type ToolSurfaceEntry } from "hmcp-core";
import { toolProtection } from "../src/model/protection.js";
import type { LoadedServer } from "../src/model/server.js";

/*
 * What a rule with limits leaves unlimited. A rule that bounds `to` while
 * letting every other input through (`unknown_args: allow`) reads as
 * protection over the whole tool, and an extra input like `force: true` is
 * not checked at all. The console names those inputs, by name only, so the
 * gap is visible. A bound on any path under an input (`meta.tag`,
 * `items[].qty`) covers that input; `unknown_args` set to block or ask covers
 * them all, so then there is nothing to name.
 */

const SCHEMA = {
  type: "object",
  properties: {
    to: { type: "string" },
    amount_cents: { type: "integer" },
    force: { type: "boolean" },
    items: { type: "array", items: { type: "object", properties: { qty: { type: "integer" }, sku: { type: "string" } }, additionalProperties: false } },
    meta: { type: "object", properties: { tag: { type: "string" }, other: { type: "string" } }, additionalProperties: false }
  },
  additionalProperties: false
};

const entryWith = (inputSchema: unknown): ToolSurfaceEntry => ({
  name: "pay",
  upstream: "bank",
  effect: "write",
  effectSource: "policy",
  description: "Pay someone.",
  rawDescription: "Pay someone.",
  inputSchema,
  hiddenByPolicy: false,
  injection: null,
  disabled: null
});

const ARGS = { to: { maxLength: 40 }, "items[].qty": { max: 5 }, "meta.tag": { maxLength: 8 } };

function protectionWith(rule: Record<string, unknown> | null, inputSchema: unknown = SCHEMA) {
  const policy = parsePolicy({
    version: 1,
    defaults: { mode: "approve-writes" },
    rules: rule ? [{ id: "pay-rule", match: "pay", effect: "write", decision: "allow", ...rule }] : []
  });
  const server = { policy, tenantValue: undefined } as unknown as LoadedServer;
  return toolProtection(server, entryWith(inputSchema), []);
}

describe("the inputs a rule's limits leave unlimited", () => {
  /*
   * The same walk the gateway does on a call: a bound on `meta.tag` claims
   * `meta.tag` and nothing else under `meta`, so `meta.other` is unlimited.
   */
  it("names every input no limit covers, nested ones by their path", () => {
    const p = protectionWith({ args: ARGS });
    expect(p.unboundedInputs).toEqual(["amount_cents", "force", "items[].sku", "meta.other"]);
    expect(p.unboundedOpen).toBe(false);
  });

  it("says when the list can't be complete, because the tool accepts inputs it doesn't name", () => {
    const open = { ...SCHEMA, additionalProperties: undefined };
    expect(protectionWith({ args: ARGS }, open).unboundedOpen).toBe(true);
    // A nested object with nothing declared under it: whatever it holds besides `tag` is unlimited.
    const vague = { ...SCHEMA, properties: { ...SCHEMA.properties, meta: { type: "object" } } };
    const p = protectionWith({ args: ARGS }, vague);
    expect(p.unboundedInputs).toEqual(["amount_cents", "force", "items[].sku"]);
    expect(p.unboundedOpen).toBe(true);
  });

  it("is empty when inputs the limits don't mention are blocked or asked about", () => {
    expect(protectionWith({ args: ARGS, unknown_args: "deny" }).unboundedInputs).toEqual([]);
    expect(protectionWith({ args: ARGS, unknown_args: "approve" }).unboundedInputs).toEqual([]);
  });

  it("is empty when the rule has no limits, no rule decides the tool, or the rule blocks it anyway", () => {
    expect(protectionWith({}).unboundedInputs).toEqual([]);
    expect(protectionWith(null).unboundedInputs).toEqual([]);
    const blocked = protectionWith({ args: ARGS, decision: "deny" });
    expect(blocked.unboundedInputs).toEqual([]);
    expect(blocked.unboundedOpen).toBe(false);
  });
});
