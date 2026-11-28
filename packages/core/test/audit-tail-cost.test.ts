import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, readAuditLog, readLastRecord, verifyAuditLog } from "../src/audit.js";
import { parsePolicy } from "../src/policy.js";

/**
 * What one append costs.
 *
 * The hash chain means every record carries the previous record's hash, so an
 * append has to know the last line. It found it by reading the entire file --
 * which is fine for a day and not for a year: on a 6 MB log every tool call
 * read 6 MB synchronously, on the event loop, inside a lock. The cost of
 * using the gateway grew with how long it had been used.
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
  dir = mkdtempSync(join(tmpdir(), "hmcp-tailcost-"));
  path = join(dir, "audit.jsonl");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("finding the last record", () => {
  it("looks at the end of the file, not the whole of it", () => {
    const first = log();
    first.append({ tool: "seed", decision: "allow", outcome: "completed", rule_id: "r" });
    // 8 MB of log, in records of a realistic size.
    while (statSync(path).size < 8 * 1024 * 1024) {
      appendFileSync(
        path,
        `${JSON.stringify({ seq: -1, tool: "filler", reason: "z".repeat(4000) })}\n`
      );
    }
    const last = log().append({ tool: "last", decision: "allow", outcome: "completed", rule_id: "r" });

    const found = readLastRecord(path);
    expect(found?.hash).toBe(last.hash);
    /*
     * The property, stated in bytes rather than in milliseconds so it does
     * not depend on the machine: finding the end of an 8 MB log reads a few
     * blocks of it. Reading the file read all 8 MB on every single append.
     */
    expect(found!.bytesRead).toBeLessThan(512 * 1024);
    expect(statSync(path).size).toBeGreaterThan(8 * 1024 * 1024);
  });

  it("gives up rather than scanning an unbounded tail of unusable lines", () => {
    // A log whose end has been corrupted must not turn every append into a
    // full scan of the file.
    writeFileSync(path, "x".repeat(6 * 1024 * 1024));
    expect(readLastRecord(path)).toBeNull();
  });
});

describe("appending to a log that has grown", () => {
  it("does not read the whole file to find the last line", () => {
    const first = log();
    first.append({ tool: "seed", decision: "allow", outcome: "completed", rule_id: "r" });

    /*
     * A megabyte of padding inside one record. Any reader that has to see the
     * start of the file to reach the end will touch all of it; one that seeks
     * backwards from the end will not.
     */
    const padded = JSON.parse(readFileSync(path, "utf8").trim()) as Record<string, unknown>;
    padded["reason"] = "x".repeat(1_000_000);
    writeFileSync(path, "");
    const fresh = log();
    const seeded = fresh.append({ tool: "big", decision: "allow", outcome: "completed", rule_id: "r", reason: padded["reason"] as string });
    expect(statSync(path).size).toBeGreaterThan(1_000_000);

    const next = fresh.append({ tool: "after", decision: "allow", outcome: "completed", rule_id: "r" });
    // Still a correct chain, which is the thing that must not be traded away.
    expect(next.prev_hash).toBe(seeded.hash);
    expect(next.seq).toBe(seeded.seq + 1);
    expect(verifyAuditLog(path).ok).toBe(true);
  });

  it("still finds the last record when the file ends mid-line", () => {
    // A process killed during an append leaves a torn line. The chain has to
    // continue from the last *complete* record, not refuse to continue.
    const first = log();
    const good = first.append({ tool: "a", decision: "allow", outcome: "completed", rule_id: "r" });
    appendFileSync(path, '{"seq":999,"tool":"torn"');

    const next = log().append({ tool: "b", decision: "allow", outcome: "completed", rule_id: "r" });
    expect(next.prev_hash).toBe(good.hash);
    expect(next.seq).toBe(good.seq + 1);
  });

  it("still finds it when the last line is longer than one read block", () => {
    // The seek reads backwards in chunks; a record bigger than a chunk must
    // not be missed, or the chain would silently restart.
    const first = log();
    const big = first.append({
      tool: "huge",
      decision: "allow",
      outcome: "completed",
      rule_id: "r",
      reason: "y".repeat(200_000)
    });
    const next = log().append({ tool: "after", decision: "allow", outcome: "completed", rule_id: "r" });
    expect(next.prev_hash).toBe(big.hash);
    expect(verifyAuditLog(path).ok).toBe(true);
  });

  it("reads a log written one record at a time by many short-lived processes", () => {
    // The ordinary case for a CLI: each command opens the log, appends, exits.
    let previous = "";
    for (let i = 0; i < 25; i++) {
      const record = log().append({ tool: `t${i}`, decision: "allow", outcome: "completed", rule_id: "r" });
      if (previous) expect(record.prev_hash).toBe(previous);
      previous = record.hash!;
    }
    expect(verifyAuditLog(path).ok).toBe(true);
    expect(readAuditLog(path)).toHaveLength(25);
  });
});
