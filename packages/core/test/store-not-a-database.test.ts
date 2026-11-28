import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalStore, NotADatabase } from "../src/approvals.js";

/**
 * Pointing the store at a file that is not a database.
 *
 * The honest mistake behind this is `--store ~/notes` or a path that once
 * held something else. SQLite answers `file is not a database` immediately
 * and permanently, but the WAL conversion treats every failure as contention:
 * it retried for five seconds and then reported the one thing that was
 * certainly not true, that another process was holding the file. The message
 * even carried both halves at once -- "file is not a database. Another
 * process is holding it" -- which sends the reader hunting for a process that
 * does not exist.
 *
 * Waiting cannot help a file whose first bytes are wrong, so this fails at
 * once and names the file.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-notadb-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a store path that is not a SQLite database", () => {
  it("says so, rather than blaming another process", () => {
    const path = join(dir, "notes.txt");
    writeFileSync(path, "this is not a database, it is a note I saved\n");

    let caught: unknown;
    try {
      new ApprovalStore(path);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(NotADatabase);
    const message = (caught as Error).message;
    expect(message).toContain(path);
    expect(message.toLowerCase()).toContain("not a");
    // The two claims that sent the reader after a process that was not there.
    expect(message).not.toMatch(/another process/i);
    expect(message).not.toMatch(/stale lock/i);
  });

  it("fails at once instead of waiting out a timeout", () => {
    const path = join(dir, "notes.txt");
    writeFileSync(path, "not a database\n");

    const started = Date.now();
    expect(() => new ApprovalStore(path)).toThrow(NotADatabase);
    // The old path spent its whole 5s budget. A generous ceiling: the point is
    // that nothing is being waited for, not the exact speed of this machine.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("still waits for a real database another process is converting", () => {
    // The retry exists for two processes creating the store at the same
    // moment, and must survive this fix: a database that opens is converted
    // and usable.
    const path = join(dir, "approvals.sqlite");
    const first = new ApprovalStore(path);
    const second = new ApprovalStore(path);
    expect(second.listPendingAll().length).toBe(0);
    first.close();
    second.close();
  });
});
