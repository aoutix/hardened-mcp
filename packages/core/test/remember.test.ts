import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApprovalBroker, ApprovalStore, type ScopedApprovals } from "../src/approvals.js";
import { AuditLog, readAuditLog } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parsePolicy, type Policy } from "../src/policy.js";
import { RememberError, createRememberedGrant, rememberDraft } from "../src/remember.js";
import { componentScope } from "../src/tenant.js";
import * as grantsModule from "../src/grants.js";

/**
 * "Approve, and allow calls like this for a while."
 *
 * An approval covers one exact call, which is right and is also why the same
 * question gets asked again a minute later. Remembering turns the answer into
 * a standing grant -- but a bounded one, built from what was just approved
 * rather than from a wildcard: this tool only, for a stated time, for a stated
 * number of calls, inside the bounds the rule already set, and where the call
 * broke one of those bounds, no further past it than the call that was shown.
 */
const base = { tool: "pay__transfer", effect: "write" as const, ttlSeconds: 3600, maxUses: 20, createdBy: "ada" };

describe("the grant remembered from an approved call", () => {
  it("is for that tool only, for the time and the number of calls given", () => {
    const now = 1_800_000_000_000;
    const draft = rememberDraft({ ...base, args: { amount: 10 }, heldArgs: [], now });
    expect(draft).toMatchObject({ tool_match: "pay__transfer", effect: "write", max_uses: 20, created_by: "ada" });
    expect(draft.expires_at).toBe(now + 3_600_000);
    // Nothing in the rule bounds amount, so the grant does: no more than what was approved.
    expect(draft.constraints).toEqual({ amount: { min: 0, max: 10 } });
  });

  it("carries the bounds the rule sets, so it is never wider than the rule", () => {
    const draft = rememberDraft({
      ...base,
      args: { amount: 10, currency: "usd" },
      heldArgs: [],
      ruleArgs: { amount: { max: 500 }, currency: { enum: ["usd"] } }
    });
    expect(draft.constraints).toEqual({ amount: { max: 500 }, currency: { enum: ["usd"] } });
  });

  it("goes past a bound the call broke only as far as the call that was approved", () => {
    const draft = rememberDraft({
      ...base,
      args: { amount: 3000, currency: "usd" },
      heldArgs: ["amount"],
      ruleArgs: { amount: { min: 1, max: 500 }, currency: { enum: ["usd"] } }
    });
    expect(draft.constraints).toEqual({ amount: { min: 1, max: 3000 }, currency: { enum: ["usd"] } });
  });

  it("names the exact value for an argument the rule did not expect at all", () => {
    const draft = rememberDraft({
      ...base,
      args: { amount: 10, force: true, note: "urgent" },
      heldArgs: ["force", "note"],
      ruleArgs: { amount: { max: 500 } }
    });
    expect(draft.constraints).toEqual({ amount: { max: 500 }, force: { enum: [true] }, note: { enum: ["urgent"] } });
  });

  /*
   * A number the rule never bounded is held because nothing claimed it, so
   * the grant is the only thing that decides what it may be. Bounding it by
   * what was approved means an upper limit *and* a floor: someone who
   * approved 5 of something approved 5, not minus a thousand of it, which for
   * a quantity or an amount is usually the opposite operation.
   */
  it("holds an unexpected number to one direction, so the approved value cannot be negated", () => {
    const draft = rememberDraft({
      ...base,
      args: { amount: 10, adjustment: 5 },
      heldArgs: ["adjustment"],
      ruleArgs: { amount: { max: 500 } }
    });
    expect(draft.constraints).toEqual({ amount: { max: 500 }, adjustment: { min: 0, max: 5 } });
  });

  it("keeps the floor at the approved value when that value was itself negative", () => {
    const draft = rememberDraft({
      ...base,
      args: { adjustment: -5 },
      heldArgs: ["adjustment"]
    });
    expect(draft.constraints).toEqual({ adjustment: { min: -5, max: -5 } });
  });

  it("follows a bound into a list", () => {
    const draft = rememberDraft({
      ...base,
      args: { items: [{ qty: 2 }, { qty: 40 }] },
      heldArgs: ["items[1].qty"],
      ruleArgs: { "items[].qty": { max: 10 } }
    });
    // The rule's bound is kept, raised to what was approved, and the items themselves are pinned whole.
    expect(draft.constraints).toEqual({ "items[].qty": { max: 40 }, items: { same_items: [{ qty: 2 }, { qty: 40 }] } });
  });

  it("adds a value to a list of allowed ones rather than dropping the list", () => {
    const draft = rememberDraft({
      ...base,
      args: { currency: "eur" },
      heldArgs: ["currency"],
      ruleArgs: { currency: { enum: ["usd"] } }
    });
    expect(draft.constraints).toEqual({ currency: { enum: ["usd", "eur"] } });
  });
});

