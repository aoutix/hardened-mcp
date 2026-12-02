import { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { expandPath, type AuthorizationServerConfig } from "./policy.js";
import { NotADatabase } from "./approvals.js";

/**
 * Storage for the gateway's own OAuth authorization server: the registered
 * apps, the sign-ins in progress, and the tokens a signed-in app holds.
 *
 * A library only: the HTTP endpoints that call it are in the gateway package
 * (gateway/src/authz). What this file promises is that each operation is one atomic
 * step against one SQLite file, so that several gateway processes sharing the
 * file cannot, between them, redeem one code twice, take more wrong guesses
 * than a sign-in allows, or rotate one refresh token into two live families.
 *
 * **No secret is stored as itself.** Every token, code, cookie and client
 * secret is minted here, returned to the caller once, and kept only as its
 * SHA-256 (hex). A copy of this database lets nobody sign in. (A connect code
 * is shorter than the rest, 65 bits; it is also single-use and dead within ten
 * minutes, which is what protects it.)
 *
 * The file is separate from the approvals database and has its own schema
 * version in `PRAGMA user_version`, so neither one's migrations can strand the
 * other's.
 *
 * **What this store does not do: per-caller rate limits.** The caps below
 * (unused registered apps, open sign-in pages) stop the disk filling up, but an
 * anonymous caller who reaches a cap locks out everyone else until the stale
 * rows age out. Limiting how fast one address may register or open sign-ins
 * belongs in the web layer, which sees the caller's address; this store never
 * does.
 */

// ---------------------------------------------------------------------------
// Lifetimes and limits that are not settings
// ---------------------------------------------------------------------------

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long a connect code can be typed in. */
export const CONNECT_CODE_TTL_MS = 10 * MINUTE_MS;
/** How long a sign-in page stays usable. */
export const AUTH_TX_TTL_MS = 10 * MINUTE_MS;
/** Connect codes one sign-in page may be given, right or wrong, before it is locked. */
export const AUTH_TX_MAX_ATTEMPTS = 5;
/** How long an authorization code can be exchanged for tokens. */
export const AUTH_CODE_TTL_MS = 60_000;
/**
 * How long a spent or expired authorization code is kept, so that a replay of
 * it is still recognised as a replay (and revokes what it produced) rather
 * than reported as an unknown code.
 */
export const AUTH_CODE_RETENTION_MS = DAY_MS;
/** A self-registered app that has not finished a sign-in within this is removed. */
export const DCR_UNUSED_TTL_MS = DAY_MS;
/** A metadata-document app unused for this long, with no live connection, is removed. */
export const CIMD_UNUSED_TTL_MS = 30 * DAY_MS;
/** Revoked and expired tokens and connections are kept this long, then deleted. */
export const OAUTH_GC_GRACE_MS = 7 * DAY_MS;
/** `last_used_at` on a connection is written at most this often by token checks. */
export const LAST_USED_WRITE_INTERVAL_MS = MINUTE_MS;
/** `maybeGc` runs a collection at most this often per store. */
export const OAUTH_GC_INTERVAL_MS = 10 * MINUTE_MS;
/**
 * How long one `maybeGc` may spend deleting, in wall-clock ms. It runs inside
 * a request, so a large backlog is worked off a slice at a time, one slice per
 * interval, rather than all at once in front of someone's sign-in.
 */
export const OAUTH_GC_BUDGET_MS = 50;
/** Rows one garbage-collection transaction deletes at most, so the write lock is held briefly. */
export const OAUTH_GC_BATCH = 500;

/** Size limits on what a caller hands in. Over a limit, the request is refused. */
export const OAUTH_LIMITS = {
  state: 512,
  uri: 2048,
  /** All scopes together, space-separated. */
  scopes: 1024,
  /** A client's metadata, as JSON, in bytes. */
  metadata_bytes: 16 * 1024,
  redirect_uris: 20
} as const;

const BUSY_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export const ACCESS_TOKEN_PREFIX = "hmcp_at_";
export const REFRESH_TOKEN_PREFIX = "hmcp_rt_";
export const AUTH_CODE_PREFIX = "hmcp_ac_";
export const CLIENT_SECRET_PREFIX = "hmcp_cs_";

/** SHA-256 of a secret, as lower-case hex. The only form a secret is stored in. */
export function hashOAuthSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 256 random bits, base64url without padding (43 characters). */
function random256(): string {
  return randomBytes(32).toString("base64url");
}

/** Crockford base32: no I, L, O or U, so nothing typed can be read two ways. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CONNECT_CODE_LENGTH = 13;

/** A new connect code: thirteen Crockford base32 characters (65 bits). */
function newConnectCode(): string {
  // 32 divides 256, so taking the low five bits of each byte is uniform.
  const bytes = randomBytes(CONNECT_CODE_LENGTH);
  let out = "";
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

/** How a connect code is shown to a person: ABCDE-FGHJK-MNP. */
export function formatConnectCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5, 10)}-${code.slice(10)}`;
}

/**
 * A connect code as typed, put into the one form that is hashed, or undefined
 * if it cannot be a connect code.
 *
 * Case does not matter, hyphens and spaces are ignored, and the letters people
 * confuse with digits read as those digits (O as 0; I and L as 1), as Crockford
 * base32 specifies.
 */
export function normalizeConnectCode(typed: string): string | undefined {
  const cleaned = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== CONNECT_CODE_LENGTH) return undefined;
  for (const ch of cleaned) if (!CROCKFORD.includes(ch)) return undefined;
  return cleaned;
}

/** RFC 7636: 43 to 128 characters from the unreserved set. */
const VERIFIER_FORMAT = /^[A-Za-z0-9._~-]{43,128}$/;
/** An S256 challenge is the base64url of a SHA-256: exactly 43 characters. */
const S256_CHALLENGE_FORMAT = /^[A-Za-z0-9_-]{43}$/;
/** RFC 6749 section 3.3: a scope is printable ASCII without space, `"` or `\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/** The S256 challenge for a verifier. Exported for tests and for the HTTP layer's own checks. */
export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function equalConstantTime(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

function newId(prefix: string, bytes: number): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

function scopesToText(scopes: readonly string[]): string {
  return [...new Set(scopes)].join(" ");
}

function scopesFromText(text: unknown): string[] {
  return typeof text === "string" && text !== "" ? text.split(" ") : [];
}

/**
 * The default redirect check: exact string match against what the app
 * registered (RFC 9700 section 2.1). Nothing is normalised, no prefix or
 * port is ignored.
 */
export function exactRedirectUriMatch(registered: readonly string[], presented: string): boolean {
  return registered.includes(presented);
}

// ---------------------------------------------------------------------------
// Schema and migrations
// ---------------------------------------------------------------------------

const SCHEMA_V1 = `
CREATE TABLE oauth_clients (
  client_id     TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('dcr', 'cimd')),
  metadata      TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  auth_method   TEXT NOT NULL,
  secret_hash   TEXT,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX oauth_clients_unused ON oauth_clients (kind, last_used_at, created_at);

CREATE TABLE oauth_connect_codes (
  hash       TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  tenant     TEXT NOT NULL,
  actor      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  attempts   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX oauth_connect_codes_expiry ON oauth_connect_codes (expires_at);

CREATE TABLE oauth_auth_tx (
  id                 TEXT PRIMARY KEY,
  client_id          TEXT NOT NULL,
  redirect_uri       TEXT NOT NULL,
  state              TEXT,
  code_challenge     TEXT NOT NULL,
  resource           TEXT NOT NULL,
  scopes             TEXT NOT NULL,
  cookie_secret_hash TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL,
  attempts           INTEGER NOT NULL DEFAULT 0,
  decided_at         INTEGER
);
CREATE INDEX oauth_auth_tx_expiry ON oauth_auth_tx (expires_at);
CREATE INDEX oauth_auth_tx_client ON oauth_auth_tx (client_id, expires_at);

CREATE TABLE oauth_connections (
  id                  TEXT PRIMARY KEY,
  tenant              TEXT NOT NULL,
  actor               TEXT NOT NULL,
  label               TEXT NOT NULL,
  client_id           TEXT NOT NULL,
  scopes              TEXT NOT NULL,
  resource            TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  last_used_at        INTEGER,
  revoked_at          INTEGER,
  revoked_reason      TEXT,
  absolute_expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_connections_live ON oauth_connections (revoked_at, created_at);
CREATE INDEX oauth_connections_client ON oauth_connections (client_id);

CREATE TABLE oauth_codes (
  hash           TEXT PRIMARY KEY,
  connection_id  TEXT NOT NULL,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT NOT NULL,
  scopes         TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER
);
CREATE INDEX oauth_codes_expiry ON oauth_codes (expires_at);
CREATE INDEX oauth_codes_connection ON oauth_codes (connection_id);
CREATE INDEX oauth_codes_client ON oauth_codes (client_id, expires_at);

CREATE TABLE oauth_tokens (
  hash          TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  connection_id TEXT NOT NULL,
  client_id     TEXT NOT NULL,
  resource      TEXT NOT NULL,
  scopes        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  revoked_at    INTEGER,
  replaced_by   TEXT
);
CREATE INDEX oauth_tokens_connection ON oauth_tokens (connection_id);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens (expires_at);
`;

interface OAuthMigration {
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

/**
 * Append-only once released: index + 1 is the version a step produces. This
 * counter is this file's own and has nothing to do with the approvals
 * database's.
 */
const OAUTH_MIGRATIONS: readonly OAuthMigration[] = [
  { name: "create the authorization server's tables", up: (db) => db.exec(SCHEMA_V1) },
  {
    // Who opened each sign-in page, as the web layer counts callers, so one caller's open pages can be capped.
    name: "record the caller that opened each sign-in page",
    up: (db) =>
      db.exec(`
        ALTER TABLE oauth_auth_tx ADD COLUMN rate_key TEXT;
        CREATE INDEX oauth_auth_tx_rate_key ON oauth_auth_tx (rate_key, expires_at);
      `)
  }
];

export const OAUTH_STORE_SCHEMA_VERSION = OAUTH_MIGRATIONS.length;

function userVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
    (r) => r.name
  );
}

