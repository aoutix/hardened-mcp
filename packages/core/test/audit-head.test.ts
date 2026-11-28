import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, verifyAuditLog } from "../src/audit.js";
import { parsePolicy } from "../src/policy.js";

/**
 * The gap a hash chain leaves open.
 *
 * A chain detects an edited, removed or reordered record, because every
 * record commits to the one before it. It cannot detect the whole *end* of
 * the log being cut off: records 0..n verify perfectly as a chain whether or
 * not records n+1..m used to follow them. Someone who can write to the file
 * can delete the last hour and leave something internally consistent.
 *
 * Nothing in the file can close that, which is the point: the fix is a value
 * kept somewhere the file's owner does not control. `--expect-head` is how an
 * operator who wrote the head hash down somewhere else checks it.
 */
let dir: string;
let path: string;

function log(): AuditLog {
  const policy = parsePolicy({
    version: 1,
    defaults: { mode: "approve-writes" },
    approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
    audit: { path }
  });
  return new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-head-"));
  path = join(dir, "audit.jsonl");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("verifying against a head recorded elsewhere", () => {
  it("reports the head so it can be written down", () => {
    const first = log();
    first.append({ tool: "a", decision: "allow", outcome: "completed", rule_id: "r" });
    const second = first.append({ tool: "b", decision: "allow", outcome: "completed", rule_id: "r" });

    const result = verifyAuditLog(path);
    expect(result.ok).toBe(true);
    expect(result.head).toBe(second.hash);
    expect(result.count).toBe(2);
  });

  it("passes when the recorded head is still the head", () => {
    const l = log();
    l.append({ tool: "a", decision: "allow", outcome: "completed", rule_id: "r" });
    const head = verifyAuditLog(path).head!;
    expect(verifyAuditLog(path, { expectHead: head }).ok).toBe(true);
  });

  it("passes when the log has only grown since", () => {
    // The ordinary case: the head moves on, and the recorded one is still in
    // the chain behind it. That is growth, not tampering.
    const l = log();
    l.append({ tool: "a", decision: "allow", outcome: "completed", rule_id: "r" });
    const earlier = verifyAuditLog(path).head!;
    l.append({ tool: "b", decision: "allow", outcome: "completed", rule_id: "r" });

    const result = verifyAuditLog(path, { expectHead: earlier });
    expect(result.ok).toBe(true);
    // Found at the first record, with one record after it: the recorded head
    // is still in the chain, which is what growth looks like.
    expect(result.headPosition).toBe(0);
    expect(result.count).toBe(2);
  });

  it("fails when the records after the recorded head have been cut off", () => {
    // The attack a chain alone cannot see.
    const l = log();
    l.append({ tool: "a", decision: "allow", outcome: "completed", rule_id: "r" });
    l.append({ tool: "b", decision: "allow", outcome: "completed", rule_id: "r" });
    const head = verifyAuditLog(path).head!;

    const lines = readFileSync(path, "utf8").trim().split("\n");
    writeFileSync(path, `${lines.slice(0, 1).join("\n")}\n`);

    // The chain is still perfectly intact, which is exactly the problem.
    expect(verifyAuditLog(path).ok).toBe(true);
    const result = verifyAuditLog(path, { expectHead: head });
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.message).join(" ")).toMatch(/truncat|not in this log|removed/i);
  });

  it("fails when the recorded head is from another log entirely", () => {
    const l = log();
    l.append({ tool: "a", decision: "allow", outcome: "completed", rule_id: "r" });
    const result = verifyAuditLog(path, { expectHead: "0".repeat(64) });
    expect(result.ok).toBe(false);
  });

  it("says what is wrong when there is no log to check a head against", () => {
    const result = verifyAuditLog(join(dir, "missing.jsonl"), { expectHead: "0".repeat(64) });
    expect(result.ok).toBe(false);
  });
});