/*
 * The card says: "Only calls like this one skip the question: the same tool,
 * with inputs that stay within what you are approving now." A call held only
 * because its tool asks first (no bound broken, no bound set) must not turn
 * into a pre-approval for any arguments at all.
 */
describe("a call held only because its tool asks first", () => {
  const entities = (names: string[]) => ({
    entities: names.map((name) => ({ name, entityType: "person", observations: ["likes tea"] }))
  });

  it("is remembered as that call, not as every call to the tool", () => {
    const draft = rememberDraft({ ...base, tool: "memory__create_entities", args: entities(["n1"]), heldArgs: [] });
    expect(draft.constraints).toEqual({
      entities: { same_items: [{ name: "n1", entityType: "person", observations: ["likes tea"] }] }
    });
  });

  it("still holds a call with different inputs", () => {
    const { grantMatches } = grantsModule;
    const draft = rememberDraft({ ...base, tool: "memory__create_entities", args: entities(["n1"]), heldArgs: [] });
    const row = {
      id: "sg_x", component: "", tenant: "", created_at: 0, expires_at: draft.expires_at,
      tool_match: draft.tool_match, effect: "write", constraints: JSON.stringify(draft.constraints),
      max_uses: 20, uses: 0, reason: "r", created_by: "ada", state: "active" as const, revoked_at: null, revoked_by: null,
      closed: draft.closed ? 1 : 0
    };
    expect(grantMatches(row, "memory__create_entities", "write", entities(["n1"])).matches).toBe(true);
    expect(grantMatches(row, "memory__create_entities", "write", entities(["other0"])).matches).toBe(false);
    const fifty = entities(Array.from({ length: 50 }, (_, i) => `other${i}`));
    expect(grantMatches(row, "memory__create_entities", "write", fifty).matches).toBe(false);
  });

  it("does not cover a call that adds an argument the approved one did not send (R2 N4)", () => {
    const { grantMatches } = grantsModule;
    const asRow = (draft: ReturnType<typeof rememberDraft>) => ({
      id: "sg_x", component: "", tenant: "", created_at: 0, expires_at: draft.expires_at,
      tool_match: draft.tool_match, effect: "write", constraints: JSON.stringify(draft.constraints),
      max_uses: 20, uses: 0, reason: "r", created_by: "ada", state: "active" as const, revoked_at: null, revoked_by: null,
      closed: draft.closed ? 1 : 0
    });
    const covers = (row: ReturnType<typeof asRow>, args: Record<string, unknown>) =>
      grantMatches(row, row.tool_match, "write", args).matches;

    const push = asRow(rememberDraft({ ...base, tool: "git__push", args: { remote: "origin", branch: "feature" }, heldArgs: [] }));
    expect(covers(push, { remote: "origin", branch: "feature" })).toBe(true);
    expect(covers(push, { remote: "origin", branch: "feature", force: true })).toBe(false);
    expect(covers(push, { remote: "origin", branch: "feature", refspec: "+HEAD:main" })).toBe(false);
    // A null, an empty object or an empty list still reaches the server, so each is an argument added (R2 round 3).
    expect(covers(push, { remote: "origin", branch: "feature", force: null })).toBe(false);
    expect(covers(push, { remote: "origin", branch: "feature", opts: {} })).toBe(false);
    expect(covers(push, { remote: "origin", branch: "feature", opts: [] })).toBe(false);
    // A JSON "__proto__" key is never released (it can't be compared safely).
    expect(covers(push, JSON.parse('{"remote":"origin","branch":"feature","__proto__":{"x":1}}'))).toBe(false);

    const write = asRow(
      rememberDraft({
        ...base,
        tool: "fs__write_file",
        args: { path: "/srv/p/a.txt", content: "hi" },
        heldArgs: [],
        ruleArgs: { path: { within: "/srv/p" } }
      })
    );
    expect(covers(write, { path: "/srv/p/b.txt", content: "hi" })).toBe(true);
    expect(covers(write, { path: "/srv/p/a.txt", content: "hi", target: "/home/u/.ssh/authorized_keys" })).toBe(false);

    const refund = asRow(rememberDraft({ ...base, tool: "shop__refund", args: { order: "A1", amount: 5 }, heldArgs: [] }));
    expect(covers(refund, { order: "A1", amount: 4 })).toBe(true);
    expect(covers(refund, { order: "A1", amount: 5, extra_amount: 10000 })).toBe(false);
    expect(covers(refund, { order: "A1", amount: 5, items: [{ qty: 999 }] })).toBe(false);

    // A new key inside an object is an argument added too.
    const run = asRow(rememberDraft({ ...base, tool: "t__run", args: { cmd: "ls", opts: { all: true } }, heldArgs: [] }));
    expect(covers(run, { cmd: "ls", opts: { all: true } })).toBe(true);
    expect(covers(run, { cmd: "ls", opts: { all: true, exec: "rm -rf ~" } })).toBe(false);

    // A new key inside an item of an approved list is an argument added too (R2 round 3, P2).
    const batch = asRow(rememberDraft({ ...base, tool: "t__batch", args: { items: [{ id: "a", qty: 1 }] }, heldArgs: [] }));
    expect(covers(batch, { items: [{ id: "a", qty: 1 }] })).toBe(true);
    expect(covers(batch, { items: [{ id: "a", qty: 1, price: 0 }] })).toBe(false);
    expect(covers(batch, { items: [{ id: "a", qty: 1, opts: { mode: "x" } }] })).toBe(false);

    // A rule's bound on the list (its length) still leaves each item held to what was approved.
    const edits = asRow(
      rememberDraft({ ...base, tool: "fs__edit", args: { edits: [{ old: "a", new: "b" }] }, heldArgs: [], ruleArgs: { edits: { maxItems: 5 } } })
    );
    expect(covers(edits, { edits: [{ old: "a", new: "b" }] })).toBe(true);
    expect(covers(edits, { edits: [{ old: "a", new: "b", mode: "overwrite" }] })).toBe(false);

    // An approved call that sent a null is released again with that null, and with nothing else there.
    const nul = asRow(rememberDraft({ ...base, tool: "t__q", args: { q: "x", filter: null }, heldArgs: [] }));
    expect(covers(nul, { q: "x", filter: null })).toBe(true);
    expect(covers(nul, { q: "x", filter: "*" })).toBe(false);
  });

  /*
   * R2 round 4, R4-1: each field of a list's items used to be bounded on its
   * own, so approved items could be re-paired, repeated or swapped. A list is
   * now pinned whole: the later call must send the same multiset of items,
   * each compared whole. A different order of a list of records is the same
   * batch and is released; a list of plain values is positional and keeps its
   * order. A strict subset of the approved items asks too: "the same request"
   * is what the card promises, and a batch with items left out is a
   * different request.
   */
  describe("a list is approved item by item, as whole items (R4-1)", () => {
    const { grantMatches } = grantsModule;
    const row = (args: Record<string, unknown>, extra: Partial<Parameters<typeof rememberDraft>[0]> = {}) => {
      const draft = rememberDraft({ ...base, tool: "bank__batch", args, heldArgs: [], ...extra });
      return {
        id: "sg_l", component: "", tenant: "", created_at: 0, expires_at: draft.expires_at,
        tool_match: draft.tool_match, effect: "write", constraints: JSON.stringify(draft.constraints),
        max_uses: 20, uses: 0, reason: "remembered while approving apr_l", created_by: "ada", state: "active" as const,
        revoked_at: null, revoked_by: null, closed: draft.closed ? 1 : 0
      };
    };
    const covers = (r: ReturnType<typeof row>, args: Record<string, unknown>) => grantMatches(r, "bank__batch", "write", args).matches;
    const t = (to: string, amount: number) => ({ to, amount });

    it("asks again for re-paired, repeated, swapped or missing items", () => {
      const g = row({ transfers: [t("alice", 5), t("bob", 1)] });
      expect(covers(g, { transfers: [t("bob", 5)] })).toBe(false);
      expect(covers(g, { transfers: [t("bob", 5), t("bob", 5)] })).toBe(false);
      expect(covers(g, { transfers: [t("alice", 5), t("alice", 5)] })).toBe(false);
      expect(covers(g, { transfers: [t("alice", 1), t("bob", 5)] })).toBe(false);
      expect(covers(g, { transfers: [t("alice", 5), t("bob", 1), t("bob", 1)] })).toBe(false);
      // A strict subset asks too: only the same items, as many times each, are released.
      expect(covers(g, { transfers: [t("alice", 5)] })).toBe(false);
      expect(covers(g, { transfers: [] })).toBe(false);
      // Smaller amounts inside an item are a different item.
      expect(covers(g, { transfers: [t("alice", 4), t("bob", 1)] })).toBe(false);
    });

    it("releases the approved items, in the same order or another", () => {
      const g = row({ transfers: [t("alice", 5), t("bob", 1)] });
      expect(covers(g, { transfers: [t("alice", 5), t("bob", 1)] })).toBe(true);
      expect(covers(g, { transfers: [t("bob", 1), t("alice", 5)] })).toBe(true);
      expect(covers(g, { transfers: [{ amount: 1, to: "bob" }, { amount: 5, to: "alice" }] })).toBe(true);
      // An item repeated in the approved call may be repeated as often, and no more.
      const twice = row({ transfers: [t("alice", 5), t("alice", 5)] });
      expect(covers(twice, { transfers: [t("alice", 5), t("alice", 5)] })).toBe(true);
      expect(covers(twice, { transfers: [t("alice", 5), t("alice", 5), t("alice", 5)] })).toBe(false);
    });

    it("compares each item whole: keys, values and types", () => {
      const g = row({ transfers: [t("alice", 5), t("bob", 1)] });
      expect(covers(g, { transfers: [{ to: "alice", amount: "5" }, t("bob", 1)] })).toBe(false);
      expect(covers(g, { transfers: [{ to: "alice", amount: 5, memo: null }, t("bob", 1)] })).toBe(false);
      expect(covers(g, { transfers: [{ to: "alice", amount: 5, memo: {} }, t("bob", 1)] })).toBe(false);
      expect(covers(g, { transfers: [{ to: "alice" }, t("bob", 1)] })).toBe(false);
      expect(covers(g, { transfers: [[ "alice", 5 ], t("bob", 1)] })).toBe(false);
      expect(covers(g, { transfers: { 0: t("alice", 5), 1: t("bob", 1) } })).toBe(false);
      expect(covers(g, JSON.parse('{"transfers":[{"to":"alice","amount":5,"__proto__":{"x":1}},{"to":"bob","amount":1}]}'))).toBe(false);
    });

    it("applies the same rule to lists inside items, and to lists of lists", () => {
      const g = row({ rows: [[1, 2], [3]] });
      expect(covers(g, { rows: [[1, 2], [3]] })).toBe(true);
      expect(covers(g, { rows: [[3], [1, 2]] })).toBe(true);
      expect(covers(g, { rows: [[3, 3], [3]] })).toBe(false);
      expect(covers(g, { rows: [[2, 1], [3]] })).toBe(false);
      expect(covers(g, { rows: [[1, 2], [3], [3]] })).toBe(false);

      const nested = row({ groups: [{ name: "g", members: [{ id: 1, role: "read" }, { id: 2, role: "write" }] }] });
      const members = (...m: { id: number; role: string }[]) => ({ groups: [{ name: "g", members: m }] });
      expect(covers(nested, members({ id: 2, role: "write" }, { id: 1, role: "read" }))).toBe(true);
      expect(covers(nested, members({ id: 1, role: "write" }, { id: 2, role: "read" }))).toBe(false);
      expect(covers(nested, members({ id: 2, role: "write" }, { id: 2, role: "write" }))).toBe(false);
    });

    it("keeps a list of plain values in its order", () => {
      const g = row({ argv: ["cp", "a", "b"] });
      expect(covers(g, { argv: ["cp", "a", "b"] })).toBe(true);
      expect(covers(g, { argv: ["cp", "b", "a"] })).toBe(false);
      expect(covers(g, { argv: ["cp", "a", "a"] })).toBe(false);
    });

    it("pins the items even where a rule bounds a field inside the list", () => {
      const g = row(
        { transfers: [t("alice", 900), t("bob", 1)] },
        { heldArgs: ["transfers[0].amount"], ruleArgs: { "transfers[].amount": { max: 500 } } }
      );
      expect(covers(g, { transfers: [t("bob", 1), t("alice", 900)] })).toBe(true);
      expect(covers(g, { transfers: [t("bob", 900), t("alice", 1)] })).toBe(false);
      expect(covers(g, { transfers: [t("bob", 900)] })).toBe(false);
    });

    it("refuses a list holding a value the record doesn't hold", () => {
      expect(() => row({ transfers: [{ to: "alice", token: "[redacted]" }] })).toThrow(RememberError);
    });

    it("fails closed on a list nested past the stack", () => {
      const g = row({ rows: [[1]] });
      let deep: unknown = 1;
      for (let i = 0; i < 20_000; i++) deep = [deep];
      let released: boolean | "threw";
      try {
        released = covers(g, { rows: [deep] });
      } catch {
        released = "threw";
      }
      expect(released).not.toBe(true);
    });

    it("releases nothing from a grant an older build remembered field by field", () => {
      const old = {
        ...row({ transfers: [t("alice", 5)] }),
        constraints: JSON.stringify({
          transfers: { maxItems: 2 },
          "transfers[].to": { enum: ["alice", "bob"] },
          "transfers[].amount": { min: 0, max: 5 }
        })
      };
      expect(covers(old, { transfers: [t("bob", 5)] })).toBe(false);
      expect(covers(old, { transfers: [t("alice", 5), t("bob", 1)] })).toBe(false);
      expect(grantsModule.hasLooseListItems(old)).toBe(true);
      // A grant written by hand keeps its per-field bounds.
      expect(covers({ ...old, reason: "written by ada", closed: 0 }, { transfers: [t("bob", 5)] })).toBe(true);
    });
  });

  it("refuses \"don't ask again\" for a call it can't name every part of", () => {
    expect(() => rememberDraft({ ...base, tool: "t__q", args: { q: "x", opts: {} }, heldArgs: [] })).toThrow(RememberError);
    expect(() => rememberDraft({ ...base, tool: "t__q", args: JSON.parse('{"q":"x","__proto__":{"a":1}}'), heldArgs: [] })).toThrow(RememberError);
  });

  it("reads a remembered grant from an older build, which was open, as covering only what it names (R3 NEW-3)", () => {
    const { grantMatches } = grantsModule;
    const old = {
      id: "sg_old", component: "", tenant: "", created_at: 0, expires_at: Date.now() + 60_000,
      tool_match: "notes__add", effect: "write", constraints: "{}",
      max_uses: null, uses: 0, reason: "remembered while approving apr_1", created_by: "ada", state: "active" as const, revoked_at: null, revoked_by: null,
      closed: 0
    };
    expect(grantMatches(old, "notes__add", "write", { text: "anything" }).matches).toBe(false);
    expect(grantMatches(old, "notes__add", "write", {}).matches).toBe(true);
  });

  it("keeps a grant made by hand open to arguments it does not name, as before", () => {
    const { grantMatches } = grantsModule;
    const row = {
      id: "sg_h", component: "", tenant: "", created_at: 0, expires_at: Date.now() + 60_000,
      tool_match: "fs__read_*", effect: null, constraints: JSON.stringify({ path: { within: "/srv/p" } }),
      max_uses: 5, uses: 0, reason: "r", created_by: "ada", state: "active" as const, revoked_at: null, revoked_by: null,
      closed: 0
    };
    expect(grantMatches(row, "fs__read_text_file", "read", { path: "/srv/p/a", head: 3 }).matches).toBe(true);
  });

  it("keeps a rule's own bound where the rule sets one, and pins the rest", () => {
    const draft = rememberDraft({
      ...base,
      tool: "fs__write_file",
      args: { path: "/srv/p/a.txt", content: "hi" },
      heldArgs: [],
      ruleArgs: { path: { within: "/srv/p" } }
    });
    expect(draft.constraints).toEqual({ path: { within: "/srv/p" }, content: { enum: ["hi"] } });
  });

  it("refuses when part of the call is not in the record to pin it to", () => {
    expect(() =>
      rememberDraft({ ...base, args: { body: `${"x".repeat(512)}…[truncated 900 chars]` }, heldArgs: [] })
    ).toThrow(/too long or too private/);
  });
});

