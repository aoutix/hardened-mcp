import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { BINDING_VERSION, callBindings, type CallBindings } from "./canonical.js";
import { UNCLASSIFIED_RULE } from "./decide.js";
import { redactArgs } from "./redact.js";
import { EffectSchema, expandPath, type ApprovalsConfig, type Effect } from "./policy.js";
import {
  GRANTS_SCHEMA,
  grantBoundsArgs,
  grantMatches,
  newGrantId,
  type StandingGrantDraft,
  type StandingGrantRow
} from "./grants.js";
import { EXPOSURE_SCHEMA, type ToolExposureRow } from "./exposure.js";
import { migrate } from "./migrate.js";
import type { Scope } from "./tenant.js";
import {
  processExists,
  RUNTIME_STATE_SCHEMA,
  RUNTIME_STATE_TTL_MS,
  runtimeStateIsLive,
  type RuntimeStateRow
} from "./runtime-state.js";
import {
  GATEWAY_PINNER,
  TOOL_CHANGE_SCHEMA,
  TOOL_PIN_SCHEMA,
  type PinOutcome,
  type ToolChangeInput,
  type ToolChangeRow,
  type ToolContract
} from "./pins.js";
import { REMEMBER_DEFAULT_USES } from "./remember-defaults.js";
import {
  LIVE_STATE_SQL,
  LIVE_STATE_STALE_MS,
  liveStateFresh,
  type LiveConfigStateRow,
  type LiveRequest,
  type UpstreamLiveState
} from "./live-state.js";
import {
  TOOL_INVENTORY_SCHEMA,
  type ToolInventoryInput,
  type ToolInventoryRow
} from "./inventory.js";

export type ApprovalState = "pending" | "granted" | "denied" | "used" | "expired";

function parseContract(text: string | null | undefined): ToolContract | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ToolContract) : null;
  } catch {
    return null;
  }
}

function encodeViolations(violations: readonly string[] | undefined): string | null {
  return violations && violations.length > 0 ? JSON.stringify(violations) : null;
}

export interface ApprovalRow {
  readonly id: string;
  /** Which server this belongs to; "" on a row written before scoping. */
  readonly component: string;
  /** Whose data the call touches; "" when no tenant is configured. */
  readonly tenant: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly tool: string;
  readonly effect: string | null;
  readonly binding_hash: string;
  readonly args_redacted: string;
  readonly reason: string;
  readonly actor: string;
  readonly session: string;
  readonly state: ApprovalState;
  readonly decided_at: number | null;
  readonly decided_by: string | null;
  readonly decision_note: string | null;
  /**
   * The bounds this call failed, as a JSON array of messages, when a bound is
   * why it is being asked about. Null on a row written before the column
   * existed, which means "not recorded" rather than "none".
   */
  readonly violations: string | null;
  /** Which rule held the call. */
  readonly rule_id: string | null;
  /** Digest of the policy that rule came from, so a past grant can be read. */
  readonly policy_digest: string | null;
  /**
   * Which `bindingHash` framing `binding_hash` was computed under. Redemption
   * compares a digest only against rows carrying the scheme it came from, so
   * an older digest can never release a newer row.
   */
  readonly binding_version: number;
  /**
   * The arguments that broke a bound, as a JSON array of paths, when a bound
   * is why the call is held. Null on a row written before the column existed,
   * which means "not recorded" rather than "none".
   */
  readonly held_args: string | null;
}

/**
 * What a caller supplies to create an approval row. The provenance fields are
 * optional: a call held by a posture rather than by a bound has no violations
 * to record, and a surface that predates them records none.
 */
export type ApprovalInsert = Omit<
  ApprovalRow,
  | "component"
  | "tenant"
  | "decided_at"
  | "decided_by"
  | "decision_note"
  | "state"
  | "violations"
  | "rule_id"
  | "policy_digest"
  | "binding_version"
  | "held_args"
> & {
  readonly violations?: readonly string[] | undefined;
  readonly held_args?: readonly string[] | undefined;
  readonly rule_id?: string | undefined;
  readonly policy_digest?: string | undefined;
};