function isNotADatabase(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return (
    (typeof e.code === "string" && e.code.includes("SQLITE_NOTADB")) ||
    (typeof e.message === "string" && /not a database|file is encrypted/i.test(e.message))
  );
}

function notADatabase(path: string): NotADatabase {
  return new NotADatabase(`${path} is not a SQLite database. Nothing was changed. Check authorization_server.store_path.`);
}

/**
 * Refuses a file that is some other database. Run before anything writes to
 * it, the switch to WAL included.
 *
 *   - Version 0 with tables already in it: someone else's database, or the
 *     approvals file from before it was versioned.
 *   - A version with none of our tables: most likely the approvals file, given
 *     a wrong store_path. Creating our tables in it would quietly fork the two.
 *   - A version newer than this build: written by a newer hardened-mcp.
 */
function checkIdentity(db: DatabaseSync, path: string): void {
  let current: number;
  let tables: string[];
  try {
    current = userVersion(db);
    tables = tableNames(db);
  } catch (err) {
    if (isNotADatabase(err)) throw notADatabase(path);
    throw err;
  }
  const foreign = () =>
    new Error(
      `${path} is a different database (schema version ${current}), not the sign-in store. ` +
        `Point authorization_server.store_path at its own file, such as ~/.hmcp/oauth-server.sqlite.`
    );
  if (current === 0 && tables.length > 0) throw foreign();
  if (current > 0 && !tables.includes("oauth_tokens")) throw foreign();
  if (current > OAUTH_STORE_SCHEMA_VERSION) {
    throw new Error(
      `sign-in database ${path} is at schema version ${current}, but this build only understands ` +
        `${OAUTH_STORE_SCHEMA_VERSION}. It was written by a newer hardened-mcp; upgrade this one.`
    );
  }
}

/**
 * Brings the file to the latest version, one step per transaction, each taken
 * with BEGIN IMMEDIATE and the version re-read under the lock, so two
 * processes opening a new file at once apply each step once.
 */
function migrateOAuthStore(db: DatabaseSync): void {
  for (let version = userVersion(db); version < OAUTH_STORE_SCHEMA_VERSION; version++) {
    const step = OAUTH_MIGRATIONS[version]!;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (userVersion(db) !== version) {
        db.exec("ROLLBACK");
        continue;
      }
      step.up(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`sign-in database migration ${version + 1} ("${step.name}") failed: ${(err as Error).message}`);
    }
  }
}

function journalMode(db: DatabaseSync): string {
  try {
    const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined;
    return String(row?.journal_mode ?? "").toLowerCase();
  } catch {
    return "";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * WAL, with the same care as the approvals store: skip when already WAL,
 * retry while another process holds the file (a busy timeout does not cover
 * the conversion), and stop at once on a file that is not a database.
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
      if (isNotADatabase(lastError)) throw notADatabase(path);
      if (journalMode(db) === "wal") return;
      if (Date.now() >= deadline) break;
      sleepSync(25);
    }
  }
  throw new Error(
    `could not put the sign-in database at ${path} into WAL mode within ${budgetMs}ms: ` +
      `${lastError?.message ?? "unknown error"}. Another process is holding it.`
  );
}

/**
 * The file must be a plain file (not a symbolic link), owned by this user, and
 * neither readable nor writable by anyone else. It holds what lets an app act
 * as a person, so a file someone else could read or swap is refused rather
 * than used. Ownership and mode are not checked where the platform has no
 * POSIX owners (Windows).
 */
function checkStoreFile(path: string): Stats {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    throw new Error(`${path} is a symbolic link. The sign-in store must be a plain file; point store_path at the real file.`);
  }
  if (!st.isFile()) throw new Error(`${path} is not a plain file.`);
  if (typeof process.getuid === "function") {
    if (st.uid !== process.getuid()) {
      throw new Error(`${path} is not owned by the user running the gateway (owner uid ${st.uid}). Refusing to use it.`);
    }
    if ((st.mode & 0o066) !== 0) {
      throw new Error(
        `${path} can be read or written by other users (mode ${(st.mode & 0o777).toString(8)}). ` +
          `Run: chmod 600 ${path}`
      );
    }
  }
  return st;
}

/**
 * The folder holding the store must be this user's and writable by nobody
 * else. Whoever can write to the folder can rename the file away and put
 * their own in its place between two opens, which no check on the file itself
 * can see. Not checked where the platform has no POSIX owners (Windows).
 */
function checkStoreFolder(dir: string): void {
  if (typeof process.getuid !== "function") return;
  // Every folder above it first, then the folder itself, which is stricter.
  checkStoreAncestors(dir);
  checkOwnFolder(dir);
}

/**
 * Every folder above the store's folder up to `/`, on its real path (so a
 * symbolic link anywhere in the path is judged by where it leads), must be
 * owned by root or by this user, and must not be writable by group or others
 * unless it is root's and has the sticky bit set, as /tmp does. Whoever can
 * write to any of them can rename a folder below it away and put their own in
 * its place. This is the rule OpenSSH's StrictModes applies to a key file's
 * folders.
 *
 * The folders that do not exist yet are skipped: they are about to be created
 * by this user, private to them. Run before anything is created.
 */
function checkStoreAncestors(dir: string): void {
  const uid = process.getuid!();
  let at: string;
  if (existsSync(dir)) {
    // The folder itself has its own, stricter check; start at its real parent.
    const real = realpathSync(dir);
    if (dirname(real) === real) return;
    at = dirname(real);
  } else {
    let existing = dirname(dir);
    while (!existsSync(existing)) {
      const up = dirname(existing);
      if (up === existing) return;
      existing = up;
    }
    at = realpathSync(existing);
  }
  for (;;) {
    const st = statSync(at);
    if (st.uid !== uid && st.uid !== 0) {
      throw new Error(
        `${at}, a folder above the sign-in store, belongs to another user (uid ${st.uid}), who could replace ` +
          `what is below it. Point authorization_server.store_path at a folder only you and root control.`
      );
    }
    const sharedWritable = (st.mode & 0o022) !== 0;
    const rootSticky = st.uid === 0 && (st.mode & 0o1000) !== 0;
    if (sharedWritable && !rootSticky) {
      throw new Error(
        `${at}, a folder above the sign-in store, can be written by other users ` +
          `(mode ${(st.mode & 0o7777).toString(8)}), who could replace what is below it. ` +
          `Run: chmod go-w ${at}, or point authorization_server.store_path somewhere else.`
      );
    }
    const up = dirname(at);
    if (up === at) return;
    at = up;
  }
}

/** The store's own folder: this user's, and writable by nobody else. */
function checkOwnFolder(dir: string): void {
  if (typeof process.getuid !== "function") return;
  const st = statSync(dir);
  if (st.uid !== process.getuid()) {
    throw new Error(
      `${dir}, the folder holding the sign-in store, is not owned by the user running the gateway ` +
        `(owner uid ${st.uid}). Point authorization_server.store_path at a file in a folder of your own.`
    );
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(
      `${dir}, the folder holding the sign-in store, can be written by other users ` +
        `(mode ${(st.mode & 0o777).toString(8)}), who could swap the file. Run: chmod 700 ${dir}`
    );
  }
}