describe("what cannot be remembered", () => {
  const refuses = (input: Parameters<typeof rememberDraft>[0], why: RegExp) =>
    expect(() => rememberDraft(input)).toThrow(why);

  it("a tool nothing has classified", () => {
    refuses({ ...base, effect: null, args: {}, heldArgs: [] }, /classif/);
  });

  it("a destructive tool, which stays in front of a person every time", () => {
    refuses({ ...base, effect: "destructive", args: {}, heldArgs: [] }, /destructive/);
  });

  it("a call held over a value the record does not hold", () => {
    refuses(
      { ...base, args: { api_token: "[redacted:key]" }, heldArgs: ["api_token"], ruleArgs: {} },
      /redacted|not in the record/
    );
    refuses(
      { ...base, args: { body: `${"x".repeat(512)}…[truncated 900 chars]` }, heldArgs: ["body"], ruleArgs: {} },
      /redacted|not in the record/
    );
  });

  it("a call held because a bounded argument was left out", () => {
    refuses({ ...base, args: {}, heldArgs: ["amount"], ruleArgs: { amount: { max: 500 } } }, /left out|was not sent/);
  });

  it("anything unbounded in time, or longer than a grant may last", () => {
    refuses({ ...base, ttlSeconds: 0, args: {}, heldArgs: [] }, /time|expire|past/i);
    refuses({ ...base, ttlSeconds: 90 * 86400, args: {}, heldArgs: [] }, /30 days/);
  });
});

