import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalBroker, ApprovalStore, DENY_REMEMBER_MS, type ScopedApprovals } from "../src/approvals.js";
import { parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

let dir: string;
let store: ApprovalStore;
let scoped: ScopedApprovals;
let broker: ApprovalBroker;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-pending-"));
  store = new ApprovalStore(join(dir, "state", "approvals.sqlite"));
  scoped = store.scoped(componentScope("gateway:test"));
  broker = new ApprovalBroker({
    config: parsePolicy({ version: 1, approvals: { mode: "cli" } }).approvals,
    store: scoped
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (args: Record<string, unknown>) =>
  broker.request({ tool: "create_note", effect: "write", args, reason: "r", actor: "agent", session: "s" });

/**
 * An agent told "approval required" retries. Every retry used to park another
 * row, so one question became a queue of identical ones for the reviewer to
 * clear, and an agent in a loop could grow the database without limit.
 */
describe("retrying a call that is already waiting for approval", () => {
  it("is answered with the request that is already open", async () => {
    const first = await ask({ body: "hello" });
    const second = await ask({ body: "hello" });
    const third = await ask({ body: "hello" });

    expect(second.approvalId).toBe(first.approvalId);
    expect(third.approvalId).toBe(first.approvalId);
    expect(scoped.listPending()).toHaveLength(1);
    expect(second.granted).toBe(false);
    expect(!second.granted && second.instructions).toContain(first.approvalId!);
  });

  it("still opens a separate request for different arguments", async () => {
    const a = await ask({ body: "hello" });
    const b = await ask({ body: "goodbye" });
    expect(b.approvalId).not.toBe(a.approvalId);
    expect(scoped.listPending()).toHaveLength(2);
  });

  it("opens a new request once the first has been approved and used", async () => {
    const first = await ask({ body: "hello" });
    scoped.decide(first.approvalId!, "granted", "reviewer");
    expect((await ask({ body: "hello" })).granted).toBe(true);
    const again = await ask({ body: "hello" });
    expect(again.approvalId).not.toBe(first.approvalId);
    expect(again.granted).toBe(false);
  });

  it("is released by approving the one open request", async () => {
    const first = await ask({ body: "hello" });
    await ask({ body: "hello" });
    scoped.decide(first.approvalId!, "granted", "reviewer");
    expect((await ask({ body: "hello" })).granted).toBe(true);
  });
});

/**
 * The approvals database holds the redacted arguments of every held call and
 * the reason a reviewer typed. The audit log beside it was already private to
 * its owner; this was created with the default mode, readable by every user
 * on the machine.
 */
describe.skipIf(process.platform === "win32")("a newly created approvals database", () => {
  it("is readable only by its owner, and so is the directory made for it", () => {
    expect(statSync(join(dir, "state", "approvals.sqlite")).mode & 0o077).toBe(0);
    expect(statSync(join(dir, "state")).mode & 0o077).toBe(0);
  });
});

/*
 * After "Say no", the AI's retry used to open a new, identical request: the
 * AI was never told it was refused, and the person had to say no again for
 * every retry.
 */
describe("retrying a call the person said no to", () => {
  it("is refused, and the AI is told the person said no, without asking again", async () => {
    const first = await ask({ body: "hello" });
    scoped.decide(first.approvalId!, "denied", "reviewer");
    const again = await ask({ body: "hello" });
    expect(again.granted).toBe(false);
    if (again.granted) return;
    expect(again.refusedByPerson).toBe(true);
    expect(again.reason).toBe("the person said no to this exact request");
    expect(again.instructions).toMatch(/said no/);
    expect(scoped.listPending()).toHaveLength(0);
  });

  it("still asks about a different call", async () => {
    const first = await ask({ body: "hello" });
    scoped.decide(first.approvalId!, "denied", "reviewer");
    const other = await ask({ body: "goodbye" });
    expect(!other.granted && other.parked).toBe("new");
  });

  it("asks again once a few minutes have passed", async () => {
    let now = Date.now();
    const timed = new ApprovalBroker({
      config: parsePolicy({ version: 1, approvals: { mode: "cli", ttl_seconds: 3600 } }).approvals,
      store: scoped,
      now: () => now
    });
    const ask2 = () => timed.request({ tool: "create_note", effect: "write", args: { b: 1 }, reason: "r", actor: "agent", session: "s" });
    const first = await ask2();
    scoped.decide(first.approvalId!, "denied", "reviewer");
    now += DENY_REMEMBER_MS + 1000;
    const later = await ask2();
    expect(!later.granted && later.parked).toBe("new");
  });
});

describe("holding a call open while the person decides", () => {
  const waiting = () =>
    new ApprovalBroker({
      config: parsePolicy({ version: 1, approvals: { mode: "cli", wait_seconds: 2 } }).approvals,
      store: scoped
    });
  const req = { tool: "create_note", effect: "write" as const, args: { body: "x" }, reason: "r", actor: "agent", session: "s" };

  it("runs the call when it is approved in time, with no retry", async () => {
    const pending = waiting().request(req);
    await new Promise((r) => setTimeout(r, 300));
    scoped.decide(scoped.listPending()[0]!.id, "granted", "reviewer");
    expect((await pending).granted).toBe(true);
  });

  it("says the person said no when it is refused in time", async () => {
    const pending = waiting().request(req);
    await new Promise((r) => setTimeout(r, 300));
    scoped.decide(scoped.listPending()[0]!.id, "denied", "reviewer");
    const outcome = await pending;
    expect(!outcome.granted && outcome.refusedByPerson).toBe(true);
  });

  it("hands it back as waiting when nobody answers in time", async () => {
    const outcome = await waiting().request(req);
    expect(!outcome.granted && outcome.parked).toBe("new");
  });
});