/** Decodes the recorded violations. An unreadable value reads as none. */
export function approvalViolations(row: ApprovalRow): string[] {
  if (!row.violations) return [];
  try {
    const parsed = JSON.parse(row.violations) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS approvals (
  id            TEXT PRIMARY KEY,
  component     TEXT NOT NULL DEFAULT '',
  tenant        TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  tool          TEXT NOT NULL,
  effect        TEXT,
  binding_hash  TEXT NOT NULL,
  args_redacted TEXT NOT NULL,
  reason        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  session       TEXT NOT NULL,
  state         TEXT NOT NULL,
  decided_at    INTEGER,
  decided_by    TEXT,
  decision_note TEXT,
  violations    TEXT,
  rule_id       TEXT,
  policy_digest TEXT,
  -- 1 for a row written before the framing changed. Never defaulted into a new
  -- row: the inserts below set it explicitly.
  binding_version INTEGER NOT NULL DEFAULT 1,
  -- JSON array of argument paths that broke a bound; NULL when not recorded.
  held_args     TEXT
);
CREATE INDEX IF NOT EXISTS approvals_binding ON approvals (component, tenant, binding_hash, state);
CREATE INDEX IF NOT EXISTS approvals_state ON approvals (component, tenant, state, created_at);
`;

export function newApprovalId(): string {
  return `apr_${randomBytes(6).toString("hex")}`;
}

/**
 * Durable store for approval requests and grants. Backed by the built-in
 * `node:sqlite` so there is no native dependency to compile, and so an
 * out-of-band CLI in a separate process can see what a server is waiting on.
 */
/**
 * Durable store for approval requests and grants. Backed by the built-in
 * `node:sqlite` so there is no native dependency to compile, and so an
 * out-of-band CLI in a separate process can see what a server is waiting on.
 *
 * One database holds rows for many servers and many tenants: the default
 * `store_path` is shared, and a hosted gateway serves every tenant from one
 * process. So almost nothing a caller wants to do belongs on this class.
 * `scoped()` hands back the view that does, bound to one component and one
 * tenant, and that is where every query a call path makes now lives.
 *
 * What stays here is the handle, the lifecycle, and the three operations that
 * are legitimately about the whole file: the expiry janitor, an unfiltered
 * read for an operator, and the list of scopes present. Each of those is named
 * so that reaching for it is a decision rather than an accident — which is the
 * point of having moved the rest out, and the reason none of the moved methods
 * were left behind as delegates.
 */
/** How long to wait for another process before giving up on a locked database. */
const BUSY_TIMEOUT_MS = 5000;

export interface ApprovalStoreOptions {
  /**
   * How long to wait for another process that is holding the database, in ms.
   *
   * Applies both to SQLite's own `busy_timeout` and to the retry budget for
   * putting a new database into WAL mode. Exists because a cold start racing a
   * peer is the one situation where this number is visible at all, and because
   * a test cannot verify that waiting happens if the only way to observe it is
   * to wait five seconds.
   */
  readonly busyTimeoutMs?: number;
}

/**
 * Puts the database in WAL mode, which is what lets a gateway and the console
 * use one file at the same time.
 *
 * This is three lines of care around one pragma, and each line is a failure
 * that was reachable from a cold start:
 *
 *   - **Skip the switch when it is already WAL.** Converting takes an
 *     *exclusive* lock on the database; staying in WAL needs no lock at all.
 *     Since the mode is persistent, only the process that creates the file
 *     ever needs to convert it, so checking first removes the contention
 *     entirely for every process after the first -- which is every process, in
 *     practice.
 *
 *   - **Retry while another process holds the file.** A `busy_timeout` makes
 *     SQLite wait out a *reader*, but it does not cover a conversion blocked
 *     by another connection's write lock: that fails immediately, timeout or
 *     not. The retry is what makes two processes creating the database at the
 *     same moment work rather than work most of the time.
 *
 *   - **Say what happened if it still fails.** `database is locked` thrown
 *     from a constructor tells an operator nothing about which file, which
 *     process, or what to do.
 *
 * WAL is not optional here. Falling back to the default journal would let the
 * store open while quietly serializing the console against every running
 * gateway, so a failure to convert is reported rather than absorbed.
 */
function enableWal(db: DatabaseSync, path: string, budgetMs: number): void {
  if (journalMode(db) === "wal") return;

  const deadline = Date.now() + budgetMs;
  let lastError: Error | undefined;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (err) {
      lastError = err as Error;
      /*
       * A file whose first bytes are not a SQLite header will never become
       * one. Retrying spends the whole budget and then reports contention,
       * which is the one explanation that is certainly wrong -- and sends
       * whoever typed the path hunting for a process that does not exist.
       */
      if (notADatabase(lastError)) throw new NotADatabase(describeNotADatabase(path));
      // Another process may have converted it while we were failing to.
      if (journalMode(db) === "wal") return;
      if (Date.now() >= deadline) break;
      sleepSync(25);
    }
  }
  throw new Error(
    `could not put the approvals database at ${path} into WAL mode within ${budgetMs}ms: ` +
      `${lastError?.message ?? "unknown error"}. Another process is holding it; if none is running, ` +
      `check for a stale lock beside that file.`
  );
}

/**
 * A store path that holds something other than a SQLite database.
 *
 * Its own class so a caller can report it as a message rather than a stack
 * trace: it is a mistyped path, not a fault in the program.
 */
export class NotADatabase extends Error {}

/**
 * True when SQLite is saying the file is not a database.
 *
 * Matched on the code where the binding provides one and on the message
 * otherwise, because the message is the only signal `node:sqlite` has carried
 * in some versions and a wrong guess here reinstates the five-second wait.
 */
function notADatabase(err: Error): boolean {
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && code.includes("SQLITE_NOTADB")) return true;
  return /not a database|file is encrypted/i.test(err.message);
}

function describeNotADatabase(path: string): string {
  return (
    `${path} is not a SQLite database. Nothing was changed. SQLite reads the first bytes of a ` +
    `file to recognise one, and these are something else -- so this is a path that points at the ` +
    `wrong file rather than a store that needs repairing. Check the path, or point --store at the ` +
    `database your gateway is using (by default ~/.hmcp/approvals.sqlite).`
  );
}

function journalMode(db: DatabaseSync): string {
  try {
    const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined;
    return String(row?.journal_mode ?? "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Blocks this thread. Deliberately, and only here: opening the store is
 * synchronous by the time anything calls it, so there is no event loop to
 * yield to and a timer would not help. `Atomics.wait` sleeps without burning
 * the CPU the way a spin loop would.
 */
function sleepSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

export class ApprovalStore {
  private readonly db: DatabaseSync;
  readonly path: string;

  constructor(path: string, cwd = process.cwd(), options: ApprovalStoreOptions = {}) {
    const busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
    this.path = path === ":memory:" ? path : expandPath(path, cwd);
    /*
     * Private to its owner, like the audit log beside it. This file holds the
     * redacted arguments of every held call and what reviewers typed about
     * them. Only on creation: an existing file's mode is someone's decision,
     * and a store deliberately shared between accounts must keep working.
     * SQLite gives the -wal and -shm files the mode of the database itself.
     */
    const created = this.path !== ":memory:" && !existsSync(this.path);
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.path);
    if (created) {
      try {
        chmodSync(this.path, 0o600);
      } catch {
        /* a filesystem without modes; nothing to tighten */
      }
    }
    /*
     * The busy timeout is set before anything that can take a lock, including
     * the journal-mode switch below. A `PRAGMA busy_timeout` applies only from
     * the moment it is set, so a statement issued ahead of it gets no timeout
     * at all -- which is the difference between waiting for another process
     * and failing in front of the user.
     */
    this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    enableWal(this.db, this.path, busyTimeoutMs);
    // After the pragmas, so a migration runs with WAL and the busy timeout
    // already in force: it takes the write lock, and a second process opening
    // the same file concurrently waits rather than failing.
    migrate(this.db, (db) => {
      db.exec(SCHEMA);
      db.exec(GRANTS_SCHEMA);
      db.exec(EXPOSURE_SCHEMA);
      db.exec(RUNTIME_STATE_SCHEMA);
      db.exec(TOOL_INVENTORY_SCHEMA);
      db.exec(TOOL_PIN_SCHEMA);
      db.exec(TOOL_CHANGE_SCHEMA);
    });
    /*
     * Outside the versioned migrations on purpose. These two tables hold
     * nothing but what running processes say about themselves right now, so a
     * database that lacks them has lost nothing, and `IF NOT EXISTS` on every
     * open is the whole upgrade. Bumping the schema version for them would
     * make every older build refuse to open the shared store -- a console and
     * a gateway from different releases could no longer run side by side --
     * for tables neither of them depends on.
     */
    this.db.exec(LIVE_STATE_SQL);
    this.db.exec(LIVE_REQUEST_SEEN_SQL);
  }

  close(): void {
    this.db.close();
  }

  /**
   * The view a call path works through: every query below is filtered to one
   * component and one tenant, by the database rather than by the caller
   * remembering to.
   */
  scoped(scope: Scope): ScopedApprovals {
    return new ScopedApprovals(this.db, scope);
  }

  /**
   * Marks every past-due pending or granted row expired, across every scope.
   *
   * Deliberately unscoped: expiry is a property of the clock, not of who owns
   * the row, and a tenant whose server never runs again should not keep a
   * stale "pending" row for ever because nobody swept their scope.
   */
  expireStale(now = Date.now()): number {
    const stmt = this.db.prepare(
      "UPDATE approvals SET state = 'expired' WHERE expires_at <= ? AND state IN ('pending','granted')"
    );
    return Number(stmt.run(now).changes);
  }

  /**
   * Every waiting request in the file, whoever it belongs to.
   *
   * For an operator looking at the database as a database — draining rows left
   * by a server that no longer exists, or the ones a pre-scoping version wrote
   * under ("",""). Not for a call path: `scoped(...).listPending()` is.
   */
  listPendingAll(limit = 50): ApprovalRow[] {
    this.expireStale();
    return this.db
      .prepare("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at ASC LIMIT ?")
      .all(limit)
      .map((r) => ({ ...r }) as unknown as ApprovalRow);
  }

  /**
   * Every request in the file, decided or not, newest first.
   *
   * The operator counterpart to `scoped(...).list()`. An `hmcp` at a terminal
   * has a policy file and a database path and no idea which component it is
   * standing in front of, so scoping it by default would mean scoping it to a
   * guess. It shows the scope on each row instead.
   */
  listAll(limit = 50): ApprovalRow[] {
    return this.db
      .prepare("SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?")
      .all(limit)
      .map((r) => ({ ...r }) as unknown as ApprovalRow);
  }

  /**
   * One request by id, whatever scope it is in.
   *
   * Safe to be unscoped because the id is the primary key, so there is nothing
   * to confuse it with, and because anyone who can call this already has the
   * database file open — scoping an operator tool against someone holding the
   * file would be theatre. The enforcement path never uses it; it has
   * `scoped(...).get()`, which cannot reach another tenant's row.
   */
  getAny(id: string): ApprovalRow | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
    return row ? ({ ...row } as unknown as ApprovalRow) : undefined;
  }

  /** An operator's decision on any parked request, by id. */
  decideAny(id: string, state: "granted" | "denied", by: string, note = ""): ApprovalRow | undefined {
    this.expireStale();
    const changes = Number(
      this.db
        .prepare(
          `UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, decision_note = ?
           WHERE id = ? AND state = 'pending'`
        )
        .run(state, Date.now(), by, note, id).changes
    );
    return changes > 0 ? this.getAny(id) : undefined;
  }

  /** Which (component, tenant) pairs have rows here, for an operator view. */
  listScopes(): Scope[] {
    return this.db
      .prepare(
        `SELECT component, tenant FROM approvals
         UNION
         SELECT component, tenant FROM standing_grants
         UNION
         SELECT component, tenant FROM tool_exposure
         ORDER BY component, tenant`
      )
      .all()
      .map((r) => ({ ...r }) as unknown as Scope);
  }

  // ---- runtime state ---------------------------------------------------
  //
  // Not scoped, and not an oversight: these columns describe an operating
  // system process -- its pid, when it started, when it last checked in, and
  // the digest of the policy it parsed. One hosted process serves every
  // tenant, so there is one row per component and a tenant column would be
  // the wrong axis.

  /**
   * Announces which policy this process is enforcing, replacing any row from a
   * previous run of the same server.
   *
   * One row per component, not per process: two servers sharing a component
   * would be two answers to a question that has one, and the last to start is
   * the better guess. The digest is what the reader actually needs — `pid` and
   * `started_at` are there to make a stale row legible rather than merely wrong.
   */
  recordRuntimeState(row: Omit<RuntimeStateRow, "last_seen"> & { last_seen?: number }): void {
    const seen = row.last_seen ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO runtime_state (component, pid, started_at, last_seen, policy_digest, policy_path)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           pid = excluded.pid,
           started_at = excluded.started_at,
           last_seen = excluded.last_seen,
           policy_digest = excluded.policy_digest,
           policy_path = excluded.policy_path`
      )
      .run(row.component, row.pid, row.started_at, seen, row.policy_digest, row.policy_path);
  }

  /**
   * Marks this server still alive, without touching what it reported.
   *
   * Scoped to the pid that wrote the row so a process that has been superseded
   * cannot keep a live successor's row looking like its own. A row gone stale
   * (its writer stopped beating, so it has exited) is taken over instead:
   * with two app processes on one toolbox, the second one's row replaces the
   * first's, and when the second exits the first must not look dead for good.
   */
  touchRuntimeState(
    component: string,
    pid: number,
    now = Date.now(),
    /** The survivor's own policy, written on a takeover so the row doesn't claim the stopped process's (R2 N6). */
    own?: { policy_digest: string; policy_path: string }
  ): void {
    const touched = this.db
      .prepare("UPDATE runtime_state SET last_seen = ? WHERE component = ? AND pid = ?")
      .run(now, component, pid);
    if (Number(touched.changes) > 0) return;
    if (own) {
      this.db
        .prepare(
          "UPDATE runtime_state SET pid = ?, last_seen = ?, policy_digest = ?, policy_path = ? WHERE component = ? AND last_seen < ?"
        )
        .run(pid, now, own.policy_digest, own.policy_path, component, now - RUNTIME_STATE_TTL_MS);
      return;
    }
    this.db
      .prepare("UPDATE runtime_state SET pid = ?, last_seen = ? WHERE component = ? AND last_seen < ?")
      .run(pid, now, component, now - RUNTIME_STATE_TTL_MS);
  }

  runtimeState(component: string): RuntimeStateRow | undefined {
    const row = this.db.prepare("SELECT * FROM runtime_state WHERE component = ?").get(component);
    return row ? ({ ...row } as unknown as RuntimeStateRow) : undefined;
  }

  // ---- tool pins -------------------------------------------------------
  //
  // What each upstream advertised the last time this gateway looked, so a
  // tool that was honest yesterday and is not today can be noticed. Keyed by
  // component, like the inventory: two gateways may front different servers
  // under one tool name, and neither should speak for the other.

  /**
   * Compares a tool's advertised contract against the pin, and records it.
   *
   * Records in every case, including a change: the point is to notice the
   * change once and keep going, not to report it on every start forever. The
   * finding is in the audit log, which is where a record that must not be
   * overwritten belongs.
   */
  pinTool(
    component: string,
    tool: string,
    digest: string,
    by = "gateway",
    now = Date.now(),
    contract?: ToolContract,
    /**
     * Whether a change moves the pin to what was just seen.
     *
     * True where the change is only being reported: the finding is in the
     * audit log, which cannot be overwritten, and repeating it on every start
     * forever is a warning nobody reads.
     *
     * False where something is being withheld until a person accepts it. A
     * pin that advanced on detection would mean the tool was quarantined for
     * the life of one process and served by the next -- and that merely
     * looking at it, with any command that connects, cleared a quarantine
     * nobody had reviewed.
     */
    advance = true
  ): PinOutcome {
    const row = this.db
      .prepare("SELECT digest, contract, pinned_at, pinned_by FROM tool_pins WHERE component = ? AND tool = ?")
      .get(component, tool) as
      | { digest?: string; contract?: string | null; pinned_at?: number; pinned_by?: string }
      | undefined;

    if (row?.digest === digest) return { kind: "unchanged" };
    const known = row?.digest !== undefined;
    if (known && !advance) {
      let pending: ToolContract | undefined;
      if (row.contract) {
        try {
          pending = JSON.parse(row.contract) as ToolContract;
        } catch {
          pending = undefined;
        }
      }
      return {
        kind: "changed",
        was: row.digest!,
        wasContract: pending,
        pinnedAt: row.pinned_at ?? 0,
        pinnedBy: row.pinned_by ?? "unknown"
      };
    }

    this.db
      .prepare(
        `INSERT INTO tool_pins (component, tool, digest, contract, pinned_at, pinned_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (component, tool) DO UPDATE SET digest = excluded.digest,
                                                     contract = excluded.contract,
                                                     pinned_at = excluded.pinned_at,
                                                     pinned_by = excluded.pinned_by`
      )
      .run(component, tool, digest, contract ? JSON.stringify(contract) : null, now, by);

    if (row?.digest === undefined) return { kind: "first-seen" };

    /*
     * A pin written by an older build, or one whose stored contract cannot be
     * read, still reports the change. Only the description of *what* changed
     * is lost, and saying so is better than implying this knows.
     */
    let wasContract: ToolContract | undefined;
    if (row.contract) {
      try {
        wasContract = JSON.parse(row.contract) as ToolContract;
      } catch {
        wasContract = undefined;
      }
    }
    return {
      kind: "changed",
      was: row.digest,
      wasContract,
      pinnedAt: row.pinned_at ?? 0,
      pinnedBy: row.pinned_by ?? "unknown"
    };
  }

  /**
   * Accepts what a tool advertises now as the pin, attributed to a person.
   *
   * Without this the only way to stop a reported change being reported is to
   * let the gateway record it silently, which would mean a reviewer could
   * never say "yes, I looked at that, it is fine" in a way that is written
   * down. Returns whether anything was written.
   */
  acceptPin(
    component: string,
    tool: string,
    digest: string,
    by: string,
    now = Date.now(),
    contract?: ToolContract
  ): boolean {
    /*
     * A pin already at this digest is left exactly as it is -- who pinned it
     * and when -- unless a gateway has reported a change to this very digest.
     * That is `on_tool_change: warn`: the gateway has already moved the pin to
     * the new digest as it reported it, so the digests match, and the
     * acceptance must still be written, or the pin stays attributed to the
     * gateway as though nobody had looked. Otherwise `pin accept --all` would
     * rewrite every pin that had not changed as the operator's.
     */
    const row = this.db
      .prepare("SELECT digest FROM tool_pins WHERE component = ? AND tool = ?")
      .get(component, tool) as { digest?: string } | undefined;
    if (row?.digest === digest) {
      const reported = this.db
        .prepare("SELECT 1 FROM tool_changes WHERE component = ? AND tool = ? AND digest = ?")
        .get(component, tool, digest);
      if (!reported) return false;
    }
    this.db
      .prepare(
        `INSERT INTO tool_pins (component, tool, digest, contract, pinned_at, pinned_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (component, tool) DO UPDATE SET digest = excluded.digest,
                                                     contract = excluded.contract,
                                                     pinned_at = excluded.pinned_at,
                                                     pinned_by = excluded.pinned_by`
      )
      .run(component, tool, digest, contract ? JSON.stringify(contract) : null, now, by);
    return true;
  }

  /** One pin in full, so a caller can put it back exactly as it was. */
  getPin(
    component: string,
    tool: string
  ): { digest: string; contract: ToolContract | undefined; pinnedAt: number; pinnedBy: string } | undefined {
    const row = this.db
      .prepare("SELECT digest, contract, pinned_at, pinned_by FROM tool_pins WHERE component = ? AND tool = ?")
      .get(component, tool) as
      | { digest: string; contract: string | null; pinned_at: number; pinned_by: string }
      | undefined;
    if (!row) return undefined;
    return {
      digest: row.digest,
      contract: parseContract(row.contract) ?? undefined,
      pinnedAt: row.pinned_at,
      pinnedBy: row.pinned_by
    };
  }

  /**
   * Replaces the changed contracts this component is holding with the ones it
   * holds now.
   *
   * Delete-then-insert in one transaction, like the inventory beside it: a
   * change that is no longer pending -- accepted, or the upstream went back --
   * has to disappear rather than linger as something to review.
   */
  publishToolChanges(
    component: string,
    pid: number,
    changes: readonly ToolChangeInput[],
    now = Date.now()
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM tool_changes WHERE component = ?").run(component);
      const insert = this.db.prepare(
        `INSERT INTO tool_changes
           (component, tool, pid, digest, contract, was_digest, was_contract,
            pinned_at, pinned_by, withheld, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const change of changes) {
        insert.run(
          component,
          change.tool,
          pid,
          change.digest,
          JSON.stringify(change.contract),
          change.was,
          change.wasContract ? JSON.stringify(change.wasContract) : null,
          change.pinnedAt,
          change.pinnedBy,
          change.withheld ? 1 : 0,
          now
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * The changes this component published that nobody has accepted yet.
   *
   * A row is settled once a person has pinned the digest it describes. The
   * gateway only re-checks its pins when its tool list is rebuilt, so between
   * an acceptance and the next rebuild it may republish a change that has
   * already been accepted; reading through the pin is what keeps that from
   * reappearing as work to do. A pin the gateway moved itself (under `warn`)
   * does not settle anything: nobody looked at it.
   */
  toolChanges(component: string): ToolChangeRow[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM tool_changes c
           LEFT JOIN tool_pins p ON p.component = c.component AND p.tool = c.tool
          WHERE c.component = ?
            AND NOT (p.digest IS NOT NULL AND p.digest = c.digest AND p.pinned_by <> ?)
          ORDER BY c.tool`
      )
      .all(component, GATEWAY_PINNER) as Record<string, unknown>[];
    const out: ToolChangeRow[] = [];
    for (const row of rows) {
      const contract = parseContract(row["contract"] as string);
      // A row whose contract cannot be read cannot be reviewed or accepted.
      if (!contract) continue;
      out.push({
        component: row["component"] as string,
        tool: row["tool"] as string,
        pid: Number(row["pid"]),
        digest: row["digest"] as string,
        contract,
        wasDigest: row["was_digest"] as string,
        wasContract: parseContract(row["was_contract"] as string | null),
        pinnedAt: Number(row["pinned_at"]),
        pinnedBy: row["pinned_by"] as string,
        withheld: Number(row["withheld"]) === 1,
        detectedAt: Number(row["detected_at"])
      });
    }
    return out;
  }

  /** Drops one published change, once it has been dealt with. */
  clearToolChange(component: string, tool: string): void {
    this.db.prepare("DELETE FROM tool_changes WHERE component = ? AND tool = ?").run(component, tool);
  }

  /** Every pin this component holds, for a reader that wants to show them. */
  listPins(component: string): { tool: string; digest: string; pinnedAt: number; pinnedBy: string }[] {
    return (
      this.db
        .prepare("SELECT tool, digest, pinned_at, pinned_by FROM tool_pins WHERE component = ? ORDER BY tool")
        .all(component) as { tool: string; digest: string; pinned_at: number; pinned_by: string }[]
    ).map((r) => ({ tool: r.tool, digest: r.digest, pinnedAt: r.pinned_at, pinnedBy: r.pinned_by }));
  }

  // ---- tool inventory --------------------------------------------------
  //
  // Also keyed by component rather than tenant, and for the same reason: a
  // gateway's upstreams offer one set of tools to every tenant it serves.

  /**
   * Replaces everything this component publishes with what it is serving now.
   *
   * Delete-then-insert in one transaction, so a tool an upstream stopped
   * offering disappears rather than lingering as a row a reader would present
   * as current. A partial write is the one outcome worth ruling out: half a
   * tool list is indistinguishable from a gateway that genuinely narrowed.
   */
  publishInventory(component: string, pid: number, tools: readonly ToolInventoryInput[], now = Date.now()): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM tool_inventory WHERE component = ?").run(component);
      const insert = this.db.prepare(
        `INSERT INTO tool_inventory
           (component, tool, pid, upstream, effect, effect_source, description,
            raw_description, input_schema, hidden, injection, discovered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const tool of tools) {
        insert.run(
          component,
          tool.tool,
          pid,
          tool.upstream,
          tool.effect ?? null,
          tool.effectSource,
          tool.description,
          tool.rawDescription,
          JSON.stringify(tool.inputSchema ?? { type: "object" }),
          tool.hidden ? 1 : 0,
          tool.injection && tool.injection.length > 0 ? JSON.stringify(tool.injection) : null,
          now
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * What this component last published.
   *
   * Unfiltered by pid on purpose: a caller that cares which process wrote these
   * rows has to compare them against `liveProcesses(component)` anyway, and
   * silently returning nothing would be indistinguishable from a gateway that
   * has never run. `inventoryPid` is the cheap form of that question.
   */
  inventory(component: string): ToolInventoryRow[] {
    return this.db
      .prepare("SELECT * FROM tool_inventory WHERE component = ? ORDER BY tool")
      .all(component)
      .map((row) => ({ ...row }) as unknown as ToolInventoryRow);
  }

  /** Which process wrote the rows this component published, if any. */
  inventoryPid(component: string): number | undefined {
    const row = this.db.prepare("SELECT pid FROM tool_inventory WHERE component = ? LIMIT 1").get(component) as
      | { pid?: number }
      | undefined;
    return row?.pid;
  }

  // ---- live state ------------------------------------------------------
  //
  // What each running gateway process says about its servers, and the
  // console's requests back to it. One row per process, not per component:
  // several AI apps can each run a gateway for the same gateway.yaml, and
  // "connected" in one of them says nothing about the others.

  /** Publish this process's view, replacing its previous row. Called on the heartbeat. */
  writeLiveState(row: LiveConfigStateRow): void {
    this.db
      .prepare(
        `INSERT INTO live_config_state (component, pid, config_digest, applied_at, refusal, upstreams, heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(component, pid) DO UPDATE SET
           config_digest = excluded.config_digest,
           applied_at = excluded.applied_at,
           refusal = excluded.refusal,
           upstreams = excluded.upstreams,
           heartbeat_at = excluded.heartbeat_at`
      )
      .run(
        row.component,
        row.pid,
        row.config_digest,
        row.applied_at,
        row.refusal,
        JSON.stringify(row.upstreams),
        row.heartbeat_at
      );
  }

  /**
   * Every live process's view of one component, newest heartbeat first.
   *
   * A row whose heartbeat is older than `LIVE_STATE_STALE_MS` belongs to a
   * process that is gone -- killed, or its AI app quit -- and is deleted here
   * rather than shown, so "connected" is never reported by a process that no
   * longer exists.
   */
  readLiveState(component: string, now = Date.now()): LiveConfigStateRow[] {
    const rows = this.db
      .prepare("SELECT * FROM live_config_state WHERE component = ? ORDER BY heartbeat_at DESC")
      .all(component) as Array<Record<string, unknown>>;
    const fresh: LiveConfigStateRow[] = [];
    const remove = this.db.prepare("DELETE FROM live_config_state WHERE component = ? AND pid = ? AND heartbeat_at = ?");
    for (const raw of rows) {
      const row = toLiveRow(raw);
      if (row && liveStateFresh(row, now)) {
        fresh.push(row);
      } else {
        // Matched on the heartbeat too, so a process that beat between the
        // read and this delete keeps its new row.
        remove.run(component, Number(raw["pid"]), String(raw["heartbeat_at"]));
      }
    }
    return fresh;
  }

  /** Remove this process's row, on a clean shutdown. */
  clearLiveState(component: string, pid: number): void {
    this.db.prepare("DELETE FROM live_config_state WHERE component = ? AND pid = ?").run(component, pid);
  }

  /**
   * Every process of one component that is running now, most recently seen
   * first. The one judgement of "running" that the console, `status` and the
   * tool surface share, so no two of them can disagree about it.
   *
   * Two sources, because one is not enough. `runtime_state` holds one row per
   * component, the last writer's: an AI app that starts every server twice
   * runs one toolbox as two processes, and whichever of them announced last
   * names the row while the other is still serving. `live_config_state` has a
   * row per process with its own heartbeat, so it sees both.
   *
   * A beating row is believed on its heartbeat alone. Its pid may mean nothing
   * here (a gateway in a container beating into a shared database), and the
   * row is deleted on a clean shutdown, so a fresh one is a running process.
   *
   * The `runtime_state` row is not deleted on shutdown. While it is still
   * inside its window it can name a process that exited a second ago, which is
   * how `status` came to report a stopped gateway as running. So a pid found
   * only there must also still exist on this machine: the same check the
   * console already makes before calling a pid someone else's gateway.
   */
  liveProcesses(
    component: string,
    now = Date.now(),
    exists: (pid: number) => boolean = processExists
  ): { pid: number; lastSeen: number }[] {
    const seen = new Map<number, number>();
    for (const row of this.readLiveState(component, now)) {
      // Checked again here: a caller can stand in a reader that does not filter.
      if (!liveStateFresh(row, now)) continue;
      seen.set(row.pid, Math.max(seen.get(row.pid) ?? 0, Date.parse(row.heartbeat_at)));
    }
    const announced = this.runtimeState(component);
    if (announced && runtimeStateIsLive(announced, now) && !seen.has(announced.pid) && exists(announced.pid)) {
      seen.set(announced.pid, announced.last_seen);
    }
    return [...seen].map(([pid, lastSeen]) => ({ pid, lastSeen })).sort((a, b) => b.lastSeen - a.lastSeen);
  }

  /**
   * The `runtime_state` row, but only while the process that wrote it is one
   * of `liveProcesses`. Its start time and policy digest describe that one
   * process: when it has exited and only a twin is running, quoting them would
   * describe a process that is gone, so a reader gets nothing and says it
   * does not know.
   */
  liveRuntimeState(
    component: string,
    now = Date.now(),
    exists: (pid: number) => boolean = processExists
  ): RuntimeStateRow | undefined {
    const announced = this.runtimeState(component);
    if (!announced) return undefined;
    return this.liveProcesses(component, now, exists).some((p) => p.pid === announced.pid) ? announced : undefined;
  }

  /**
   * Ask the running gateways for a component to do something now -- today,
   * retry one server rather than wait for its backoff. A request already
   * waiting for the same server is returned instead of queuing a second one,
   * so a person clicking "Try again" twice causes one retry.
   */
  requestLive(component: string, upstream: string, kind: LiveRequest["kind"], now = new Date()): LiveRequest {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A request past its time would be returned and then dropped unacted on.
      this.db
        .prepare("DELETE FROM live_requests WHERE component = ? AND upstream = ? AND kind = ? AND created_at < ?")
        .run(component, upstream, kind, new Date(now.getTime() - LIVE_REQUEST_TTL_MS).toISOString());
      const existing = this.db
        .prepare("SELECT * FROM live_requests WHERE component = ? AND upstream = ? AND kind = ? ORDER BY id LIMIT 1")
        .get(component, upstream, kind) as Record<string, unknown> | undefined;
      let row: Record<string, unknown> | undefined = existing;
      if (!row) {
        row = this.db
          .prepare("INSERT INTO live_requests (component, upstream, kind, created_at) VALUES (?, ?, ?, ?) RETURNING *")
          .get(component, upstream, kind, now.toISOString()) as Record<string, unknown>;
      }
      this.db.exec("COMMIT");
      return toLiveRequest(row);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * The requests for a component that this process has not acted on yet.
   *
   * Every live process sees each request once. Several AI apps can each run a
   * gateway for the same toolbox, and a server can be connected in one and
   * failed in another; if the first to poll took the request away, the
   * process where it actually failed might never retry. So each taker marks a
   * request seen for its pid, and a request is deleted once every live
   * process (and this one) has seen it, or once it is older than the stale
   * window -- a retry nobody picked up in time is no longer what the person
   * asked for. All in one write transaction, so two processes polling at once
   * cannot both miss the delete or both take the same request twice.
   */
  takeLiveRequests(component: string, pid: number, now = Date.now()): LiveRequest[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare("SELECT * FROM live_requests WHERE component = ? ORDER BY id")
        .all(component) as Array<Record<string, unknown>>;
      const livePids = new Set<number>([pid]);
      for (const raw of this.db
        .prepare("SELECT pid, heartbeat_at FROM live_config_state WHERE component = ?")
        .all(component) as Array<{ pid: number; heartbeat_at: string }>) {
        if (liveStateFresh(raw, now)) livePids.add(Number(raw.pid));
      }
      const seenBy = this.db.prepare("SELECT pid FROM live_request_seen WHERE request_id = ?");
      const markSeen = this.db.prepare("INSERT OR IGNORE INTO live_request_seen (request_id, pid) VALUES (?, ?)");
      const remove = this.db.prepare("DELETE FROM live_requests WHERE id = ?");
      const forget = this.db.prepare("DELETE FROM live_request_seen WHERE request_id = ?");
      const taken: LiveRequest[] = [];
      for (const raw of rows) {
        const request = toLiveRequest(raw);
        const expired = !(now - Date.parse(request.created_at) <= LIVE_REQUEST_TTL_MS);
        const seen = new Set((seenBy.all(request.id) as Array<{ pid: number }>).map((r) => Number(r.pid)));
        if (!expired && !seen.has(pid)) {
          markSeen.run(request.id, pid);
          seen.add(pid);
          taken.push(request);
        }
        if (expired || [...livePids].every((p) => seen.has(p))) {
          remove.run(request.id);
          forget.run(request.id);
        }
      }
      this.db.exec("COMMIT");
      return taken;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

/** How long a "Try again" waits for every live process to act on it. */
const LIVE_REQUEST_TTL_MS = LIVE_STATE_STALE_MS * 6;

/**
 * Which processes have acted on which request. Kept beside `LIVE_STATE_SQL`
 * and created the same way (`IF NOT EXISTS` on every open, no schema bump),
 * for the same reason: it holds only what running processes are doing now.
 */
const LIVE_REQUEST_SEEN_SQL = `
CREATE TABLE IF NOT EXISTS live_request_seen (
  request_id INTEGER NOT NULL,
  pid        INTEGER NOT NULL,
  PRIMARY KEY (request_id, pid)
);
`;

function toLiveRow(raw: Record<string, unknown>): LiveConfigStateRow | null {
  let upstreams: UpstreamLiveState[];
  try {
    const parsed = JSON.parse(String(raw["upstreams"]));
    if (!Array.isArray(parsed)) return null;
    upstreams = parsed as UpstreamLiveState[];
  } catch {
    // A row nobody can read is treated like a dead process's: dropped.
    return null;
  }
  return {
    component: String(raw["component"]),
    pid: Number(raw["pid"]),
    config_digest: String(raw["config_digest"]),
    applied_at: String(raw["applied_at"]),
    refusal: raw["refusal"] === null || raw["refusal"] === undefined ? null : String(raw["refusal"]),
    upstreams,
    heartbeat_at: String(raw["heartbeat_at"])
  };
}

function toLiveRequest(raw: Record<string, unknown>): LiveRequest {
  return {
    id: Number(raw["id"]),
    component: String(raw["component"]),
    upstream: String(raw["upstream"]),
    kind: raw["kind"] as LiveRequest["kind"],
    created_at: String(raw["created_at"])
  };
}

/**
 * One component's rows, for one tenant.
 *
 * Every statement here carries `component = ? AND tenant = ?`. That is the
 * whole of the isolation, and it is deliberately in the SQL rather than folded
 * into `binding_hash` or enforced by a convention: a `WHERE` clause can be
 * read, grepped and tested, and a caller that forgets the scope cannot compile
 * rather than quietly matching everything.
 *
 * Two bugs this closes, both of which were live whenever a database was shared
 * — which is the default. `consume` matched on `binding_hash` alone, and the
 * hash covers only the tool name and arguments, so one tenant's granted
 * approval released another tenant's identical call. `consumeGrant` matched on
 * tool, effect and arguments, so one tenant's standing grant released another
 * tenant's call and charged the use to the wrong grant.
 */
export class ScopedApprovals {
  constructor(
    private readonly db: DatabaseSync,
    readonly scope: Scope
  ) {}

  private get where(): [string, string] {
    return [this.scope.component, this.scope.tenant];
  }

  /** Expiry is global; it is re-exposed here so scoped reads can sweep first. */
  private expireStale(now = Date.now()): void {
    this.db
      .prepare(
        "UPDATE approvals SET state = 'expired' WHERE expires_at <= ? AND state IN ('pending','granted')"
      )
      .run(now);
  }

  insertPending(row: ApprovalInsert): ApprovalRow {
    this.db
      .prepare(
        `INSERT INTO approvals (id, component, tenant, created_at, expires_at, tool, effect,
           binding_hash, args_redacted, reason, actor, session, state,
           violations, rule_id, policy_digest, binding_version, held_args)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        ...this.where,
        row.created_at,
        row.expires_at,
        row.tool,
        row.effect,
        row.binding_hash,
        row.args_redacted,
        row.reason,
        row.actor,
        row.session,
        encodeViolations(row.violations),
        row.rule_id ?? null,
        row.policy_digest ?? null,
        BINDING_VERSION,
        JSON.stringify(row.held_args ?? [])
      );
    return this.get(row.id)!;
  }

  /** Records an already-decided grant, e.g. one obtained via elicitation. */
  insertGranted(
    row: ApprovalInsert,
    decidedBy: string,
    note = "",
    state: ApprovalState = "granted"
  ): ApprovalRow {
    this.db
      .prepare(
        `INSERT INTO approvals (id, component, tenant, created_at, expires_at, tool, effect,
           binding_hash, args_redacted, reason, actor, session, state, decided_at, decided_by, decision_note,
           violations, rule_id, policy_digest, binding_version, held_args)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        ...this.where,
        row.created_at,
        row.expires_at,
        row.tool,
        row.effect,
        row.binding_hash,
        row.args_redacted,
        row.reason,
        row.actor,
        row.session,
        state,
        Date.now(),
        decidedBy,
        note,
        encodeViolations(row.violations),
        row.rule_id ?? null,
        row.policy_digest ?? null,
        BINDING_VERSION,
        JSON.stringify(row.held_args ?? [])
      );
    return this.get(row.id)!;
  }

  get(id: string): ApprovalRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE id = ? AND component = ? AND tenant = ?")
      .get(id, ...this.where);
    return row ? ({ ...row } as unknown as ApprovalRow) : undefined;
  }

  listPending(limit = 50): ApprovalRow[] {
    this.expireStale();
    return this.db
      .prepare(
        `SELECT * FROM approvals WHERE component = ? AND tenant = ? AND state = 'pending'
         ORDER BY created_at ASC LIMIT ?`
      )
      .all(...this.where, limit)
      .map((r) => ({ ...r }) as unknown as ApprovalRow);
  }

  list(limit = 50): ApprovalRow[] {
    return this.db
      .prepare(
        `SELECT * FROM approvals WHERE component = ? AND tenant = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(...this.where, limit)
      .map((r) => ({ ...r }) as unknown as ApprovalRow);
  }

  /**
   * The most recent "no" a person gave to this exact call since `since`, if
   * any. A refusal the AI is never told about just turns into a new,
   * identical question on its next try, so the broker answers that try
   * itself for a while after a no.
   */
  findRecentlyDenied(binding: string, since: number): ApprovalRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE component = ? AND tenant = ? AND binding_version = ${BINDING_VERSION} AND binding_hash = ?
           AND state = 'denied' AND decided_at >= ?
         ORDER BY decided_at DESC LIMIT 1`
      )
      .get(...this.where, binding, since);
    return row ? ({ ...row } as unknown as ApprovalRow) : undefined;
  }

  /**
   * The request already waiting on a human for this exact call, if there is
   * one. Current framing only: a pending row is always written under it.
   */
  findPending(binding: string, now = Date.now()): ApprovalRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE component = ? AND tenant = ? AND binding_version = ${BINDING_VERSION} AND binding_hash = ?
           AND state = 'pending' AND expires_at > ?
         ORDER BY created_at ASC LIMIT 1`
      )
      .get(...this.where, binding, now);
    return row ? ({ ...row } as unknown as ApprovalRow) : undefined;
  }

  /** Human decision on a parked request. */
  decide(id: string, state: "granted" | "denied", by: string, note = ""): ApprovalRow | undefined {
    this.expireStale();
    const changes = Number(
      this.db
        .prepare(
          `UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, decision_note = ?
           WHERE id = ? AND component = ? AND tenant = ? AND state = 'pending'`
        )
        .run(state, Date.now(), by, note, id, ...this.where).changes
    );
    return changes > 0 ? this.get(id) : undefined;
  }

  /**
   * Atomically finds and consumes a usable grant for this exact call. The
   * binding hash covers the tool name and every argument, so a grant issued for
   * one set of arguments cannot release a different one — and the scope filter
   * is what stops an identical call in another tenant from redeeming it.
   */
  /**
   * Redeems a grant for this exact call.
   *
   * `bindings` carries one digest per framing `bindingHash` has used, and each
   * is matched only against rows stamped with that framing. Pairing them in the
   * `WHERE` rather than matching on either digest is what keeps the older
   * scheme from releasing a row written under the newer one -- and it keeps the
   * whole transition readable in one SQL clause, which is the same reason the
   * tenant filter lives here rather than inside the hash.
   *
   * The legacy arm exists so an approval a human had already granted when this
   * build was deployed still releases the retry it was granted for. It matches
   * nothing once those rows expire.
   */
  consume(binding: string | CallBindings, singleUse: boolean, now = Date.now()): ApprovalRow | undefined {
    this.expireStale(now);
    const bindings: CallBindings =
      typeof binding === "string" ? { current: binding, legacy: binding } : binding;
    const candidate = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE component = ? AND tenant = ?
           AND ( (binding_version >= ${BINDING_VERSION} AND binding_hash = ?)
              OR (binding_version <  ${BINDING_VERSION} AND binding_hash = ?) )
           AND state = 'granted' AND expires_at > ?
         ORDER BY created_at ASC LIMIT 1`
      )
      .get(...this.where, bindings.current, bindings.legacy, now);
    if (!candidate) return undefined;
    const row = { ...candidate } as unknown as ApprovalRow;
    if (!singleUse) return row;
    const changes = Number(
      this.db
        .prepare("UPDATE approvals SET state = 'used' WHERE id = ? AND state = 'granted'")
        .run(row.id).changes
    );
    // Lost the race to another consumer; treat as not granted rather than
    // letting two calls through on one approval.
    return changes > 0 ? { ...row, state: "used" } : undefined;
  }

  /**
   * `decide` with the "why not" the CLI and the console both need. `decide`
   * returns `undefined` for a missing row and for an already-decided one alike;
   * a reviewer needs to be told which it was.
   */
  decideChecked(
    id: string,
    state: "granted" | "denied",
    by: string,
    note = ""
  ): { ok: true; row: ApprovalRow } | { ok: false; error: string } {
    this.expireStale();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: `no approval request with id ${id}` };
    if (existing.state !== "pending") {
      return { ok: false, error: `approval ${id} is already ${existing.state} and cannot be decided again` };
    }
    const row = this.decide(id, state, by, note);
    // Lost a race with another reviewer between the check and the update.
    if (!row) return { ok: false, error: `approval ${id} was decided by someone else first` };
    return { ok: true, row };
  }

  // ---- standing grants -------------------------------------------------

  createGrant(draft: StandingGrantDraft, now = Date.now()): StandingGrantRow {
    const id = newGrantId();
    this.db
      .prepare(
        `INSERT INTO standing_grants (id, component, tenant, created_at, expires_at, tool_match,
           effect, constraints, max_uses, uses, reason, created_by, state, closed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'active', ?)`
      )
      .run(
        id,
        ...this.where,
        now,
        draft.expires_at,
        draft.tool_match,
        draft.effect ?? null,
        JSON.stringify(draft.constraints ?? {}),
        draft.max_uses ?? null,
        draft.reason,
        draft.created_by,
        draft.closed ? 1 : 0
      );
    return this.getGrant(id)!;
  }

  getGrant(id: string): StandingGrantRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM standing_grants WHERE id = ? AND component = ? AND tenant = ?")
      .get(id, ...this.where);
    return row ? ({ ...row } as unknown as StandingGrantRow) : undefined;
  }

  listGrants(options: { activeOnly?: boolean; limit?: number } = {}): StandingGrantRow[] {
    this.expireStaleGrants();
    const limit = options.limit ?? 100;
    const sql = options.activeOnly
      ? `SELECT * FROM standing_grants WHERE component = ? AND tenant = ? AND state = 'active'
         ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM standing_grants WHERE component = ? AND tenant = ?
         ORDER BY created_at DESC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...this.where, limit)
      .map((r) => ({ ...r }) as unknown as StandingGrantRow);
  }

  /** Marks past-due grants expired. Lazy, like `expireStale` for approvals. */
  expireStaleGrants(now = Date.now()): number {
    return Number(
      this.db
        .prepare(
          `UPDATE standing_grants SET state = 'expired'
           WHERE component = ? AND tenant = ? AND expires_at <= ? AND state = 'active'`
        )
        .run(...this.where, now).changes
    );
  }

  revokeGrant(id: string, by: string, now = Date.now()): StandingGrantRow | undefined {
    const changes = Number(
      this.db
        .prepare(
          `UPDATE standing_grants SET state = 'revoked', revoked_at = ?, revoked_by = ?
           WHERE id = ? AND component = ? AND tenant = ? AND state = 'active'`
        )
        .run(now, by, id, ...this.where).changes
    );
    return changes > 0 ? this.getGrant(id) : undefined;
  }

  /**
   * Finds the oldest live grant covering this call and charges one use to it.
   *
   * Returns undefined when nothing covers the call, which is the signal to fall
   * through to ordinary approval. A grant that matches the tool but whose
   * argument constraints reject the arguments is simply not a match: it must not
   * become a denial.
   */
  consumeGrant(
    tool: string,
    effect: Effect | null,
    args: Record<string, unknown>,
    now = Date.now(),
    /** Arguments that broke a rule's bound, when that is why the call is held. */
    heldArgs: readonly string[] = []
  ): StandingGrantRow | undefined {
    this.expireStaleGrants(now);
    const candidates = this.db
      .prepare(
        `SELECT * FROM standing_grants
         WHERE component = ? AND tenant = ? AND state = 'active' AND expires_at > ?
         ORDER BY created_at ASC`
      )
      .all(...this.where, now)
      .map((r) => ({ ...r }) as unknown as StandingGrantRow);

    for (const candidate of candidates) {
      if (!grantMatches(candidate, tool, effect, args).matches) continue;
      /*
       * A call held because it broke a rule's bound is the one the rule's
       * author wanted a person to look at. A grant made to stop being asked
       * about ordinary calls must not also wave that one through, so it
       * releases it only when the grant itself bounds the argument in
       * question -- which is its author saying how far past the rule they
       * meant to go. Not a match rather than a refusal, like any other grant
       * that does not cover a call: it falls through to a human.
       */
      if (heldArgs.length > 0 && !grantBoundsArgs(candidate, args, heldArgs)) continue;
      // Charge the use and exhaust the grant in one statement, guarded so two
      // concurrent calls cannot both take the last use.
      const changes = Number(
        this.db
          .prepare(
            `UPDATE standing_grants
               SET uses = uses + 1,
                   state = CASE WHEN max_uses IS NOT NULL AND uses + 1 >= max_uses THEN 'exhausted' ELSE 'active' END
             WHERE id = ? AND state = 'active' AND (max_uses IS NULL OR uses < max_uses)`
          )
          .run(candidate.id).changes
      );
      // Lost the race, or it was exhausted between the select and the update.
      // Try the next candidate rather than failing a call a later grant covers.
      if (changes > 0) return this.getGrant(candidate.id);
    }
    return undefined;
  }

  // ---- exposure overrides ----------------------------------------------

  /**
   * Switches one tool off, for this component and this tenant.
   *
   * Idempotent, and it only ever subtracts: there is no corresponding row that
   * can make a call reachable. `set_at` and `set_by` are refreshed on a repeat
   * so the audit trail and the console both show who last asserted it.
   */
  disableTool(tool: string, by: string, reason = ""): ToolExposureRow {
    this.db
      .prepare(
        `INSERT INTO tool_exposure (component, tenant, tool, reason, set_at, set_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(component, tenant, tool) DO UPDATE SET
           reason = excluded.reason, set_at = excluded.set_at, set_by = excluded.set_by`
      )
      .run(...this.where, tool, reason, Date.now(), by);
    return this.toolExposure(tool)!;
  }

  /** Clears the override, handing the question back to policy. */
  enableTool(tool: string): ToolExposureRow | undefined {
    const existing = this.toolExposure(tool);
    if (!existing) return undefined;
    this.db
      .prepare("DELETE FROM tool_exposure WHERE component = ? AND tenant = ? AND tool = ?")
      .run(...this.where, tool);
    return existing;
  }

  toolExposure(tool: string): ToolExposureRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM tool_exposure WHERE component = ? AND tenant = ? AND tool = ?")
      .get(...this.where, tool);
    return row ? ({ ...row } as unknown as ToolExposureRow) : undefined;
  }

  /** Every tool switched off in this scope, newest first. */
  listDisabledTools(): ToolExposureRow[] {
    return this.db
      .prepare(
        `SELECT * FROM tool_exposure WHERE component = ? AND tenant = ?
         ORDER BY set_at DESC`
      )
      .all(...this.where)
      .map((r) => ({ ...r }) as unknown as ToolExposureRow);
  }
}