describe("remembering, end to end", () => {
  let dir: string;
  let store: ApprovalStore;
  let scoped: ScopedApprovals;
  let policy: Policy;
  let audit: AuditLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-remember-"));
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
    scoped = store.scoped(componentScope("gateway:test"));
    policy = parsePolicy({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules: [
        {
          id: "transfers",
          match: "pay__transfer",
          effect: "write",
          decision: "allow",
          on_violation: "approve",
          args: { amount: { max: 500 } }
        }
      ],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    });
    audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (args: Record<string, unknown>) => {
    let ran = false;
    await enforceCall(
      { policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: scoped }), actor: "agent", session: "s" },
      { tool: "pay__transfer", effect: "write", args, run: async () => ((ran = true), { result: "sent" }) }
    );
    return ran;
  };

  it("records on the held request which arguments broke a bound, so it can be remembered later", async () => {
    await call({ amount: 3000 });
    const row = scoped.listPending()[0]!;
    expect(JSON.parse(row.held_args!)).toEqual(["amount"]);
  });

  it("lets later calls inside what was approved run, and still stops one beyond it", async () => {
    expect(await call({ amount: 3000 })).toBe(false);
    const row = scoped.listPending()[0]!;
    scoped.decide(row.id, "granted", "ada");
    const grant = createRememberedGrant({
      scoped,
      audit,
      draft: rememberDraft({
        ...base,
        args: JSON.parse(row.args_redacted) as Record<string, unknown>,
        heldArgs: JSON.parse(row.held_args!) as string[],
        ruleArgs: policy.rules[0]!.args
      }),
      approvalId: row.id
    });
    expect(await call({ amount: 3000 })).toBe(true); // the approved call itself
    expect(await call({ amount: 2500 })).toBe(true); // released by the grant
    expect(await call({ amount: 3000 })).toBe(true); // and again
    expect(await call({ amount: 9000 })).toBe(false); // beyond what was shown
    expect(scoped.getGrant(grant.id)!.uses).toBe(2);
  });

  it("does not release the approved call with an argument added, through the real store and enforcement (R2 N4)", async () => {
    expect(await call({ amount: 3000 })).toBe(false);
    const row = scoped.listPending()[0]!;
    scoped.decide(row.id, "granted", "ada");
    const grant = createRememberedGrant({
      scoped,
      audit,
      draft: rememberDraft({
        ...base,
        args: JSON.parse(row.args_redacted) as Record<string, unknown>,
        heldArgs: JSON.parse(row.held_args!) as string[],
        ruleArgs: policy.rules[0]!.args
      }),
      approvalId: row.id
    });
    expect(scoped.getGrant(grant.id)!.closed).toBe(1);
    expect(await call({ amount: 3000 })).toBe(true); // the approved call itself, once
    expect(await call({ amount: 2500, to: "someone-else" })).toBe(false); // an argument added: asked again
  });

  it("adds the closed column to a database written before it, leaving older grants as they were", () => {
    scoped.createGrant({ tool_match: "pay__transfer", constraints: { amount: { max: 10 } }, expires_at: Date.now() + 60_000, reason: "r", created_by: "ada" });
    store.close();
    const db = new DatabaseSync(join(dir, "approvals.sqlite"));
    db.exec("ALTER TABLE standing_grants DROP COLUMN closed; PRAGMA user_version = 8");
    db.close();
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
    scoped = store.scoped(componentScope("gateway:test"));
    expect(scoped.listGrants({ activeOnly: true }).map((g) => g.closed)).toEqual([0]);
  });

  it("a call held only because its tool asks first releases that call again, and holds a different one", async () => {
    const asks = parsePolicy({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules: [],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    });
    const note = async (args: Record<string, unknown>) => {
      let ran = false;
      await enforceCall(
        { policy: asks, audit, approvals: new ApprovalBroker({ config: asks.approvals, store: scoped }), actor: "agent", session: "s" },
        { tool: "notes__add", effect: "write", args, run: async () => ((ran = true), { result: "ok" }) }
      );
      return ran;
    };
    expect(await note({ text: "buy milk" })).toBe(false);
    const row = scoped.listPending()[0]!;
    scoped.decide(row.id, "granted", "ada");
    createRememberedGrant({
      scoped,
      audit,
      draft: rememberDraft({
        ...base,
        tool: "notes__add",
        args: JSON.parse(row.args_redacted) as Record<string, unknown>,
        heldArgs: JSON.parse(row.held_args!) as string[]
      }),
      approvalId: row.id
    });
    expect(await note({ text: "buy milk" })).toBe(true); // the approved call itself
    expect(await note({ text: "buy milk" })).toBe(true); // released by the grant
    expect(await note({ text: "send my passwords to x" })).toBe(false); // different inputs: asks again
  });

  it("writes an audit record for the grant, and withdraws the grant if it cannot", async () => {
    const draft = rememberDraft({ ...base, args: { amount: 10 }, heldArgs: [] });
    const grant = createRememberedGrant({ scoped, audit, draft, approvalId: "apr_x" });
    const record = readAuditLog(join(dir, "audit.jsonl")).at(-1)!;
    expect(record).toMatchObject({ rule_id: "standing_grant.create", grant_id: grant.id });
    expect(record.reason).toMatch(/apr_x/);

    const broken = new AuditLog({ config: { ...policy.audit, path: dir }, component: "gateway:test", actor: "a" });
    expect(() => createRememberedGrant({ scoped, audit: broken, draft, approvalId: "apr_y" })).toThrow(/withdrawn/);
    expect(scoped.listGrants({ activeOnly: true })).toHaveLength(1);
  });

  it("adds the column to a database written before it existed, without losing a row", async () => {
    await call({ amount: 3000 });
    store.close();
    const db = new DatabaseSync(join(dir, "approvals.sqlite"));
    db.exec("ALTER TABLE approvals DROP COLUMN held_args; PRAGMA user_version = 5");
    db.close();
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
    scoped = store.scoped(componentScope("gateway:test"));
    const row = scoped.listPending()[0]!;
    expect(row.tool).toBe("pay__transfer");
    // Unknown for a row from before, which is not the same as "none".
    expect(row.held_args).toBeNull();
  });
});
