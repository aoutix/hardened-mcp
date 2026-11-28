#!/usr/bin/env node
/*
 * Holds a lock on a SQLite file from a separate process, so a test can observe
 * what another process opening the same file does about it.
 *
 * Deliberately uses nothing but `node:sqlite`: the point is to contend with
 * `ApprovalStore` from outside, the way a second gateway or the console does,
 * rather than to reuse its code.
 *
 *   argv[2]  database path
 *   argv[3]  sentinel file, written once the lock is genuinely held
 *   argv[4]  how long to hold it, in ms
 *   argv[5]  "read" for a shared lock, "write" for an exclusive one
 */
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";

const [, , dbPath, sentinel, holdMsRaw, mode] = process.argv;

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 5000");
if (mode === "read") {
  // A SHARED lock: enough to block a conversion to WAL, which needs the
  // database exclusively.
  db.exec("BEGIN");
  db.prepare("SELECT COUNT(*) FROM seed").get();
} else {
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT INTO seed (n) VALUES (1)");
}

// Only now is the lock actually held, so a test waits for this rather than
// guessing at a delay.
writeFileSync(sentinel, "held");

/*
 * Sleep without spinning. `DatabaseSync` is synchronous, so a timer would not
 * keep the transaction open across the gap and the thread has to block --
 * but it must block *idle*. A busy wait pegs a core, and since the process
 * waiting on this lock is the test itself, that starves the very thing the
 * fixture exists to observe: the test gets scheduled only after the hold has
 * already elapsed, and sees no contention at all.
 */
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMsRaw));

db.exec("COMMIT");
db.close();