/** What the prompt offers for how long to remember an approval, and what each means. */
const REMEMBER_CHOICES: Readonly<Record<string, number>> = {
  "10 minutes": 10 * 60,
  "1 hour": 60 * 60,
  "8 hours": 8 * 60 * 60
};

/** Shape of the host-facing elicitation call, kept transport-agnostic. */
export interface ElicitFn {
  (request: {
    message: string;
    requestedSchema: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
    };
  }): Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }>;
}

export interface ApprovalRequest {
  readonly tool: string;
  readonly effect: Effect | null;
  readonly args: Record<string, unknown>;
  readonly reason: string;
  readonly actor: string;
  readonly session: string;
  /** Shown to the human: what this call will do upstream. */
  readonly target?: string;
  /** Which rule held the call, recorded on the row. */
  readonly ruleId?: string | undefined;
  /**
   * The bounds the call failed, when a bound is why it is being asked about.
   * Shown to the reviewer: `args_redacted` truncates long arrays and collapses
   * deep subtrees, so the bounded value may not appear in the row at all, and
   * a reviewer approving a binding over a value they were never shown is the
   * worst version of this feature.
   */
  readonly violations?: readonly string[] | undefined;
  /** Digest of the policy the bound came from. */
  readonly policyDigest?: string | undefined;
  /**
   * The arguments that failed a bound, when that is why the call is held. A
   * standing grant releases such a call only if it bounds these itself.
   */
  readonly heldArgs?: readonly string[] | undefined;
}