function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  return (
    (typeof e.code === "string" && e.code.includes("SQLITE_BUSY")) ||
    e.errcode === 5 ||
    (typeof e.message === "string" && /database is locked|SQLITE_BUSY/i.test(e.message))
  );
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The settings this store reads. `fromConfig` takes the first four from the policy block. */
export interface OAuthStoreSettings {
  readonly access_token_seconds: number;
  readonly refresh_idle_days: number;
  readonly connection_max_days: number;
  /** Self-registered apps that have never finished a sign-in, kept at most. */
  readonly max_unused_clients: number;
  /** Sign-in pages open at once (unexpired and undecided), at most. */
  readonly max_open_sign_ins: number;
  /**
   * Of those, at most this many opened by one caller (one `rate_key`), so a
   * single caller cannot take every slot and lock everyone else out.
   */
  readonly max_open_sign_ins_per_key: number;
}

export const DEFAULT_OAUTH_STORE_SETTINGS: OAuthStoreSettings = {
  access_token_seconds: 3600,
  refresh_idle_days: 30,
  connection_max_days: 90,
  max_unused_clients: 500,
  max_open_sign_ins: 1000,
  max_open_sign_ins_per_key: 10
};

/**
 * Decides whether a redirect address an app presents is one it registered.
 * The default is `exactRedirectUriMatch`. The HTTP layer may pass its own to
 * allow any port on a loopback address (RFC 8252 section 7.3) when
 * `allow_loopback_redirects` is on; nothing here does that by itself.
 */
export type RedirectUriMatcher = (registered: readonly string[], presented: string) => boolean;

export interface OAuthStoreOptions {
  readonly settings?: Partial<OAuthStoreSettings>;
  /** The clock, in epoch milliseconds. Injectable so tests can move time. */
  readonly now?: () => number;
  /** Resolves a relative store path. */
  readonly cwd?: string;
  /** How long to wait for another process holding the file, in ms. */
  readonly busyTimeoutMs?: number;
  readonly redirectUriMatcher?: RedirectUriMatcher;
  /**
   * Whether the busy paths run `maybeGc` (default true). Off, collection
   * happens only when `gc` is called -- for a process that schedules it
   * itself, or a test that needs an operation to start with its own
   * transaction rather than with housekeeping.
   */
  readonly autoGc?: boolean;
  /** How long one `maybeGc` may spend deleting, in ms (default `OAUTH_GC_BUDGET_MS`). */
  readonly gcBudgetMs?: number;
}

export type OAuthClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

export interface OAuthClient {
  readonly client_id: string;
  readonly kind: "dcr" | "cimd";
  readonly metadata: Record<string, unknown>;
  readonly redirect_uris: string[];
  readonly auth_method: OAuthClientAuthMethod;
  /** Whether a secret was issued. The secret itself is never readable. */
  readonly has_secret: boolean;
  readonly created_at: number;
  readonly last_used_at: number | null;
}

export type OAuthRegisterClientInput =
  | {
      readonly kind: "dcr";
      readonly metadata: Record<string, unknown>;
      readonly redirect_uris: readonly string[];
      readonly auth_method: OAuthClientAuthMethod;
    }
  | {
      /** Client ID metadata document: the client is named by the https URL it serves. */
      readonly kind: "cimd";
      readonly client_id: string;
      readonly metadata: Record<string, unknown>;
      readonly redirect_uris: readonly string[];
      readonly auth_method: "none";
    };

export type OAuthRegisterClientResult =
  | { readonly ok: true; readonly client: OAuthClient; readonly client_secret?: string }
  | {
      readonly ok: false;
      readonly reason: "too_many_unused_clients" | "too_large" | "invalid_client_id" | "client_id_taken";
    };

export interface OAuthConnectIdentity {
  readonly label: string;
  readonly tenant: string;
  readonly actor: string;
}

export interface OAuthIssuedConnectCode {
  /** As shown to a person, e.g. ABCDE-FGHJK-MNP. Returned once; only its hash is kept. */
  readonly code: string;
  readonly expires_at: number;
}

export interface OAuthCreateAuthTxInput {
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly state?: string | null;
  readonly code_challenge: string;
  /** Only "S256" is accepted. Absent or "plain" is refused. */
  readonly code_challenge_method: string | undefined;
  readonly resource: string;
  readonly scopes: readonly string[];
  /**
   * Who is asking, as the web layer counts callers (an address, or an IPv6
   * /64). Pages open under one key are capped at `max_open_sign_ins_per_key`.
   * Absent, the page counts only against the overall cap.
   */
  readonly rate_key?: string | undefined;
}

export type OAuthCreateAuthTxResult =
  | {
      readonly ok: true;
      readonly id: string;
      /** For a cookie on the person's browser, binding the page to it. Returned once. */
      readonly cookie_secret: string;
      readonly expires_at: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "unknown_client"
        | "redirect_uri_not_registered"
        | "pkce_method"
        | "pkce_challenge"
        | "too_large"
        | "invalid_scope"
        | "too_many_sign_ins"
        | "too_many_sign_ins_from_caller";
    };

export interface OAuthAuthTx {
  readonly id: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly state: string | null;
  readonly code_challenge: string;
  readonly resource: string;
  readonly scopes: string[];
  readonly created_at: number;
  readonly expires_at: number;
  readonly attempts: number;
  readonly decided_at: number | null;
}

export type OAuthAuthTxFailure = "unknown" | "expired" | "cookie_mismatch" | "too_many_attempts" | "decided";

export type OAuthAuthTxResult =
  | { readonly ok: true; readonly tx: OAuthAuthTx }
  | { readonly ok: false; readonly reason: OAuthAuthTxFailure };

export interface OAuthCompleteSignInInput {
  readonly txId: string;
  readonly cookieSecret: string;
  /** The connect code as the person typed it. */
  readonly connectCode: string;
}

/** Why a typed connect code did not work. Shown to the person, so they know to ask for a new one. */
export type OAuthConnectCodeProblem = "malformed" | "unknown" | "expired" | "used";

export type OAuthCompleteSignInResult =
  | {
      readonly ok: true;
      /** The authorization code, for the redirect. Returned once. */
      readonly code: string;
      readonly redirect_uri: string;
      readonly state: string | null;
      readonly connection_id: string;
      /** The connection just started: who it is for, as the connect code named them. */
      readonly connection: OAuthConnection;
    }
  | { readonly ok: false; readonly reason: OAuthAuthTxFailure | "unknown_client" | "redirect_uri_not_registered" }
  | {
      readonly ok: false;
      readonly reason: "wrong_code";
      readonly problem: OAuthConnectCodeProblem;
      /** Tries this sign-in page has left; 0 means it is now locked. */
      readonly attempts_left: number;
    };

export interface OAuthExchangeInput {
  readonly code: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly code_verifier: string | undefined;
  /**
   * The resource (RFC 8707). If given, must equal the one the code was issued
   * for. Absent, the code's own resource is used: RFC 8707 lets a client name
   * it at the authorization request and leave it out here.
   */
  readonly resource: string | undefined;
}

/** A connection as the console sees it. Never carries a hash. */
export interface OAuthConnection {
  readonly id: string;
  readonly tenant: string;
  readonly actor: string;
  readonly label: string;
  readonly client_id: string;
  readonly scopes: string[];
  readonly resource: string;
  readonly created_at: number;
  readonly last_used_at: number | null;
  readonly revoked_at: number | null;
  readonly revoked_reason: string | null;
  readonly absolute_expires_at: number;
}

export interface OAuthTokenGrant {
  readonly access_token: string;
  /**
   * Absent when the app did not register for the `refresh_token` grant
   * (its metadata's `grant_types`). Metadata with no `grant_types` at all
   * counts as both grants.
   */
  readonly refresh_token?: string;
  readonly token_type: "Bearer";
  /** Seconds the access token is good for. */
  readonly expires_in: number;
  readonly scopes: string[];
  readonly connection: OAuthConnection;
}

export type OAuthExchangeFailure =
  | "verifier_format"
  | "unknown_code"
  | "code_reused"
  | "expired"
  | "client_mismatch"
  | "unknown_client"
  | "redirect_uri_mismatch"
  | "resource_mismatch"
  | "pkce_mismatch"
  | "revoked";

export type OAuthExchangeResult =
  | ({ readonly ok: true } & OAuthTokenGrant)
  | { readonly ok: false; readonly reason: Exclude<OAuthExchangeFailure, "code_reused"> }
  | {
      readonly ok: false;
      readonly reason: "code_reused";
      /** True when this replay revoked the connection; false when it was already revoked. */
      readonly revoked_now: boolean;
    };

