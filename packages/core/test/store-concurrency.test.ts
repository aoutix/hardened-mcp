import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ApprovalStore, componentScope } from "../src/index.js";

/**
 * Opening the approvals database while something else holds it.
 *
 * One file is shared between every gateway and the console by default, so two
 * processes using it at once is the ordinary case rather than a rare one. The
 * bug these cover was in the constructor: putting a *new* database into WAL
 * mode takes an exclusive lock, and the two ways that can be contended fail
 * differently.
 *
 *   - Another connection *reading* blocks it, and a `busy_timeout` waits that
 *     out — but only if the timeout was set before the conversion was
 *     attempted. It was not, so the conversion got no timeout and failed at
 *     once.
 *   - Another connection *writing* blocks it too, and a `busy_timeout` does
 *     not cover that case at all: it is refused immediately whether or not a
 *     timeout is set, so waiting has to be done explicitly.
 *
 * Either way the symptom was `new ApprovalStore(...)` throwing "database is
 * locked" out of a constructor, and a gateway that sometimes would not start.
 *
 * The lock is staged in-process wherever the assertion is about *timing*.
 * Observing a lock held by a child process depends on being scheduled while it
 * still holds it, and a test that asserts it saw contention is really
 * asserting it lost a race — which is exactly the kind of test that passes on
 * a quiet machine and fails in CI.
 */

const HOLDER = resolve(import.meta.dirname, "./fixtures/hold-db-lock.mjs");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "hmcp-lock-"));
  dirs.push(dir);
  return dir;
}

/**
 * A database file that exists but is *not* yet in WAL mode.
 *
 * This is the state that makes the race reachable at all: against a file
 * already in WAL there is nothing to convert and no exclusive lock is ever
 * taken, which is why only the process that first creates the database can hit
 * it.
 */
function nonWalDatabase(dir: string): string {
  const path = join(dir, "approvals.sqlite");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = delete");
  db.exec("CREATE TABLE IF NOT EXISTS seed (n INTEGER)");
  db.exec("INSERT INTO seed (n) VALUES (1)");
  db.close();
  return path;
}

function walDatabase(dir: string): string {
  const path = nonWalDatabase(dir);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
  return path;
}

function journalMode(path: string): string {
  const db = new DatabaseSync(path);
  const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
  db.close();
  return row.journal_mode.toLowerCase();
}

/** Holds a lock on `path` from this process until the returned function is called. */
function blockWith(path: string, mode: "read" | "write"): () => void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  if (mode === "read") {
    db.exec("BEGIN");
    db.prepare("SELECT COUNT(*) FROM seed").get();
  } else {
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO seed (n) VALUES (99)");
  }
  return () => {
    db.exec("COMMIT");
    db.close();
  };
}

describe("the ordering inside the constructor", () => {
  it("is what lets a reader be waited out at all", () => {
    /*
     * `PRAGMA busy_timeout` applies only from the moment it is set, so the
     * conversion issued ahead of it got no timeout. Pinned directly, because
     * the difference is invisible in the statements themselves — two lines in
     * either order look equally correct.
     *
     * A short timeout rather than the store's own 5s, so "it waited" is
     * observable in a test that still runs in milliseconds.
     */
    const dir = workspace();
    const dbPath = nonWalDatabase(dir);
    const release = blockWith(dbPath, "read");
    try {
      const withoutTimeout = new DatabaseSync(dbPath);
      const fastStart = Date.now();
      expect(() => withoutTimeout.exec("PRAGMA journal_mode = WAL")).toThrow(/lock|busy/i);
      expect(Date.now() - fastStart).toBeLessThan(100);
      withoutTimeout.close();

      const withTimeout = new DatabaseSync(dbPath);
      withTimeout.exec("PRAGMA busy_timeout = 250");
      const waitedStart = Date.now();
      expect(() => withTimeout.exec("PRAGMA journal_mode = WAL")).toThrow(/lock|busy/i);
      // The reader never lets go, so it still fails — but it spent the whole
      // timeout trying, which is the behaviour the ordering buys.
      expect(Date.now() - waitedStart).toBeGreaterThanOrEqual(200);
      withTimeout.close();
    } finally {
      release();
    }
  });

  it("is not enough on its own, which is why the conversion retries", () => {
    /*
     * A timeout waits out a reader; a conversion blocked by another
     * connection's *write* lock is refused immediately, timeout or not. The
     * only way to survive that is to try again, which is what `enableWal`
     * does.
     */
    const dir = workspace();
    const dbPath = nonWalDatabase(dir);
    const release = blockWith(dbPath, "write");

    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    const started = Date.now();
    expect(() => db.exec("PRAGMA journal_mode = WAL")).toThrow(/lock|busy/i);
    expect(Date.now() - started).toBeLessThan(100);

    // And the moment the writer is gone the next attempt succeeds, which is
    // precisely what the retry loop is waiting for.
    release();
    db.exec("PRAGMA journal_mode = WAL");
    db.close();
    expect(journalMode(dbPath)).toBe("wal");
  });
});