export type ApprovalOutcome =
  | {
      readonly granted: true;
      readonly approvalId: string;
      readonly via: "cached" | "standing" | "elicit" | "cli";
      /** Set when a standing grant released the call, for the audit record. */
      readonly grantId?: string;
    }
  | {
      readonly granted: false;
      readonly approvalId: string | null;
      readonly reason: string;
      /** Text handed back to the agent telling it how the human can release the call. */
      readonly instructions?: string;
      /**
       * Set when the call is waiting for out-of-band review: `new` the first
       * time it is parked, `existing` when a retry was handed the request that
       * was already open. What tells a caller whether anyone needs telling.
       */
      readonly parked?: "new" | "existing";
      /** Set when a person said no to this exact call: it is refused, not waiting. */
      readonly refusedByPerson?: true;
    };

export interface ApprovalBrokerOptions {
  readonly config: ApprovalsConfig;
  /**
   * Already bound to one component and one tenant. The broker reads and writes
   * approvals on the hot path, so handing it an unscoped store is precisely
   * the mistake that let one tenant's grant release another's call — this type
   * is what makes that unrepresentable.
   */
  readonly store: ScopedApprovals;
  /** Supplied when the connected host advertises the elicitation capability. */
  readonly elicit?: ElicitFn | undefined;
  readonly redactKeys?: readonly string[];
  /**
   * Records what a tool does, when the reviewer says so while approving a
   * call that was held because nothing classified it. Supplied by a caller
   * that has a policy file it is allowed to write; without it the prompt does
   * not ask. Returns the id of the rule it wrote.
   */
  readonly classify?: ((tool: string, effect: Effect) => string | Promise<string>) | undefined;
  /**
   * Turns an approval into a standing grant for calls like it, when the
   * reviewer asks for that in the prompt. Supplied by a caller that can bound
   * the grant and record it; without it the prompt does not offer. Returns
   * the id of the grant it made.
   */
  readonly remember?:
    | ((req: ApprovalRequest, ttlSeconds: number, approvalId: string) => string | Promise<string>)
    | undefined;
  /** Overridable for tests. */
  readonly now?: () => number;
}