export interface OAuthRefreshInput {
  readonly refresh_token: string;
  readonly client_id: string;
  /** If given, must equal the resource the connection was granted for. */
  readonly resource?: string | undefined;
  /**
   * If given, the scopes the new access token carries: each must be one the
   * connection was granted, or the request is refused (`invalid_scope`)
   * without spending the token. The new refresh token keeps the whole grant,
   * as RFC 6749 section 6 asks. Absent, the access token gets the whole grant.
   */
  readonly scopes?: readonly string[] | undefined;
}

export type OAuthRefreshFailure =
  | "unknown"
  | "client_mismatch"
  | "unknown_client"
  | "revoked"
  | "refresh_reuse"
  | "expired"
  | "resource_mismatch"
  | "invalid_scope";

export type OAuthRefreshResult =
  | ({ readonly ok: true } & OAuthTokenGrant)
  | { readonly ok: false; readonly reason: Exclude<OAuthRefreshFailure, "refresh_reuse"> }
  | {
      readonly ok: false;
      readonly reason: "refresh_reuse";
      /** True when this replay revoked the connection; false when it was already revoked. */
      readonly revoked_now: boolean;
    };

export type OAuthVerifyFailure = "unknown" | "expired" | "revoked" | "wrong_resource";

export type OAuthVerifyResult =
  | {
      readonly ok: true;
      readonly tenant: string;
      readonly actor: string;
      /** The name the connection was given when its connect code was made. */
      readonly label: string;
      readonly scopes: string[];
      readonly connectionId: string;
      readonly clientId: string;
      readonly expiresAt: number;
    }
  | { readonly ok: false; readonly reason: OAuthVerifyFailure };

/** What `revokeToken` revoked, for the gateway's audit record. */
export interface OAuthRevokeResult {
  /** `connection` for a refresh token (the whole grant), `access_token` for one access token. */
  readonly revoked: "connection" | "access_token";
  readonly connection: OAuthConnection;
}

export interface OAuthGcResult {
  readonly connect_codes: number;
  readonly auth_tx: number;
  readonly codes: number;
  readonly tokens: number;
  readonly connections: number;
  readonly clients: number;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function toConnection(row: Row): OAuthConnection {
  return {
    id: row["id"] as string,
    tenant: row["tenant"] as string,
    actor: row["actor"] as string,
    label: row["label"] as string,
    client_id: row["client_id"] as string,
    scopes: scopesFromText(row["scopes"]),
    resource: row["resource"] as string,
    created_at: Number(row["created_at"]),
    last_used_at: row["last_used_at"] == null ? null : Number(row["last_used_at"]),
    revoked_at: row["revoked_at"] == null ? null : Number(row["revoked_at"]),
    revoked_reason: (row["revoked_reason"] as string | null) ?? null,
    absolute_expires_at: Number(row["absolute_expires_at"])
  };
}

function toClient(row: Row): OAuthClient {
  const parse = (text: unknown, fallback: unknown) => {
    try {
      return JSON.parse(String(text)) as unknown;
    } catch {
      return fallback;
    }
  };
  const metadata = parse(row["metadata"], {});
  const uris = parse(row["redirect_uris"], []);
  return {
    client_id: row["client_id"] as string,
    kind: row["kind"] as "dcr" | "cimd",
    metadata:
      metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {},
    redirect_uris: Array.isArray(uris) ? uris.filter((u): u is string => typeof u === "string") : [],
    auth_method: row["auth_method"] as OAuthClientAuthMethod,
    has_secret: row["secret_hash"] != null,
    created_at: Number(row["created_at"]),
    last_used_at: row["last_used_at"] == null ? null : Number(row["last_used_at"])
  };
}

function toAuthTx(row: Row): OAuthAuthTx {
  return {
    id: row["id"] as string,
    client_id: row["client_id"] as string,
    redirect_uri: row["redirect_uri"] as string,
    state: (row["state"] as string | null) ?? null,
    code_challenge: row["code_challenge"] as string,
    resource: row["resource"] as string,
    scopes: scopesFromText(row["scopes"]),
    created_at: Number(row["created_at"]),
    expires_at: Number(row["expires_at"]),
    attempts: Number(row["attempts"]),
    decided_at: row["decided_at"] == null ? null : Number(row["decided_at"])
  };
}

/**
 * Whether an app may hold a refresh token: its metadata's `grant_types`
 * includes `refresh_token`, or names no grant types at all.
 */
function registeredForRefresh(metadataText: unknown): boolean {
  try {
    const grants = (JSON.parse(String(metadataText)) as { grant_types?: unknown }).grant_types;
    return !Array.isArray(grants) || grants.includes("refresh_token");
  } catch {
    return true;
  }
}

/** True when a client's registration is within the size limits. */
function clientWithinLimits(metadata: Record<string, unknown>, redirect_uris: readonly string[]): boolean {
  if (Buffer.byteLength(JSON.stringify(metadata), "utf8") > OAUTH_LIMITS.metadata_bytes) return false;
  if (redirect_uris.length > OAUTH_LIMITS.redirect_uris) return false;
  return redirect_uris.every((u) => typeof u === "string" && u.length <= OAUTH_LIMITS.uri);
}

/** SQL: this client has a code or a sign-in page still in use. GC must not remove it. */
const CLIENT_IN_USE = `
  EXISTS (SELECT 1 FROM oauth_codes WHERE client_id = oauth_clients.client_id AND expires_at > :now)
  OR EXISTS (SELECT 1 FROM oauth_auth_tx WHERE client_id = oauth_clients.client_id AND expires_at > :now)`;

export class OAuthStore {
  private readonly db: DatabaseSync;
  readonly path: string;
  readonly settings: OAuthStoreSettings;
  private readonly now: () => number;
  private readonly busyTimeoutMs: number;
  private readonly redirectMatches: RedirectUriMatcher;
  /** When this process last wrote `last_used_at` for each connection, to throttle the write. */
  private readonly lastUsedWritten = new Map<string, number>();
  /** When this store last ran a collection, for `maybeGc`. */
  private lastGcAt = -Infinity;
  private readonly autoGc: boolean;
  private readonly gcBudgetMs: number;
  /** While `maybeGc` runs: the `performance.now()` after which it stops deleting. */
  #gcDeadline: number | undefined;

  /** Opens the store a policy's `authorization_server` block describes. */
  static fromConfig(
    config: Pick<
      AuthorizationServerConfig,
      | "store_path"
      | "access_token_seconds"
      | "refresh_idle_days"
      | "connection_max_days"
      | "dcr"
      | "max_open_sign_ins_per_ip"
    >,
    options: Omit<OAuthStoreOptions, "settings"> = {}
  ): OAuthStore {
    return new OAuthStore(config.store_path, {
      ...options,
      settings: {
        access_token_seconds: config.access_token_seconds,
        refresh_idle_days: config.refresh_idle_days,
        connection_max_days: config.connection_max_days,
        max_unused_clients: config.dcr.max_unused_clients,
        max_open_sign_ins_per_key: config.max_open_sign_ins_per_ip
      }
    });
  }

