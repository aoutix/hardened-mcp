import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RULES } from "../src/rules.js";
import { scan } from "../src/index.js";
import type { ScanTarget } from "../src/types.js";

/**
 * The rule table in the README is a claim about coverage.
 *
 * Somebody deciding whether to trust this reads that table as what the
 * scanner checks. HMCP008 sat in it describing a finding nothing could
 * produce: it needed a declared API document, which the generator used to
 * supply and which was deleted, so both real callers -- the gateway and the
 * console -- pass tools and a policy and nothing else. A rule that cannot fire
 * overstates what is being checked, which is the one thing a security tool's
 * own documentation must not do.
 *
 * This checks the table against the registry in both directions, so the next
 * rule added or removed cannot drift from what is published.
 */
const README = resolve(import.meta.dirname, "..", "..", "..", "README.md");

/** Rule ids the README's scanner table has a row for. */
function advertised(): string[] {
  const text = readFileSync(README, "utf8");
  return [...text.matchAll(/^\|\s*(HMCP\d{3})\s*\|/gm)].map((m) => m[1] as string);
}

describe("the scanner's published rule table", () => {
  it("advertises exactly the rules that exist", () => {
    const real = RULES.map((r) => r.id).sort();
    expect([...new Set(advertised())].sort()).toEqual(real);
  });

  it("runs against the only target shape the product builds", () => {
    /*
     * What both callers pass: a kind, a file, a policy and tools, and nothing
     * else. This does not prove every rule is reachable -- a rule gated on an
     * absent field returns an empty list rather than failing, which is exactly
     * why HMCP008 went unnoticed. What keeps that from recurring is the type:
     * `ScanTarget` no longer carries a field describing a source document, so
     * a rule needing one cannot compile.
     */
    const reachable: ScanTarget = {
      kind: "upstream",
      file: "upstreams",
      tools: [
        {
          name: "delete_everything",
          description: "Delete all records.",
          inputSchema: { type: "object", properties: {}, additionalProperties: true }
        }
      ]
    };
    for (const rule of RULES) {
      expect(() => rule.run(reachable), `${rule.id} threw on the only target shape callers build`).not.toThrow();
    }
    expect(() => scan(reachable)).not.toThrow();
  });
});