/**
 * Runs the approval flow for a single call: reuse an existing grant, else ask
 * the host interactively, else park the request for out-of-band review.
 */
export class ApprovalBroker {
  private readonly config: ApprovalsConfig;
  private readonly store: ScopedApprovals;
  private readonly elicit: ElicitFn | undefined;
  private readonly redactKeys: readonly string[];
  private readonly classify: ApprovalBrokerOptions["classify"];
  private readonly remember: ApprovalBrokerOptions["remember"];
  private readonly now: () => number;

  constructor(options: ApprovalBrokerOptions) {
    this.config = options.config;
    this.store = options.store;
    this.elicit = options.elicit;
    this.redactKeys = options.redactKeys ?? [];
    this.classify = options.classify;
    this.remember = options.remember;
    this.now = options.now ?? Date.now;
  }

  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    const bindings = callBindings(req.tool, req.args);
    const binding = bindings.current;
    const now = this.now();

    // 1. A grant already issued for this exact call. Both framings are offered
    //    so an approval granted before this build was deployed still releases
    //    the retry it was granted for; only the current one is ever written.
    const cached = this.store.consume(bindings, this.config.single_use, now);
    if (cached) {
      return { granted: true, approvalId: cached.id, via: "cached" };
    }

    const base = {
      id: newApprovalId(),
      created_at: now,
      expires_at: now + this.config.ttl_seconds * 1000,
      tool: req.tool,
      effect: req.effect,
      binding_hash: binding,
      args_redacted: JSON.stringify(redactArgs(req.args, this.redactKeys)),
      reason: req.reason,
      actor: req.actor,
      session: req.session,
      ...(req.violations && req.violations.length > 0 ? { violations: req.violations } : {}),
      ...(req.heldArgs && req.heldArgs.length > 0 ? { held_args: req.heldArgs } : {}),
      ...(req.ruleId ? { rule_id: req.ruleId } : {}),
      ...(req.policyDigest ? { policy_digest: req.policyDigest } : {})
    };