  constructor(path: string, options: OAuthStoreOptions = {}) {
    this.settings = { ...DEFAULT_OAUTH_STORE_SETTINGS, ...options.settings };
    this.now = options.now ?? Date.now;
    this.busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
    this.redirectMatches = options.redirectUriMatcher ?? exactRedirectUriMatch;
    this.autoGc = options.autoGc ?? true;
    this.gcBudgetMs = options.gcBudgetMs ?? OAUTH_GC_BUDGET_MS;
    this.path = path === ":memory:" ? path : expandPath(path, options.cwd ?? process.cwd());
    const onDisk = this.path !== ":memory:";

    let before: Stats | undefined;
    if (onDisk) {
      // Before anything is created: every folder above the store must be safe.
      if (typeof process.getuid === "function") checkStoreAncestors(dirname(this.path));
      // The folder is private to its owner when this creates it.
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      checkStoreFolder(dirname(this.path));
      /*
       * Created with mode 0600 before SQLite opens it, so there is no moment
       * at which the file exists with the umask's wider mode. O_EXCL does not
       * follow a symbolic link, so a dangling link fails here as EEXIST and is
       * then refused by the check below.
       */
      if (!existsSync(this.path)) {
        try {
          closeSync(openSync(this.path, "wx", 0o600));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      before = checkStoreFile(this.path);
    }
    this.db = new DatabaseSync(this.path);
    try {
      if (before) {
        // The same file SQLite opened: not swapped between the check and the open.
        const after = checkStoreFile(this.path);
        if (after.ino !== before.ino || after.dev !== before.dev) {
          throw new Error(`${this.path} changed while it was being opened. Refusing to use it.`);
        }
      }
      // Before anything that can take a lock, so it applies to all of it.
      this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
      // Every refusal before the first write, the switch to WAL included.
      checkIdentity(this.db, this.path);
      if (onDisk) enableWal(this.db, this.path, this.busyTimeoutMs);
      migrateOAuthStore(this.db);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private get accessMs(): number {
    return this.settings.access_token_seconds * 1000;
  }
  private get idleMs(): number {
    return this.settings.refresh_idle_days * DAY_MS;
  }
  private get maxMs(): number {
    return this.settings.connection_max_days * DAY_MS;
  }

  /**
   * Runs `fn` holding the write lock from the first statement. Every
   * read-then-write below goes through here: a deferred transaction would read
   * a snapshot, and a second process could change the row between that read
   * and the write.
   */
  private immediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* the failure already ended the transaction */
      }
      throw err;
    }
  }

  // --- connect codes -------------------------------------------------------

  /** Mints a single-use connect code for one person. The plain code is returned once. */
  issueConnectCode(identity: OAuthConnectIdentity): OAuthIssuedConnectCode {
    const now = this.now();
    const expires_at = now + CONNECT_CODE_TTL_MS;
    for (let attempt = 0; ; attempt++) {
      const code = newConnectCode();
      try {
        this.db
          .prepare(
            `INSERT INTO oauth_connect_codes (hash, label, tenant, actor, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(hashOAuthSecret(code), identity.label, identity.tenant, identity.actor, now, expires_at);
        return { code: formatConnectCode(code), expires_at };
      } catch (err) {
        // A collision among 2^65 codes; draw again rather than fail.
        if (attempt < 3 && /UNIQUE|PRIMARY KEY/i.test((err as Error).message)) continue;
        throw err;
      }
    }
  }

  /**
   * Spends a connect code, inside the caller's transaction. A code that
   * matches a row has its `attempts` counted whether or not it succeeds.
   */
  private redeemConnectCodeIn(
    normalized: string | undefined,
    now: number
  ): ({ ok: true } & OAuthConnectIdentity) | { ok: false; problem: OAuthConnectCodeProblem } {
    if (normalized === undefined) return { ok: false, problem: "malformed" };
    const hash = hashOAuthSecret(normalized);
    const row = this.db.prepare("SELECT * FROM oauth_connect_codes WHERE hash = ?").get(hash) as Row | undefined;
    if (!row) return { ok: false, problem: "unknown" };
    this.db.prepare("UPDATE oauth_connect_codes SET attempts = attempts + 1 WHERE hash = ?").run(hash);
    if (row["used_at"] != null) return { ok: false, problem: "used" };
    if (now >= Number(row["expires_at"])) return { ok: false, problem: "expired" };
    this.db.prepare("UPDATE oauth_connect_codes SET used_at = ? WHERE hash = ?").run(now, hash);
    return { ok: true, label: row["label"] as string, tenant: row["tenant"] as string, actor: row["actor"] as string };
  }

  // --- clients -------------------------------------------------------------

  /**
   * Records an app. A self-registered (`dcr`) app gets a fresh random
   * `client_id`, and a secret if its method needs one (returned once). A
   * `cimd` app is named by its https metadata URL; registering it again
   * refreshes what is stored and keeps its history. A `cimd` registration can
   * never overwrite a self-registered app.
   *
   * Self-registered apps that have not finished a sign-in are capped: stale
   * ones (over a day old, not mid-sign-in) are removed first, and if the cap is
   * still reached the registration is refused, so an anonymous caller cannot
   * fill the disk. See the note at the top of this file on rate limits.
   */
  registerClient(input: OAuthRegisterClientInput): OAuthRegisterClientResult {
    if (!clientWithinLimits(input.metadata, input.redirect_uris)) return { ok: false, reason: "too_large" };
    if (input.kind === "cimd") {
      if (!input.client_id.startsWith("https://") || input.client_id.length > OAUTH_LIMITS.uri) {
        return { ok: false, reason: "invalid_client_id" };
      }
    }
    return this.immediate<OAuthRegisterClientResult>(() => {
      const now = this.now();
      if (input.kind === "cimd") {
        const existing = this.db.prepare("SELECT kind FROM oauth_clients WHERE client_id = ?").get(input.client_id) as
          | Row
          | undefined;
        if (existing && existing["kind"] !== "cimd") return { ok: false, reason: "client_id_taken" };
        this.db
          .prepare(
            `INSERT INTO oauth_clients (client_id, kind, metadata, redirect_uris, auth_method, secret_hash, created_at)
             VALUES (?, 'cimd', ?, ?, 'none', NULL, ?)
             ON CONFLICT (client_id) DO UPDATE
               SET metadata = excluded.metadata, redirect_uris = excluded.redirect_uris
               WHERE oauth_clients.kind = 'cimd'`
          )
          .run(input.client_id, JSON.stringify(input.metadata), JSON.stringify(input.redirect_uris), now);
        const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(input.client_id) as Row;
        return { ok: true, client: toClient(row) };
      }

      this.deleteStaleUnusedDcr(now);
      const unused = this.db
        .prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = 'dcr' AND last_used_at IS NULL")
        .get() as { n: number };
      if (Number(unused.n) >= this.settings.max_unused_clients) return { ok: false, reason: "too_many_unused_clients" };

      const client_id = newId("hmcp_client_", 16);
      const secret = input.auth_method === "none" ? undefined : `${CLIENT_SECRET_PREFIX}${random256()}`;
      this.db
        .prepare(
          `INSERT INTO oauth_clients (client_id, kind, metadata, redirect_uris, auth_method, secret_hash, created_at)
           VALUES (?, 'dcr', ?, ?, ?, ?, ?)`
        )
        .run(
          client_id,
          JSON.stringify(input.metadata),
          JSON.stringify(input.redirect_uris),
          input.auth_method,
          secret === undefined ? null : hashOAuthSecret(secret),
          now
        );
      const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(client_id) as Row;
      return secret === undefined
        ? { ok: true, client: toClient(row) }
        : { ok: true, client: toClient(row), client_secret: secret };
    });
  }

  getClient(client_id: string): OAuthClient | undefined {
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(client_id) as Row | undefined;
    return row ? toClient(row) : undefined;
  }

  /**
   * Checks a confidential client's secret, in constant time over the hashes.
   * A public client (no secret) passes only with no secret presented.
   */
  authenticateClient(client_id: string, secret: string | undefined): boolean {
    const row = this.db.prepare("SELECT secret_hash FROM oauth_clients WHERE client_id = ?").get(client_id) as
      | Row
      | undefined;
    if (!row) return false;
    const stored = row["secret_hash"] as string | null;
    if (stored == null) return secret === undefined;
    if (secret === undefined) return false;
    return equalConstantTime(hashOAuthSecret(secret), stored);
  }

  /** Self-registered apps never used, over a day old, and not mid-sign-in. One statement. */
  private deleteStaleUnusedDcr(now: number): number {
    return Number(
      this.db
        .prepare(
          `DELETE FROM oauth_clients
            WHERE kind = 'dcr' AND last_used_at IS NULL AND created_at <= :edge
              AND NOT (${CLIENT_IN_USE})`
        )
        .run({ edge: now - DCR_UNUSED_TTL_MS, now }).changes
    );
  }

  // --- sign-in -------------------------------------------------------------

  /**
   * Opens a sign-in page for one authorization request.
   *
   * Refuses a PKCE method other than S256 (including none), a challenge that
   * is not an S256 value, an app that is not registered, a redirect address
   * the app did not register (exact match unless a matcher was given), values
   * over the size limits, and a new page once `max_open_sign_ins` are open,
   * or once `max_open_sign_ins_per_key` are open for the same `rate_key`.
   */
  createAuthTx(input: OAuthCreateAuthTxInput): OAuthCreateAuthTxResult {
    if (input.code_challenge_method !== "S256") return { ok: false, reason: "pkce_method" };
    if (!S256_CHALLENGE_FORMAT.test(input.code_challenge)) return { ok: false, reason: "pkce_challenge" };
    const scopes = scopesToText(input.scopes);
    if (
      (input.state ?? "").length > OAUTH_LIMITS.state ||
      input.redirect_uri.length > OAUTH_LIMITS.uri ||
      input.resource.length > OAUTH_LIMITS.uri ||
      scopes.length > OAUTH_LIMITS.scopes
    ) {
      return { ok: false, reason: "too_large" };
    }
    if (!input.scopes.every((s) => SCOPE_TOKEN.test(s))) return { ok: false, reason: "invalid_scope" };
    this.maybeGc();

    return this.immediate<OAuthCreateAuthTxResult>(() => {
      const now = this.now();
      const client = this.getClient(input.client_id);
      if (!client) return { ok: false, reason: "unknown_client" };
      if (!this.redirectMatches(client.redirect_uris, input.redirect_uri)) {
        return { ok: false, reason: "redirect_uri_not_registered" };
      }
      // Opportunistic: expired pages go first, so they never count against the cap.
      this.db
        .prepare(
          `DELETE FROM oauth_auth_tx WHERE rowid IN
             (SELECT rowid FROM oauth_auth_tx WHERE expires_at <= ? LIMIT ${OAUTH_GC_BATCH})`
        )
        .run(now);
      const open = this.db
        .prepare("SELECT COUNT(*) AS n FROM oauth_auth_tx WHERE expires_at > ? AND decided_at IS NULL")
        .get(now) as { n: number };
      if (Number(open.n) >= this.settings.max_open_sign_ins) return { ok: false, reason: "too_many_sign_ins" };
      if (input.rate_key !== undefined) {
        const mine = this.db
          .prepare("SELECT COUNT(*) AS n FROM oauth_auth_tx WHERE rate_key = ? AND expires_at > ? AND decided_at IS NULL")
          .get(input.rate_key, now) as { n: number };
        if (Number(mine.n) >= this.settings.max_open_sign_ins_per_key) {
          return { ok: false, reason: "too_many_sign_ins_from_caller" };
        }
      }

      const id = newId("tx_", 32);
      const cookie_secret = random256();
      const expires_at = now + AUTH_TX_TTL_MS;
      this.db
        .prepare(
          `INSERT INTO oauth_auth_tx
             (id, client_id, redirect_uri, state, code_challenge, resource, scopes, cookie_secret_hash, created_at, expires_at, rate_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.client_id,
          input.redirect_uri,
          input.state ?? null,
          input.code_challenge,
          input.resource,
          scopes,
          hashOAuthSecret(cookie_secret),
          now,
          expires_at,
          input.rate_key ?? null
        );
      return { ok: true, id, cookie_secret, expires_at };
    });
  }

  private checkAuthTx(row: Row | undefined, cookieSecret: string, now: number): OAuthAuthTxResult {
    if (!row) return { ok: false, reason: "unknown" };
    if (!equalConstantTime(hashOAuthSecret(cookieSecret), row["cookie_secret_hash"] as string)) {
      return { ok: false, reason: "cookie_mismatch" };
    }
    if (row["decided_at"] != null) return { ok: false, reason: "decided" };
    if (now >= Number(row["expires_at"])) return { ok: false, reason: "expired" };
    if (Number(row["attempts"]) >= AUTH_TX_MAX_ATTEMPTS) return { ok: false, reason: "too_many_attempts" };
    return { ok: true, tx: toAuthTx(row) };
  }

  /** Reads an open sign-in page, only for the browser holding its cookie. */
  getAuthTx(id: string, cookieSecret: string): OAuthAuthTxResult {
    const row = this.db.prepare("SELECT * FROM oauth_auth_tx WHERE id = ?").get(id) as Row | undefined;
    return this.checkAuthTx(row, cookieSecret, this.now());
  }

  /**
   * Finishes a sign-in: the person typed a connect code on the page.
   *
   * One transaction, so nothing can come between the steps: the page is
   * checked (exists, this browser, open, not decided, tries left), the try is
   * counted, the connect code is spent, the page is closed, and an
   * authorization code is minted from the page's own client, redirect,
   * challenge, resource and scopes -- never from anything the caller passes
   * now. Two processes guessing at one page at once are serialised by the
   * write lock, so together they get `AUTH_TX_MAX_ATTEMPTS` tries, not twice
   * that.
   *
   * Every try counts, right or wrong; the fifth wrong one locks the page.
   */
  completeSignIn(input: OAuthCompleteSignInInput): OAuthCompleteSignInResult {
    const normalized = normalizeConnectCode(input.connectCode);
    return this.immediate<OAuthCompleteSignInResult>(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT * FROM oauth_auth_tx WHERE id = ?").get(input.txId) as Row | undefined;
      const checked = this.checkAuthTx(row, input.cookieSecret, now);
      if (!checked.ok) return checked;
      const tx = checked.tx;
      // The app may have gone, or re-registered without this address, since the page opened.
      const client = this.getClient(tx.client_id);
      if (!client) return { ok: false, reason: "unknown_client" };
      if (!this.redirectMatches(client.redirect_uris, tx.redirect_uri)) {
        return { ok: false, reason: "redirect_uri_not_registered" };
      }

      this.db.prepare("UPDATE oauth_auth_tx SET attempts = attempts + 1 WHERE id = ?").run(tx.id);
      const attempts = tx.attempts + 1;
      const who = this.redeemConnectCodeIn(normalized, now);
      if (!who.ok) {
        return {
          ok: false,
          reason: "wrong_code",
          problem: who.problem,
          attempts_left: Math.max(0, AUTH_TX_MAX_ATTEMPTS - attempts)
        };
      }

      this.db.prepare("UPDATE oauth_auth_tx SET decided_at = ? WHERE id = ?").run(now, tx.id);
      const issued = this.#issueAuthorizationCodeIn(tx, who, now);
      const conn = this.db.prepare("SELECT * FROM oauth_connections WHERE id = ?").get(issued.connection_id) as Row;
      return {
        ok: true,
        code: issued.code,
        redirect_uri: tx.redirect_uri,
        state: tx.state,
        connection_id: issued.connection_id,
        connection: toConnection(conn)
      };
    });
  }

  /**
   * Closes a sign-in page the person declined, so the same page can never be
   * allowed afterwards. The same checks as `getAuthTx` (this browser, open,
   * not decided, tries left), then the page is marked decided. Returns the
   * page as it was, for the redirect back to the app.
   */
  denySignIn(input: { readonly txId: string; readonly cookieSecret: string }): OAuthAuthTxResult {
    return this.immediate<OAuthAuthTxResult>(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT * FROM oauth_auth_tx WHERE id = ?").get(input.txId) as Row | undefined;
      const checked = this.checkAuthTx(row, input.cookieSecret, now);
      if (!checked.ok) return checked;
      this.db.prepare("UPDATE oauth_auth_tx SET decided_at = ? WHERE id = ?").run(now, checked.tx.id);
      return checked;
    });
  }