describe("constructing the store while the database is held", () => {
  /*
   * The budget is cut down from the store's own five seconds so that "it
   * waited" is observable in a test that runs in milliseconds. The lock is
   * held from this process, so these are decided by SQLite's semantics rather
   * than by which process the scheduler favours.
   */
  const BUDGET = 250;

  for (const mode of ["read", "write"] as const) {
    it(`spends its whole budget waiting out a ${mode} lock before giving up`, () => {
      const dir = workspace();
      const dbPath = nonWalDatabase(dir);
      const release = blockWith(dbPath, mode);
      try {
        const started = Date.now();
        // Before the fix this threw a bare "database is locked" immediately —
        // for a read lock because the conversion was issued before the
        // timeout was set, and for a write lock because a timeout does not
        // cover that case at all.
        expect(() => new ApprovalStore(dbPath, process.cwd(), { busyTimeoutMs: BUDGET })).toThrow(
          /could not put the approvals database .* into WAL mode within \d+ms/
        );
        expect(Date.now() - started).toBeGreaterThanOrEqual(BUDGET - 25);
      } finally {
        release();
      }
    });
  }

  it("opens the moment the other holder lets go", () => {
    const dir = workspace();
    const dbPath = nonWalDatabase(dir);
    const release = blockWith(dbPath, "write");
    release();

    const store = new ApprovalStore(dbPath, process.cwd(), { busyTimeoutMs: BUDGET });
    expect(journalMode(dbPath)).toBe("wal");
    expect(store.scoped(componentScope("gateway:notes")).listPending()).toEqual([]);
    store.close();
  });

  it("explains itself rather than surfacing a bare sqlite error", () => {
    // "database is locked" out of a constructor says nothing about which file,
    // which process, or what to do about it.
    const dir = workspace();
    const dbPath = nonWalDatabase(dir);
    const release = blockWith(dbPath, "read");
    try {
      expect(() => new ApprovalStore(dbPath, process.cwd(), { busyTimeoutMs: 60 })).toThrow(
        new RegExp(`${dbPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
      );
      expect(() => new ApprovalStore(dbPath, process.cwd(), { busyTimeoutMs: 60 })).toThrow(
        /Another process is holding it/
      );
    } finally {
      release();
    }
  });
});

describe("opening a database that is already in WAL", () => {
  it("attempts no conversion, so a held lock cannot delay or break it", () => {
    /*
     * Why the race is only ever reachable on a cold start: the mode is
     * persistent, so every process after the first finds WAL already set and
     * takes no exclusive lock. A reader holding the file would have failed the
     * constructor outright before the fix.
     */
    const dir = workspace();
    const dbPath = walDatabase(dir);
    const release = blockWith(dbPath, "read");
    try {
      const started = Date.now();
      const store = new ApprovalStore(dbPath);
      expect(Date.now() - started).toBeLessThan(200);
      expect(store.scoped(componentScope("gateway:notes")).listPending()).toEqual([]);
      store.close();
    } finally {
      release();
    }
  });
});

/** Starts the holder and resolves once the lock is genuinely held. */
async function holdLock(
  dbPath: string,
  dir: string,
  mode: "read" | "write",
  holdMs: number
): Promise<Promise<void>> {
  const sentinel = join(dir, `held-${mode}`);
  const child = spawn(process.execPath, [HOLDER, dbPath, sentinel, String(holdMs), mode], {
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += String(d)));

  const exited = new Promise<void>((done, fail) => {
    child.on("exit", (code) => (code === 0 ? done() : fail(new Error(`holder exited ${code}: ${stderr}`))));
    child.on("error", fail);
  });

  const deadline = Date.now() + 5000;
  while (!existsSync(sentinel)) {
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`holder never took the ${mode} lock: ${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return exited;
}

describe("creating the database while a second process uses it", () => {
  for (const mode of ["read", "write"] as const) {
    it(`opens, with WAL on, against another process's ${mode} lock`, async () => {
      /*
       * The real shape of the failure: a separate process, which is how a
       * gateway and the console actually meet. Timing is deliberately not
       * asserted — whether this contends at all depends on scheduling, and the
       * property that matters holds either way: the constructor returns a
       * working store instead of throwing.
       */
      const dir = workspace();
      const dbPath = nonWalDatabase(dir);
      const exited = await holdLock(dbPath, dir, mode, 300);

      const store = new ApprovalStore(dbPath);

      // WAL really is on, rather than the store having opened by giving up on
      // it and quietly serializing the console against every running gateway.
      expect(journalMode(dbPath)).toBe("wal");
      const scoped = store.scoped(componentScope("gateway:notes"));
      scoped.disableTool("delete_note", "alice");
      expect(scoped.toolExposure("delete_note")?.set_by).toBe("alice");

      await exited;
      store.close();
    });
  }

  it("keeps what the other process wrote", async () => {
    const dir = workspace();
    const dbPath = nonWalDatabase(dir);
    const exited = await holdLock(dbPath, dir, "write", 200);

    const store = new ApprovalStore(dbPath);
    await exited;
    store.close();

    // The other process's row survived the migration this one ran.
    const raw = new DatabaseSync(dbPath);
    const row = raw.prepare("SELECT COUNT(*) AS n FROM seed").get() as { n: number };
    expect(row.n).toBe(2);
    raw.close();
  });
});