    // 2. A standing grant covering this class of call. Recorded as an already
    // consumed approval so the exact arguments still appear in the history and
    // cannot be replayed through the binding-hash path above.
    const grant = this.store.consumeGrant(req.tool, req.effect, req.args, now, req.heldArgs);
    if (grant) {
      const row = this.store.insertGranted(base, `standing-grant:${grant.id}`, grant.reason, "used");
      return { granted: true, approvalId: row.id, via: "standing", grantId: grant.id };
    }

    if (this.config.mode === "deny") {
      return {
        granted: false,
        approvalId: null,
        reason: "policy requires approval for this call and approvals are disabled"
      };
    }

    // 2b. A person already said no to this exact call a moment ago. Asking
    //     again would put the same question back in front of them for every
    //     retry, and the AI would never learn it was refused.
    const refused = this.store.findRecentlyDenied(binding, now - DENY_REMEMBER_MS);
    if (refused) return personSaidNo(refused.id);

    // 3. Ask the host, when it can ask a human.
    if ((this.config.mode === "elicit" || this.config.mode === "both") && this.elicit) {
      /*
       * A call held only because nothing says what the tool does is the one
       * hold a reviewer can end for good, so the prompt offers to: one more
       * field, optional, asked only when there is somewhere to record the
       * answer.
       */
      const canClassify = req.ruleId === UNCLASSIFIED_RULE && this.classify !== undefined;
      /*
       * "And allow calls like this for a while." Offered for a read or a
       * write. Not for a tool nothing has classified, which has to be
       * classified first, and not for a destructive one, which stays in front
       * of a person every time.
       */
      const canRemember = this.remember !== undefined && (req.effect === "read" || req.effect === "write");
      try {
        const result = await this.elicit({
          message: renderPrompt(req, this.redactKeys, canClassify),
          requestedSchema: {
            type: "object",
            properties: {
              approve: {
                type: "boolean",
                title: "Approve this call?",
                description: `Allow ${req.tool} to run with exactly these arguments.`
              },
              ...(canClassify
                ? {
                    classify: {
                      type: "string",
                      title: "What does this tool do? (optional)",
                      description:
                        "Records it in policy, so the tool stops being treated as unknown. " +
                        "Calls to it will still ask.",
                      enum: ["read", "write", "destructive"]
                    }
                  }
                : {}),
              ...(canRemember
                ? {
                    remember: {
                      type: "string",
                      title: "Also allow calls like this one? (optional)",
                      description:
                        `Pre-approves ${req.tool} for the time chosen, for up to ${REMEMBER_DEFAULT_USES} calls, ` +
                        (req.violations && req.violations.length > 0
                          ? "inside the policy's bounds and no further past them than this call. "
                          : "inside whatever bounds policy sets on it. ") +
                        "You can take it back in the hardened-mcp console, under Pre-approvals.",
                      enum: Object.keys(REMEMBER_CHOICES)
                    }
                  }
                : {}),
              note: { type: "string", title: "Note", description: "Recorded in the audit log." }
            },
            required: ["approve"]
          }
        });

        if (result.action === "accept" && result.content?.["approve"] === true) {
          let note = typeof result.content["note"] === "string" ? result.content["note"] : "";
          const effect = EffectSchema.safeParse(result.content["classify"]);
          if (canClassify && effect.success) {
            try {
              const ruleId = await this.classify!(req.tool, effect.data);
              note = `${note}${note ? " " : ""}[classified as ${effect.data}: rule ${ruleId}]`;
            } catch (err) {
              // The reviewer said yes to this call. Failing to write a rule is
              // a separate problem and must not turn their yes into a no.
              note = `${note}${note ? " " : ""}[could not classify as ${effect.data}: ${(err as Error).message}]`;
            }
          }
          const ttl = REMEMBER_CHOICES[String(result.content["remember"])];
          if (canRemember && ttl !== undefined) {
            try {
              const grantId = await this.remember!(req, ttl, base.id);
              note = `${note}${note ? " " : ""}[remembered as ${grantId} for ${result.content["remember"]}]`;
            } catch (err) {
              // As with classifying: the yes to this call stands on its own.
              note = `${note}${note ? " " : ""}[could not remember: ${(err as Error).message}]`;
            }
          }
          // Recorded as already consumed: the grant exists for the audit trail,
          // not to be redeemed a second time.
          const row = this.store.insertGranted(base, "elicitation", note, this.config.single_use ? "used" : "granted");
          return { granted: true, approvalId: row.id, via: "elicit" };
        }
        if (result.action === "accept") {
          this.store.insertGranted(base, "elicitation", "explicitly declined by reviewer", "denied");
          return personSaidNo(base.id);
        }
        return {
          granted: false,
          approvalId: null,
          reason: result.action === "cancel" ? "the approval prompt was cancelled" : "the host declined to prompt"
        };
      } catch (err) {
        // The host advertised elicitation but could not deliver. Fall through to
        // the CLI path if it is available rather than failing open.
        if (this.config.mode === "elicit") {
          return {
            granted: false,
            approvalId: null,
            reason: `approval prompt failed: ${(err as Error).message}`
          };
        }
      }
    }