  /**
   * Starts a connection and mints the one-minute code the app exchanges for
   * tokens. Internal: called only by `completeSignIn`, with the fields of a
   * sign-in page the store itself validated.
   */
  #issueAuthorizationCodeIn(
    tx: OAuthAuthTx,
    who: OAuthConnectIdentity,
    now: number
  ): { code: string; connection_id: string } {
    const connection_id = newId("conn_", 12);
    const code = `${AUTH_CODE_PREFIX}${random256()}`;
    const scopes = scopesToText(tx.scopes);
    this.db
      .prepare(
        `INSERT INTO oauth_connections
           (id, tenant, actor, label, client_id, scopes, resource, created_at, absolute_expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(connection_id, who.tenant, who.actor, who.label, tx.client_id, scopes, tx.resource, now, now + this.maxMs);
    this.db
      .prepare(
        `INSERT INTO oauth_codes
           (hash, connection_id, client_id, redirect_uri, code_challenge, resource, scopes, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        hashOAuthSecret(code),
        connection_id,
        tx.client_id,
        tx.redirect_uri,
        tx.code_challenge,
        tx.resource,
        scopes,
        now,
        now + AUTH_CODE_TTL_MS
      );
    return { code, connection_id };
  }

  // --- tokens --------------------------------------------------------------

  /**
   * Trades an authorization code for tokens.
   *
   * The code is spent by the first attempt that names it, right or wrong, so
   * a stolen code gets one guess at the verifier. A code presented after it
   * was spent is treated as stolen: everything issued from it (its whole
   * connection) is revoked, and the answer is `code_reused`.
   */
  exchangeAuthorizationCode(input: OAuthExchangeInput): OAuthExchangeResult {
    // A malformed verifier says nothing about the code; refuse it without spending the code.
    if (input.code_verifier === undefined || !VERIFIER_FORMAT.test(input.code_verifier)) {
      return { ok: false, reason: "verifier_format" };
    }
    if (!input.code.startsWith(AUTH_CODE_PREFIX)) return { ok: false, reason: "unknown_code" };
    const verifier = input.code_verifier;
    const hash = hashOAuthSecret(input.code);
    this.maybeGc();
    return this.immediate<OAuthExchangeResult>(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT * FROM oauth_codes WHERE hash = ?").get(hash) as Row | undefined;
      if (!row) return { ok: false, reason: "unknown_code" };
      const connectionId = row["connection_id"] as string;
      if (row["used_at"] != null) {
        const revoked_now = this.revokeFamily(connectionId, "code_reuse", now);
        return { ok: false, reason: "code_reused", revoked_now };
      }
      this.db.prepare("UPDATE oauth_codes SET used_at = ? WHERE hash = ?").run(now, hash);
      if (now >= Number(row["expires_at"])) return { ok: false, reason: "expired" };
      if (input.client_id !== row["client_id"]) return { ok: false, reason: "client_mismatch" };
      const client = this.db.prepare("SELECT metadata FROM oauth_clients WHERE client_id = ?").get(input.client_id) as
        | Row
        | undefined;
      if (!client) return { ok: false, reason: "unknown_client" };
      if (input.redirect_uri !== row["redirect_uri"]) return { ok: false, reason: "redirect_uri_mismatch" };
      if (input.resource !== undefined && input.resource !== row["resource"]) {
        return { ok: false, reason: "resource_mismatch" };
      }
      if (!equalConstantTime(pkceS256(verifier), row["code_challenge"] as string)) {
        return { ok: false, reason: "pkce_mismatch" };
      }
      const conn = this.db.prepare("SELECT * FROM oauth_connections WHERE id = ?").get(connectionId) as Row | undefined;
      if (!conn || conn["revoked_at"] != null || now >= Number(conn["absolute_expires_at"])) {
        return { ok: false, reason: "revoked" };
      }
      this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(now, input.client_id);
      return { ok: true, ...this.#mintPair(conn, now, undefined, registeredForRefresh(client["metadata"])).grant };
    });
  }

  /**
   * Mints an access token and a refresh token for a connection, and marks it
   * used. Both stop at the connection's absolute expiry. Inside a transaction.
   */
  #mintPair(
    conn: Row,
    now: number,
    accessScopes?: string,
    withRefresh = true
  ): { readonly grant: OAuthTokenGrant; readonly refreshHash: string | undefined } {
    const connectionId = conn["id"] as string;
    const absolute = Number(conn["absolute_expires_at"]);
    const access = `${ACCESS_TOKEN_PREFIX}${random256()}`;
    const refresh = `${REFRESH_TOKEN_PREFIX}${random256()}`;
    const accessExpires = Math.min(now + this.accessMs, absolute);
    const refreshExpires = Math.min(now + this.idleMs, absolute);
    const insert = this.db.prepare(
      `INSERT INTO oauth_tokens (hash, kind, connection_id, client_id, resource, scopes, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const granted = conn["scopes"] as string;
    const common = [connectionId, conn["client_id"] as string, conn["resource"] as string] as const;
    insert.run(hashOAuthSecret(access), "access", ...common, accessScopes ?? granted, now, accessExpires);
    const refreshHash = withRefresh ? hashOAuthSecret(refresh) : undefined;
    if (refreshHash !== undefined) insert.run(refreshHash, "refresh", ...common, granted, now, refreshExpires);
    this.db.prepare("UPDATE oauth_connections SET last_used_at = ? WHERE id = ?").run(now, connectionId);
    this.lastUsedWritten.set(connectionId, now);
    return {
      grant: {
        access_token: access,
        ...(withRefresh ? { refresh_token: refresh } : {}),
        token_type: "Bearer",
        expires_in: Math.max(0, Math.floor((accessExpires - now) / 1000)),
        scopes: scopesFromText(accessScopes ?? granted),
        connection: toConnection({ ...conn, last_used_at: now })
      },
      refreshHash
    };
  }

  /** Revokes a connection and every token it holds. Inside a transaction. */
  private revokeFamily(connectionId: string, reason: string, now: number): boolean {
    const changed = this.db
      .prepare("UPDATE oauth_connections SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now, reason, connectionId).changes;
    this.db
      .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE connection_id = ? AND revoked_at IS NULL")
      .run(now, connectionId);
    return Number(changed) > 0;
  }

  /**
   * Rotates a refresh token: the old one is spent and points at its
   * replacement, and a new pair is returned.
   *
   * A refresh token presented after it was spent means two parties hold it.
   * The store cannot tell which is the rightful one, so the whole connection
   * is revoked (reason `refresh_reuse`) and the person signs in again. This
   * includes two processes racing the same token: BEGIN IMMEDIATE serialises
   * them, the first rotates, and the second sees a spent token. The
   * two-process test in oauth-store.test.ts checks exactly this.
   */
  refresh(input: OAuthRefreshInput): OAuthRefreshResult {
    if (!input.refresh_token.startsWith(REFRESH_TOKEN_PREFIX)) return { ok: false, reason: "unknown" };
    const asked = input.scopes === undefined ? undefined : scopesToText(input.scopes);
    if (
      input.scopes !== undefined &&
      (input.scopes.length === 0 || asked!.length > OAUTH_LIMITS.scopes || !input.scopes.every((s) => SCOPE_TOKEN.test(s)))
    ) {
      return { ok: false, reason: "invalid_scope" };
    }
    const hash = hashOAuthSecret(input.refresh_token);
    this.maybeGc();
    return this.immediate<OAuthRefreshResult>(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").get(hash) as
        | Row
        | undefined;
      if (!row) return { ok: false, reason: "unknown" };
      const connectionId = row["connection_id"] as string;
      // Before the client check: a spent token replayed by anyone is a stolen copy.
      if (row["used_at"] != null) {
        const revoked_now = this.revokeFamily(connectionId, "refresh_reuse", now);
        return { ok: false, reason: "refresh_reuse", revoked_now };
      }
      // A different app presenting a live token is refused without spending it.
      if (input.client_id !== row["client_id"]) return { ok: false, reason: "client_mismatch" };
      if (row["revoked_at"] != null) return { ok: false, reason: "revoked" };
      const conn = this.db.prepare("SELECT * FROM oauth_connections WHERE id = ?").get(connectionId) as Row | undefined;
      if (!conn || conn["revoked_at"] != null) return { ok: false, reason: "revoked" };
      if (now >= Number(row["expires_at"]) || now >= Number(conn["absolute_expires_at"])) {
        return { ok: false, reason: "expired" };
      }
      if (input.resource !== undefined && input.resource !== row["resource"]) {
        return { ok: false, reason: "resource_mismatch" };
      }
      if (!this.db.prepare("SELECT 1 FROM oauth_clients WHERE client_id = ?").get(input.client_id)) {
        return { ok: false, reason: "unknown_client" };
      }
      // Narrower is allowed, wider never: checked before anything is spent.
      if (asked !== undefined) {
        const granted = new Set(scopesFromText(conn["scopes"]));
        if (!scopesFromText(asked).every((s) => granted.has(s))) return { ok: false, reason: "invalid_scope" };
      }
      const { grant, refreshHash } = this.#mintPair(conn, now, asked);
      this.db.prepare("UPDATE oauth_tokens SET used_at = ?, replaced_by = ? WHERE hash = ?").run(now, refreshHash ?? null, hash);
      this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(now, input.client_id);
      return { ok: true, ...grant };
    });
  }

  /**
   * Checks a bearer token for one resource. A read; the only write is the
   * connection's `last_used_at`, at most once a minute, and skipped rather
   * than waited for if another process holds the write lock.
   */
  verifyAccessToken(token: string, expectedResource: string): OAuthVerifyResult {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return { ok: false, reason: "unknown" };
    const row = this.db
      .prepare(
        `SELECT t.expires_at, t.revoked_at, t.resource, t.scopes, t.client_id, t.connection_id,
                c.tenant, c.actor, c.label, c.revoked_at AS conn_revoked_at, c.absolute_expires_at, c.last_used_at
           FROM oauth_tokens t LEFT JOIN oauth_connections c ON c.id = t.connection_id
          WHERE t.hash = ? AND t.kind = 'access'`
      )
      .get(hashOAuthSecret(token)) as Row | undefined;
    if (!row) return { ok: false, reason: "unknown" };
    const now = this.now();
    if (row["revoked_at"] != null || row["tenant"] == null || row["conn_revoked_at"] != null) {
      return { ok: false, reason: "revoked" };
    }
    if (now >= Number(row["expires_at"]) || now >= Number(row["absolute_expires_at"])) {
      return { ok: false, reason: "expired" };
    }
    if (row["resource"] !== expectedResource) return { ok: false, reason: "wrong_resource" };
    const connectionId = row["connection_id"] as string;
    this.touchConnection(connectionId, row["last_used_at"] == null ? null : Number(row["last_used_at"]), now);
    return {
      ok: true,
      tenant: row["tenant"] as string,
      actor: row["actor"] as string,
      label: row["label"] as string,
      scopes: scopesFromText(row["scopes"]),
      connectionId,
      clientId: row["client_id"] as string,
      expiresAt: Number(row["expires_at"])
    };
  }

  private touchConnection(connectionId: string, stored: number | null, now: number): void {
    const mine = this.lastUsedWritten.get(connectionId);
    const latest = Math.max(stored ?? -Infinity, mine ?? -Infinity);
    if (now - latest < LAST_USED_WRITE_INTERVAL_MS) return;
    // No waiting: if another process is writing, this minute's stamp can be skipped.
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.db
        .prepare(
          "UPDATE oauth_connections SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)"
        )
        .run(now, connectionId, now - LAST_USED_WRITE_INTERVAL_MS);
      this.lastUsedWritten.set(connectionId, now);
    } catch (err) {
      if (!isBusy(err)) throw err;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
    }
  }

  // --- revocation ----------------------------------------------------------

  /**
   * RFC 7009 revocation.
   *
   * A refresh token stands for the whole grant, so revoking one revokes its
   * connection and every token in it. An access token is revoked alone. With
   * `clientId`, a token issued to a different app is left untouched, as RFC
   * 7009 section 2.1 asks.
   *
   * Returns what was revoked just now, for the gateway's own audit record,
   * or undefined when nothing changed: an unknown token, another app's, or
   * one already revoked. The HTTP endpoint must not pass this on: to the
   * caller, every case looks the same (section 2.2).
   */
  revokeToken(token: string, options: { readonly clientId?: string } = {}): OAuthRevokeResult | undefined {
    const hash = hashOAuthSecret(token);
    return this.immediate<OAuthRevokeResult | undefined>(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT kind, connection_id, client_id FROM oauth_tokens WHERE hash = ?").get(hash) as
        | Row
        | undefined;
      if (!row) return undefined;
      if (options.clientId !== undefined && options.clientId !== row["client_id"]) return undefined;
      const connectionId = row["connection_id"] as string;
      let changed: boolean;
      if (row["kind"] === "refresh") {
        changed = this.revokeFamily(connectionId, "client_revoked", now);
      } else {
        changed =
          Number(
            this.db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL").run(now, hash)
              .changes
          ) > 0;
      }
      if (!changed) return undefined;
      const conn = this.db.prepare("SELECT * FROM oauth_connections WHERE id = ?").get(connectionId) as Row | undefined;
      if (!conn) return undefined;
      return { revoked: row["kind"] === "refresh" ? "connection" : "access_token", connection: toConnection(conn) };
    });
  }

  /** Revokes one connection and all its tokens. True if it was live until now. */
  revokeConnection(id: string, reason: string): boolean {
    return this.immediate(() => this.revokeFamily(id, reason, this.now()));
  }

  /**
   * Revokes every connection and token, and closes every sign-in in progress:
   * connect codes not yet used and open sign-in pages expire now. Returns how
   * many connections were live.
   */
  revokeAll(reason: string): number {
    return this.immediate(() => {
      const now = this.now();
      const changed = this.db
        .prepare("UPDATE oauth_connections SET revoked_at = ?, revoked_reason = ? WHERE revoked_at IS NULL")
        .run(now, reason).changes;
      this.db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL").run(now);
      this.db
        .prepare("UPDATE oauth_connect_codes SET expires_at = ? WHERE used_at IS NULL AND expires_at > ?")
        .run(now, now);
      this.db
        .prepare("UPDATE oauth_auth_tx SET expires_at = ? WHERE decided_at IS NULL AND expires_at > ?")
        .run(now, now);
      return Number(changed);
    });
  }

  // --- reading -------------------------------------------------------------

  /** Connections, newest first. Revoked ones only when asked for. Never a hash. */
  listConnections(options: { readonly includeRevoked?: boolean } = {}): OAuthConnection[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant, actor, label, client_id, scopes, resource, created_at, last_used_at,
                revoked_at, revoked_reason, absolute_expires_at
           FROM oauth_connections
          ${options.includeRevoked ? "" : "WHERE revoked_at IS NULL"}
          ORDER BY created_at DESC, id`
      )
      .all() as Row[];
    return rows.map(toConnection);
  }

