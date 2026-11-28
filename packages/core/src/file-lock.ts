import { closeSync, openSync, statSync, unlinkSync, utimesSync } from "node:fs";

/**
 * A lock file shared between processes, for the files several of them rewrite.
 *
 * The same shape as the audit log's lock (`audit.ts`, `withLock`): an
 * exclusive create (`wx`) of `<path>.lock`, which the filesystem guarantees
 * exactly one process wins, and a reclaim of a lock whose holder died without
 * removing it. Pulled out here because the locked-keys file needs it too --
 * every AI app starts its own gateway process, and a sign-in token that
 * rotates on refresh is rewritten by whichever of them refreshes first.
 *
 * Not reentrant. Taking a lock this process already holds waits for itself and
 * times out, so a caller that needs two levels uses two lock paths.
 */

export interface FileLockOptions {
  /** How long to wait for another holder before giving up. */
  readonly timeoutMs?: number;
  /**
   * A lock file older than this is a holder that died, and is removed. Must be
   * well above the longest critical section, or a slow holder loses its lock
   * to a waiter that thinks it is dead.
   */
  readonly staleMs?: number;
  /** Named in the timeout message, e.g. "the locked-keys file". */
  readonly what?: string;
}

export class FileLockTimeout extends Error {
  constructor(readonly lockPath: string, what: string) {
    super(
      `timed out waiting for ${what} to be free (lock file ${lockPath}). Another hardened-mcp process is ` +
        `using it; if none is running, delete that lock file and try again.`
    );
    this.name = "FileLockTimeout";
  }
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_STALE_MS = 10_000;

/** Blocks this thread without burning a core, as `approvals.ts` does when opening its store. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * One attempt to take the lock. A number is the open descriptor; `"busy"` means
 * someone holds it; `"retry"` means a stale lock was just reclaimed (or vanished
 * under us) and the caller should try again at once.
 */
function tryAcquire(lockPath: string, staleMs: number): number | "busy" | "retry" {
  try {
    return openSync(lockPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Reclaim a lock left behind by a process that died inside its critical section.
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
        unlinkSync(lockPath);
        return "retry";
      }
    } catch {
      // Released between our open and our stat: try again straight away.
      return "retry";
    }
    return "busy";
  }
}

function release(lockPath: string, fd: number): void {
  try {
    closeSync(fd);
  } catch {
    /* best effort */
  }
  try {
    unlinkSync(lockPath);
  } catch {
    /* best effort: a reclaim may already have removed it */
  }
}

/**
 * Runs `fn` holding `<path>.lock`. Synchronous: for a critical section that is
 * a read and a rename, a few milliseconds long.
 */
export function withFileLock<T>(path: string, fn: () => T, options: FileLockOptions = {}): T {
  const lockPath = `${path}.lock`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  let fd: number;
  for (;;) {
    const got = tryAcquire(lockPath, staleMs);
    if (typeof got === "number") {
      fd = got;
      break;
    }
    if (got === "retry") continue;
    if (Date.now() > deadline) throw new FileLockTimeout(lockPath, options.what ?? path);
    // Short, because the critical section is short; jittered so two waiters
    // do not wake in lockstep and collide on every attempt.
    sleepSync(2 + Math.floor(Math.random() * 4));
  }
  try {
    return fn();
  } finally {
    release(lockPath, fd);
  }
}

/**
 * The same lock, held across `await`s -- for a critical section that waits on
 * the network, such as refreshing a sign-in token whose refresh token is
 * single-use.
 *
 * While held, the lock file's time is refreshed every second, so a holder that
 * is merely slow (a token endpoint taking eight seconds) is never mistaken for
 * a dead one and has its lock taken away mid-refresh. A holder that really did
 * die stops refreshing and is reclaimed after `staleMs`.
 */
export async function withFileLockAsync<T>(
  path: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const lockPath = `${path}.lock`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  let fd: number;
  for (;;) {
    const got = tryAcquire(lockPath, staleMs);
    if (typeof got === "number") {
      fd = got;
      break;
    }
    if (got === "retry") continue;
    if (Date.now() > deadline) throw new FileLockTimeout(lockPath, options.what ?? path);
    await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 20)));
  }
  const keepAlive = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {
      /* removed under us; nothing more to do */
    }
  }, Math.max(250, Math.min(1000, Math.floor(staleMs / 4))));
  keepAlive.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(keepAlive);
    release(lockPath, fd);
  }
}

/** A file whose permissions let someone other than its owner read it. */
export class FileExposed extends Error {
  constructor(readonly path: string, readonly mode: number) {
    super(
      `${path} can be read by other people on this computer (mode ${mode.toString(8).padStart(3, "0")}). ` +
        `Make it private (chmod 600 "${path}") and try again.`
    );
    this.name = "FileExposed";
  }
}

export interface PrivateFileOptions {
  /** Defaults to `process.platform`; injectable for tests. */
  readonly platform?: NodeJS.Platform;
  /** The error to throw instead of `FileExposed`, for a caller with its own words. */
  readonly error?: (path: string, mode: number) => Error;
}

/**
 * Throws when a file that holds a credential can be read by group or world.
 *
 * Skipped on Windows: there `stat` reports a synthesized mode (0o666 for any
 * writable file) that says nothing about who can read it -- access is decided
 * by ACLs, which Node does not expose. Checking the mode there refuses every
 * file, which is how the console's token check failed on every Windows
 * machine. A file in the user's profile is private to that user by default.
 *
 * A missing file is not this function's business: it throws the `stat` error
 * (ENOENT) so the caller decides what absence means.
 */
export function assertPrivateFile(path: string, options: PrivateFileOptions = {}): void {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) throw options.error ? options.error(path, mode) : new FileExposed(path, mode);
}