    if (this.config.mode === "elicit") {
      return {
        granted: false,
        approvalId: null,
        reason: "this call needs approval but the connected client does not support elicitation"
      };
    }

    // 4. Park it for out-of-band review -- once. An agent told "approval
    //    required" retries, and a second row for the same call is the same
    //    question asked twice: it clutters the reviewer's queue and lets a
    //    retry loop grow the database. The open request is handed back.
    const open = this.store.findPending(binding, now);
    const row = open ?? this.store.insertPending(base);

    // 5. Hold the call open for a little while, so a person who answers in
    //    the console straight away lets it run without the AI having to try
    //    again.
    if (this.config.wait_seconds > 0) {
      const decided = await this.waitForDecision(row.id, now + this.config.wait_seconds * 1000);
      if (decided === "granted") {
        const released = this.store.consume(bindings, this.config.single_use, this.now());
        if (released) return { granted: true, approvalId: released.id, via: "cli" };
      } else if (decided === "denied") {
        return personSaidNo(row.id);
      }
    }

    const minutes = Math.max(1, Math.round(this.config.ttl_seconds / 60));
    return {
      granted: false,
      approvalId: row.id,
      parked: open ? "existing" : "new",
      reason: `this ${req.effect ?? "unclassified"} call requires human approval`,
      instructions:
        `This request is waiting for the person to approve it. Tell them, in plain words, that it is waiting ` +
        `for them in the hardened-mcp console, under "Waiting for you", where they can approve it or say no. ` +
        `Once they have approved it, try this same call again with exactly the same arguments, within ` +
        `${minutes} minute${minutes === 1 ? "" : "s"}. Do not ask them to type any commands: nothing needs to be ` +
        `run in a terminal. (Request ${row.id}.)`
    };
  }

  /** Polls the store until the request is decided or `deadline` passes. */
  private async waitForDecision(id: string, deadline: number): Promise<"granted" | "denied" | null> {
    for (;;) {
      const state = this.store.get(id)?.state;
      if (state === "granted" || state === "used") return "granted";
      if (state === "denied") return "denied";
      if (state !== "pending") return null;
      const left = deadline - this.now();
      if (left <= 0) return null;
      await new Promise((r) => setTimeout(r, Math.min(WAIT_POLL_MS, left)));
    }
  }
}