  // --- garbage collection ---------------------------------------------------

  /**
   * Runs `gc` if this store has not collected in the last
   * `OAUTH_GC_INTERVAL_MS`. Called from the busy paths (opening a sign-in,
   * exchanging a code, refreshing), so a long-running gateway keeps the file
   * small without a timer.
   *
   * It runs in front of a request, so it never waits and never runs long:
   * with `busy_timeout` at 0, a file another process is writing makes it give
   * up at once rather than wait up to the busy timeout, and once `gcBudgetMs`
   * of wall-clock time is spent it runs only the first batch of each table
   * that remains, so every table's backlog still shrinks. What is left waits
   * for the next interval.
   */
  maybeGc(): void {
    if (!this.autoGc) return;
    const now = this.now();
    if (now - this.lastGcAt < OAUTH_GC_INTERVAL_MS) return;
    this.lastGcAt = now;
    this.db.exec("PRAGMA busy_timeout = 0");
    this.#gcDeadline = performance.now() + this.gcBudgetMs;
    try {
      this.gc(now);
    } catch (err) {
      if (!isBusy(err)) throw err;
    } finally {
      this.#gcDeadline = undefined;
      this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
    }
  }

  /**
   * Deletes, `OAUTH_GC_BATCH` rows per transaction so the write lock is never
   * held for long:
   *
   *   - expired connect codes and sign-in pages;
   *   - authorization codes a day past expiry (kept that long so a replay is
   *     still recognised);
   *   - connections a week past revocation or absolute expiry, and
   *     connections that never got a token and whose code is gone;
   *   - tokens a week past revocation or expiry, and tokens whose connection
   *     is gone (a spent refresh token is kept until it would have expired
   *     anyway: it is what recognises a stolen copy being replayed);
   *   - self-registered apps never used within a day, and metadata-document
   *     apps unused for 30 days with no live connection -- in both cases only
   *     if no code or sign-in page of theirs is still open.
   */
  gc(now: number = this.now()): OAuthGcResult {
    this.lastGcAt = Math.max(this.lastGcAt, now);
    const grace = now - OAUTH_GC_GRACE_MS;
    const connect_codes = this.deleteInBatches("oauth_connect_codes", "expires_at <= :now", { now });
    const auth_tx = this.deleteInBatches("oauth_auth_tx", "expires_at <= :now", { now });
    const codes = this.deleteInBatches("oauth_codes", "expires_at <= :edge", { edge: now - AUTH_CODE_RETENTION_MS });
    const connections =
      this.deleteInBatches(
        "oauth_connections",
        "(revoked_at IS NOT NULL AND revoked_at <= :grace) OR absolute_expires_at <= :grace",
        { grace }
      ) +
      // Never exchanged, and its code is gone: a sign-in that was not finished.
      this.deleteInBatches(
        "oauth_connections",
        `last_used_at IS NULL AND created_at <= :edge
           AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE connection_id = oauth_connections.id)`,
        { edge: now - AUTH_CODE_TTL_MS }
      );
    const tokens = this.deleteInBatches(
      "oauth_tokens",
      `(revoked_at IS NOT NULL AND revoked_at <= :grace)
         OR expires_at <= :grace
         OR NOT EXISTS (SELECT 1 FROM oauth_connections WHERE id = oauth_tokens.connection_id)`,
      { grace }
    );
    const clients =
      this.deleteInBatches(
        "oauth_clients",
        `kind = 'dcr' AND last_used_at IS NULL AND created_at <= :edge AND NOT (${CLIENT_IN_USE})`,
        { edge: now - DCR_UNUSED_TTL_MS, now }
      ) +
      this.deleteInBatches(
        "oauth_clients",
        `kind = 'cimd' AND COALESCE(last_used_at, created_at) <= :edge AND NOT (${CLIENT_IN_USE})
           AND NOT EXISTS (SELECT 1 FROM oauth_connections
                            WHERE client_id = oauth_clients.client_id
                              AND revoked_at IS NULL AND absolute_expires_at > :now)`,
        { edge: now - CIMD_UNUSED_TTL_MS, now }
      );
    return { connect_codes, auth_tx, codes, tokens, connections, clients };
  }

  /**
   * Deletes matching rows, at most `OAUTH_GC_BATCH` per transaction, until
   * none are left or, inside `maybeGc`, its time budget is spent. Every table
   * gets its first batch whatever the budget says, so a backlog in one table
   * can never keep the tables after it from being collected at all.
   */
  private deleteInBatches(table: string, where: string, params: Record<string, number>): number {
    const statement = this.db.prepare(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${OAUTH_GC_BATCH})`
    );
    let total = 0;
    for (let batch = 0; ; batch++) {
      if (batch > 0 && this.#gcDeadline !== undefined && performance.now() >= this.#gcDeadline) return total;
      const n = this.immediate(() => Number(statement.run(params).changes));
      total += n;
      if (n < OAUTH_GC_BATCH) return total;
    }
  }
}