/** How long a person's "no" to an exact call is remembered and told to the AI. */
export const DENY_REMEMBER_MS = 5 * 60 * 1000;

const WAIT_POLL_MS = 250;

function personSaidNo(approvalId: string): ApprovalOutcome {
  return {
    granted: false,
    approvalId,
    refusedByPerson: true,
    reason: "the person said no to this exact request",
    instructions:
      "The person looked at this exact request and said no. Do not try it again: for the next 5 minutes this " +
      "exact request is refused without asking them. Tell them it was not done, and ask what they would like " +
      "to do instead."
  };
}

function renderPrompt(req: ApprovalRequest, redactKeys: readonly string[] = [], canClassify = false): string {
  // The same key list the stored row is redacted with. The prompt leaves this
  // process for the MCP host, so it is the last place a value the operator
  // asked to keep out of the record should appear in full.
  const args = JSON.stringify(redactArgs(req.args, redactKeys), null, 2);
  const lines = [
    `Approve a ${req.effect ?? "unclassified"} operation?`,
    "",
    `Tool:   ${req.tool}`,
    req.target ? `Target: ${req.target}` : null,
    `Policy: ${req.reason}`,
    /*
     * The one hold that is nobody's decision -- it is the absence of one. A
     * reviewer approving these one at a time should be told that the asking
     * can be ended, and where. Said only for this rule, so every other prompt
     * is unchanged.
     */
    ...(req.ruleId === UNCLASSIFIED_RULE
      ? [
          "",
          "Nothing classifies this tool, so you are asked about every call to it.",
          canClassify
            ? "To settle that, say what it does below, or on the Tools page in the hardened-mcp console."
            : "To settle that, say what it does on the Tools page in the hardened-mcp console."
        ]
      : []),
    // Which bound was exceeded and by how much. The arguments below are
    // redacted and truncated, so for a call held by a bound this may be the
    // only place the reviewer sees the value the decision is actually about.
    ...(req.violations && req.violations.length > 0
      ? ["", "Outside these bounds:", ...req.violations.map((v) => `  - ${v}`)]
      : []),
    "",
    "Arguments:",
    args.length > 2000 ? `${args.slice(0, 2000)}\n…(truncated)` : args
  ];
  return lines.filter((l) => l !== null).join("\n");
}
