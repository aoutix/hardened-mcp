import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJson, hashValue, sha256 } from "./canonical.js";
import { globMatch } from "./glob.js";
import { redactArgs, redactText } from "./redact.js";
import { expandPath, type AuditConfig, type DecisionKind, type Effect } from "./policy.js";

export const GENESIS_HASH = "0".repeat(64);

/**
 * The app that made a call, as it named itself in the MCP `initialize`
 * handshake (`clientInfo.name` and `clientInfo.version`).
 *
 * Self-reported and unverified: any program can send any name. It is recorded
 * so a person can see which app a call came from, and it must never decide
 * anything -- policy, grants and approvals do not read it.
 */
export interface AuditClient {
  readonly name: string;
  readonly version?: string;
}

const MAX_CLIENT_NAME = 100;
const MAX_CLIENT_VERSION = 50;
/**
 * Control and format characters (line breaks, bidi overrides, zero-width
 * marks), the Unicode line and paragraph separators, and lone surrogates.
 */
const CLIENT_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;
/** A third combining mark and beyond on one character: stacked accents that draw over neighbouring lines. */
const STACKED_MARKS = /(\p{M}{2})\p{M}+/gu;
/**
 * How much of the raw text is looked at, per character kept. Generous
 * enough that stripped characters cannot push real ones out of view, small
 * enough that a megabyte-long name costs no more to clean than a short one.
 */
const RAW_PER_CHAR = 8;

function cleanClientText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .slice(0, max * RAW_PER_CHAR)
    .replace(CLIENT_UNSAFE, "")
    .replace(STACKED_MARKS, "$1")
    .trim();
  // Cut by code point, so a character outside the BMP is never split in half.
  const cut = Array.from(cleaned).slice(0, max).join("").trim();
  return cut.length > 0 ? cut : undefined;
}

/**
 * The `client` field for a record, from whatever a client sent as
 * `clientInfo`, or undefined when nothing usable is left after cleaning.
 */
export function cleanClientInfo(raw: unknown): AuditClient | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const info = raw as { name?: unknown; version?: unknown };
  const name = cleanClientText(info.name, MAX_CLIENT_NAME);
  if (name === undefined) return undefined;
  const version = cleanClientText(info.version, MAX_CLIENT_VERSION);
  return version === undefined ? { name } : { name, version };
}

/**
 * How a call reached the gateway when the caller signed in through the
 * gateway's own sign-in (its OAuth authorization server): which connection
 * the token belongs to, which app it was issued to, and the name the
 * connection was given (often the device or app, such as "Asha's laptop").
 *
 * Unlike `client`, these come from the gateway's own token store, not from
 * anything the app said about itself.
 */
export interface AuditVia {
  readonly connection: string;
  readonly client_id: string;
  /** Absent when the connection was given no name. */
  readonly label?: string;
}

/** The longest connection id kept; the store makes them far shorter. */
const MAX_VIA_CONNECTION = 64;
/** The longest app id kept: a metadata-document app is named by an https URL. */
const MAX_VIA_CLIENT_ID = 2048;
/** The longest connection name kept, as for an app's name. */
const MAX_VIA_LABEL = 100;

/**
 * The `via` field for a record, or undefined unless `connection` and
 * `client_id` are non-empty strings. Control and format characters are
 * removed and each value is capped, so a stored value can never break a line
 * of the log. A `label` that is empty afterwards is left out.
 */
export function cleanVia(raw: unknown): AuditVia | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const given = raw as { connection?: unknown; client_id?: unknown; label?: unknown };
  const connection = cleanClientText(given.connection, MAX_VIA_CONNECTION);
  const client_id = cleanClientText(given.client_id, MAX_VIA_CLIENT_ID);
  if (connection === undefined || client_id === undefined) return undefined;
  const label = cleanClientText(given.label, MAX_VIA_LABEL);
  return label === undefined ? { connection, client_id } : { connection, client_id, label };
}

export interface AuditRecord {
  readonly ts: string;
  readonly seq: number;
  readonly id: string;
  readonly actor: string;
  readonly session: string;
  readonly component: string;
  /**
   * The app that made the call, as it reports itself. See `AuditClient`.
   *
   * Absent when the app named nothing, on records that are not about a call,
   * and on every record written before this field existed. `canonicalJson`
   * drops `undefined`, so those records hash to what they always did.
   */
  readonly client?: AuditClient;
  /**
   * The sign-in connection and app a call came through, when the caller used
   * the gateway's own sign-in. See `AuditVia`. Absent otherwise, and on every
   * record written before this field existed, which therefore still verify.
   */
  readonly via?: AuditVia;
  readonly tool: string;
  readonly effect: Effect | null;
  readonly decision: DecisionKind;
  readonly rule_id: string;
  readonly reason: string;
  readonly tenant: string | null;
  readonly args_hash: string;
  readonly args_redacted: Record<string, unknown> | null;
  readonly upstream: {
    readonly host: string | null;
    readonly method: string | null;
    readonly path: string | null;
    readonly status: number | null;
    readonly bytes: number | null;
  } | null;
  /**
   * `relayed` is a call policy permitted and handed back to the client that
   * runs it -- Claude Code, through the guard hook -- rather than run here.
   * Whether it then completed is the client's to report, in a later record.
   */
  readonly outcome: "completed" | "denied" | "pending-approval" | "error" | "relayed";
  readonly error: string | null;
  readonly duration_ms: number | null;
  readonly approval_id: string | null;
  /**
   * Set when a standing grant released this call, or on the administrative
   * records written when one is created or revoked.
   *
   * Records written before standing grants existed have no such key at all.
   * `canonicalJson` drops `undefined`, so those records still hash to exactly
   * what they did before and an old log keeps verifying.
   */
  readonly grant_id: string | null;
  /**
   * Present, and `true`, on a call that ran in observe mode.
   *
   * `decision`, `rule_id` and `reason` on such a record are what policy
   * *would* have decided; nothing was refused or held, and `outcome` says
   * what actually happened. Absent everywhere else, so a record written
   * under enforcement hashes to what it always did and an old log keeps
   * verifying.
   */
  readonly observe?: true;
  readonly prev_hash: string;
  readonly hash: string;
}

/** Everything except the fields the log assigns itself (ts, seq, id, hashes). */
export interface AuditEntry {
  readonly tool: string;
  readonly decision: DecisionKind;
  readonly outcome: AuditRecord["outcome"];
  readonly effect?: Effect | null;
  readonly rule_id?: string;
  readonly reason?: string;
  readonly tenant?: string | null;
  readonly args_hash?: string;
  readonly args_redacted?: Record<string, unknown> | null;
  readonly upstream?: AuditRecord["upstream"];
  readonly error?: string | null;
  readonly duration_ms?: number | null;
  readonly approval_id?: string | null;
  readonly grant_id?: string | null;
  /** The call ran in observe mode; the decision recorded was not applied. */
  readonly observe?: boolean;
  readonly actor?: string;
  readonly session?: string;
  readonly component?: string;
  /** The app that made the call, as it reports itself. Cleaned again on write. */
  readonly client?: AuditClient | undefined;
  /** The sign-in connection and app the call came through. Cleaned on write. */
  readonly via?: AuditVia | undefined;
}

function computeHash(record: Omit<AuditRecord, "hash">): string {
  return sha256(record.prev_hash, canonicalJson({ ...record, hash: undefined }));
}

/**
 * Who a record says made the call.
 *
 * One column holds three very different kinds of answer: an operating-system
 * user (a human at a console or a terminal), the literal "agent" for a server
 * that serves one client and has no identity to offer, and — once a gateway
 * verifies a caller's token — whoever that token names.
 *
 * Only the last of those is chosen by someone outside the deployment, which
 * is why only the last is namespaced. A token minted with `sub: "aditya"`
 * must not produce a line indistinguishable from a human's console approval,
 * and a reserved prefix is what makes that forgery unrepresentable rather
 * than merely unlikely. Prefixing the operator too would churn stored history
 * to protect against nobody.
 */

/** A server with one client and no caller identity to claim. */
export const ACTOR_AGENT = "agent";

/** The gateway process itself: startup findings, structural refusals. */
export const ACTOR_GATEWAY = "gateway";

/**
 * A token that verified but named no subject.
 *
 * Deliberately not "unknown", which already means "could not name the
 * operating-system user". This says something narrower and truer: the token
 * proved a *tenant*, not an identity.
 */
export const ACTOR_ANONYMOUS = "token:anonymous";

/** The longest actor recorded. Generous for a subject, short of a payload. */
const MAX_ACTOR = 128;

/**
 * The actor for a caller named by a verified token.
 *
 * The subject is not quoted anywhere it could be mistaken for structure, but
 * it is interpolated into prose reasons in the console and the admin API, so
 * it is flattened to one line and capped here rather than at each use.
 *
 * The tenant is deliberately *not* folded in: every record already carries a
 * `tenant` column, and `(tenant, actor)` is the real key. Nor is the issuer,
 * which is pinned to one value per deployment. If multiple issuers ever
 * become possible the format grows to `token:<iss>#<sub>`.
 */
export function tokenActor(subject: string | undefined): string {
  if (subject === undefined) return ACTOR_ANONYMOUS;
  // eslint-disable-next-line no-control-regex
  const flat = subject.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length === 0) return ACTOR_ANONYMOUS;
  const capped = flat.length > MAX_ACTOR ? `${flat.slice(0, MAX_ACTOR - 1)}\u2026` : flat;
  return `token:${capped}`;
}

export interface AuditLogOptions {
  readonly config: AuditConfig;
  readonly actor?: string;
  readonly session?: string;
  readonly component?: string;
  /** Base for resolving a relative audit path. */
  readonly cwd?: string;
}

/**
 * Append-only JSONL audit log with an optional hash chain.
 *
 * Each record commits to the one before it, so a deleted or edited line makes
 * `verifyAuditLog` fail at that point. Appends are guarded by an exclusive lock
 * file, because the chain requires a read-tail-then-append critical section and
 * a generated server plus a gateway may share one log.
 */
export class AuditLog {
  readonly path: string;
  readonly enabled: boolean;
  private readonly config: AuditConfig;
  private readonly actor: string;
  private readonly session: string;
  private readonly component: string;

  constructor(options: AuditLogOptions) {
    this.config = options.config;
    this.enabled = options.config.enabled;
    this.path = expandPath(options.config.path, options.cwd ?? process.cwd());
    this.actor = options.actor ?? process.env["HMCP_ACTOR"] ?? `${process.env["USER"] ?? "unknown"}`;
    this.session = options.session ?? randomUUID();
    this.component = options.component ?? "hmcp";
  }

  /**
   * Writes one record and returns it. Failure to log is reported to stderr but
   * never thrown: a broken log must not become a way to suppress enforcement.
   * Callers that need write-or-refuse semantics should use `appendStrict`.
   */
  append(entry: AuditEntry): AuditRecord | null {
    try {
      return this.appendStrict(entry);
    } catch (err) {
      process.stderr.write(`[hmcp] audit append failed: ${(err as Error).message}\n`);
      return null;
    }
  }

  appendStrict(entry: AuditEntry): AuditRecord | null {
    if (!this.enabled) return null;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });

    return withLock(this.path, () => {
      const tail = this.config.hash_chain ? readTail(this.path) : null;
      const prev_hash = tail?.hash ?? GENESIS_HASH;
      const seq = (tail?.seq ?? -1) + 1;

      const args = entry.args_redacted;
      const client = cleanClientInfo(entry.client);
      const via = cleanVia(entry.via);
      const unhashed: Omit<AuditRecord, "hash"> = {
        ts: new Date().toISOString(),
        seq,
        id: randomUUID(),
        actor: entry.actor ?? this.actor,
        session: entry.session ?? this.session,
        component: entry.component ?? this.component,
        ...(client ? { client } : {}),
        ...(via ? { via } : {}),
        tool: entry.tool,
        effect: entry.effect ?? null,
        decision: entry.decision,
        rule_id: entry.rule_id ?? "",
        reason: entry.reason ?? "",
        tenant: entry.tenant ?? null,
        args_hash: entry.args_hash ?? hashValue(args ?? {}),
        args_redacted: this.config.record_args ? (args ?? null) : null,
        upstream: entry.upstream ?? null,
        outcome: entry.outcome,
        error: entry.error ?? null,
        duration_ms: entry.duration_ms ?? null,
        approval_id: entry.approval_id ?? null,
        grant_id: entry.grant_id ?? null,
        ...(entry.observe ? { observe: true as const } : {}),
        prev_hash
      };

      const record: AuditRecord = { ...unhashed, hash: computeHash(unhashed) };
      appendFileSync(this.path, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
      return record;
    });
  }

  /**
   * Throws unless a record could be appended right now.
   *
   * For a caller about to do something it must not do unrecorded. Opening the
   * file for append is what an append does first, so this fails for a missing
   * or read-only directory, a path that is not a file, or a full quota, and
   * leaves the log untouched when it succeeds. It cannot promise the append
   * that follows will work -- nothing can -- but it turns the common, lasting
   * failures into a refusal rather than a line on stderr.
   */
  assertWritable(): void {
    if (!this.enabled) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    closeSync(openSync(this.path, "a", 0o600));
  }

  /**
   * Redacts free text bound for this log -- an upstream's error message --
   * with the same key list the arguments beside it are redacted with.
   */
  prepareText(text: string, args?: Record<string, unknown>): string {
    return redactText(text, { args, extraKeys: this.config.redact });
  }

  /** Redacts arguments with this log's configured key list and hashes the original. */
  prepareArgs(args: Record<string, unknown> | undefined): {
    args_hash: string;
    args_redacted: Record<string, unknown>;
  } {
    return {
      args_hash: hashValue(args ?? {}),
      args_redacted: redactArgs(args, this.config.redact)
    };
  }
}

/** How much of the end of the log one tail read may look at before giving up. */
const TAIL_READ_LIMIT = 4 * 1024 * 1024;

export interface TailRead {
  readonly hash: string;
  readonly seq: number;
  /** How many bytes from the end were read to find it, for diagnostics and tests. */
  readonly bytesRead: number;
}

/**
 * The last complete record, found by seeking backwards from the end.
 *
 * Every append needs this, because each record carries the previous one's
 * hash. It used to read the whole file, which is fine for a day and not for a
 * year: on a 6 MB log every tool call read 6 MB synchronously, inside the
 * append lock, so the cost of using the gateway grew with how long it had
 * been used.
 *
 * Read backwards in blocks instead. Three things this has to keep getting
 * right, and each has a test:
 *
 * - a torn trailing line, left by a process killed mid-append, is skipped and
 *   the search continues to the last *complete* record;
 * - a record longer than one block is still found, because a block boundary
 *   is not a record boundary;
 * - and when nothing can be found within `TAIL_READ_LIMIT`, this says so by
 *   returning null rather than reading an unbounded amount -- a log that has
 *   been corrupted at the end must not turn every append into a full scan.
 */
export function readLastRecord(path: string): TailRead | null {
  if (!existsSync(path)) return null;
  const size = statSync(path).size;
  if (size === 0) return null;

  const fd = openSync(path, "r");
  try {
    const block = 64 * 1024;
    let end = size;
    let carry = "";
    let bytesRead = 0;

    while (end > 0 && bytesRead < TAIL_READ_LIMIT) {
      const length = Math.min(block, end);
      const start = end - length;
      const buffer = Buffer.allocUnsafe(length);
      readSync(fd, buffer, 0, length, start);
      bytesRead += length;
      /*
       * The block may begin in the middle of a multi-byte character. Only the
       * portion after the first newline is guaranteed to decode correctly, and
       * that is all this looks at: anything before it belongs to a line that
       * will be examined on the next, earlier block.
       */
      const text = buffer.toString("utf8") + carry;
      const lines = text.split("\n");
      carry = lines.shift() ?? "";
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (line.length === 0) continue;
        try {
          const parsed = JSON.parse(line) as AuditRecord;
          if (typeof parsed.hash === "string" && typeof parsed.seq === "number") {
            return { hash: parsed.hash, seq: parsed.seq, bytesRead };
          }
        } catch {
          // A torn trailing line: keep looking backwards.
        }
      }
      end = start;
      // At the start of the file the carry is a whole line, not a fragment.
      if (end === 0 && carry.trim().length > 0) {
        try {
          const parsed = JSON.parse(carry.trim()) as AuditRecord;
          if (typeof parsed.hash === "string" && typeof parsed.seq === "number") {
            return { hash: parsed.hash, seq: parsed.seq, bytesRead };
          }
        } catch {
          /* nothing usable */
        }
      }
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

function readTail(path: string): { hash: string; seq: number } | null {
  const found = readLastRecord(path);
  return found ? { hash: found.hash, seq: found.seq } : null;
}

/** Exclusive lock around the read-tail/append critical section. */
function withLock<T>(path: string, fn: () => T): T {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + 5000;
  let fd: number | undefined;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Reclaim a lock left behind by a process that died mid-append.
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 10_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for audit lock at ${lockPath}`);
      // Busy-wait briefly; the critical section is a few milliseconds long.
      const spinUntil = Date.now() + 5;
      while (Date.now() < spinUntil) {
        /* spin */
      }
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
      unlinkSync(lockPath);
    } catch {
      /* best effort */
    }
  }
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly count: number;
  readonly problems: readonly { readonly line: number; readonly message: string }[];
  /**
   * The hash of the last record: this log's head. Worth writing down
   * somewhere the log's owner does not control, because it is the only thing
   * that detects the end of the log being cut off.
   */
  readonly head?: string | undefined;
  /** Where an expected head was found, as a record number, when one was given. */
  readonly headPosition?: number | undefined;
}

export interface VerifyOptions {
  /**
   * A head hash recorded earlier, somewhere else.
   *
   * Checked by finding it in the chain. Finding it anywhere means every
   * record up to it is still present and unaltered; not finding it means
   * either that it never came from this log or that the records carrying it
   * are gone. A chain cannot tell those apart from the inside, and neither
   * can this -- it reports both as what they are: the recorded head is not
   * here.
   */
  readonly expectHead?: string | undefined;
}

/**
 * Walks the chain and reports the first point at which it stops being
 * consistent: a modified record, a removed one, or a reordered one.
 */
export function verifyAuditLog(path: string, options: VerifyOptions = {}): VerifyResult {
  const full = expandPath(path);
  const problems: { line: number; message: string }[] = [];
  if (!existsSync(full)) {
    return {
      ok: false,
      count: 0,
      problems: [
        {
          line: 0,
          message:
            `no audit log at ${full}` +
            (options.expectHead === undefined
              ? ""
              : `, so the recorded head ${short(options.expectHead)} cannot be found in it. A log that ` +
                `existed and does not now is an incident, not an absence.`)
        }
      ]
    };
  }
  const lines = readFileSync(full, "utf8").split("\n");
  let prevHash = GENESIS_HASH;
  let expectedSeq = 0;
  let count = 0;
  let headPosition: number | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    const lineNo = i + 1;
    let record: AuditRecord;
    try {
      record = JSON.parse(line) as AuditRecord;
    } catch (err) {
      problems.push({ line: lineNo, message: `unparseable JSON: ${(err as Error).message}` });
      continue;
    }
    count++;

    if (record.seq !== expectedSeq) {
      problems.push({
        line: lineNo,
        message: `sequence gap: expected seq ${expectedSeq}, found ${record.seq} (a record was removed or reordered)`
      });
    }
    if (record.prev_hash !== prevHash) {
      problems.push({
        line: lineNo,
        message: `chain break: prev_hash ${short(record.prev_hash)} does not match the previous record's hash ${short(prevHash)}`
      });
    }
    const recomputed = computeHash({ ...record, hash: undefined } as unknown as Omit<AuditRecord, "hash">);
    if (recomputed !== record.hash) {
      problems.push({
        line: lineNo,
        message: `record altered: stored hash ${short(record.hash)} but contents hash to ${short(recomputed)}`
      });
    }
    prevHash = record.hash;
    expectedSeq = record.seq + 1;
    if (options.expectHead !== undefined && record.hash === options.expectHead) headPosition = count - 1;
  }

  const head = count > 0 && prevHash !== GENESIS_HASH ? prevHash : undefined;

  if (options.expectHead !== undefined && headPosition === undefined) {
    /*
     * The one failure a chain cannot find on its own. Everything still in the
     * file may verify perfectly; what the recorded head proves is that
     * something which used to be in it still is.
     */
    problems.push({
      line: count,
      message:
        `the recorded head ${short(options.expectHead)} is not in this log. Either records have been ` +
        `removed from the end -- which a chain cannot detect on its own, because what remains still ` +
        `verifies -- or that head came from a different log. Treat it as an incident.`
    });
  }

  return {
    ok: problems.length === 0,
    count,
    problems,
    ...(head !== undefined ? { head } : {}),
    ...(headPosition !== undefined ? { headPosition } : {})
  };
}

function short(h: string | undefined): string {
  return typeof h === "string" ? h.slice(0, 12) : String(h);
}

export function readAuditLog(path: string): AuditRecord[] {
  const full = expandPath(path);
  if (!existsSync(full)) return [];
  return readFileSync(full, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);
}

export interface AuditQuery {
  readonly decision?: readonly DecisionKind[];
  readonly outcome?: readonly AuditRecord["outcome"][];
  /** Glob over the tool name, same dialect as policy rule patterns. */
  readonly tool?: string;
  readonly component?: readonly string[];
  /**
   * Records from these components are left out. Several toolboxes write to
   * one log by default (`~/.hmcp/audit.jsonl`), so one toolbox's view leaves
   * out the records its neighbours wrote there, while keeping its own and
   * the console's.
   */
  readonly excludeComponent?: readonly string[];
  /**
   * Whose data the call touched.
   *
   * One log file holds every tenant's records — the hash chain is per file, so
   * splitting it is not free — which makes this the only way to read one
   * tenant's history out of it. `""` selects records from a deployment with no
   * tenant configured, and from anything written before the field was set.
   */
  readonly tenant?: readonly string[];
  readonly actor?: readonly string[];
  /** Inclusive ISO 8601 bounds on `ts`. */
  readonly since?: string;
  readonly until?: string;
  /** Only records with a lower `seq`; the cursor for paging backwards. */
  readonly beforeSeq?: number;
  readonly limit?: number;
  /**
   * Anything refused, or anything that did not run to completion. Kept as one
   * flag rather than expressed through `decision`/`outcome` because it is an
   * OR of the two, and because it is the question a reviewer actually asks.
   */
  readonly noteworthy?: boolean;
}

/**
 * Records that are a note beside a decision rather than a decision: the
 * Claude Code guard's "this name only looks like the toolbox's", written next
 * to the record of what was decided. Counting the note too would list one
 * refusal twice.
 */
const NOTE_RULES: ReadonlySet<string> = new Set(["guard.lookalike-toolbox"]);

/**
 * Anything refused, or anything that did not complete. A relayed call is
 * neither: it was let through, and what became of it is its own record.
 */
export function isNoteworthy(record: AuditRecord): boolean {
  if (NOTE_RULES.has(record.rule_id)) return false;
  return record.decision === "deny" || (record.outcome !== "completed" && record.outcome !== "relayed");
}

export interface AuditPage {
  /** Newest first. */
  readonly records: AuditRecord[];
  /** Pass as `beforeSeq` for the next page, or null at the start of the log. */
  readonly nextCursor: number | null;
  readonly scanned: number;
  /** Lines that could not be parsed. Reported rather than thrown on. */
  readonly malformed: number;
}

const QUERY_CHUNK = 64 * 1024;
const QUERY_LIMIT_CAP = 1000;

/**
 * Bounded, newest-first query over the log.
 *
 * `readAuditLog` parses the whole file and throws on the first malformed line,
 * which makes it unusable for a long-running reader: a console asking for the
 * last 50 records should not pay for a 200MB log, and one torn line should not
 * hide every record around it. This scans backwards in fixed chunks and stops
 * as soon as the limit is met, so the cost is proportional to what was asked
 * for rather than to the size of the log.
 *
 * Chunk boundaries are handled as bytes, not text: a partial line is carried
 * over as a Buffer so a multi-byte character split across two reads is decoded
 * once, intact.
 */
export function queryAuditLog(path: string, query: AuditQuery = {}): AuditPage {
  const full = expandPath(path);
  if (!existsSync(full)) return { records: [], nextCursor: null, scanned: 0, malformed: 0 };

  const limit = Math.min(Math.max(query.limit ?? 100, 1), QUERY_LIMIT_CAP);
  const records: AuditRecord[] = [];
  let scanned = 0;
  let malformed = 0;

  const fd = openSync(full, "r");
  try {
    let pos = statSync(full).size;
    let carry = Buffer.alloc(0);

    while (pos > 0 && records.length < limit) {
      const len = Math.min(QUERY_CHUNK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, pos);
      const combined = Buffer.concat([buf, carry]);

      let start = 0;
      if (pos > 0) {
        // The first line in this window begins earlier in the file; hold its
        // bytes back until the chunk containing its start has been read.
        const nl = combined.indexOf(0x0a);
        if (nl === -1) {
          carry = combined;
          continue;
        }
        carry = combined.subarray(0, nl);
        start = nl + 1;
      } else {
        carry = Buffer.alloc(0);
      }

      const lines = combined.subarray(start).toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0 && records.length < limit; i--) {
        const line = lines[i]!;
        if (line.trim().length === 0) continue;
        scanned++;
        let record: AuditRecord;
        try {
          record = JSON.parse(line) as AuditRecord;
        } catch {
          malformed++;
          continue;
        }
        if (matchesQuery(record, query)) records.push(record);
      }
    }
  } finally {
    closeSync(fd);
  }

  // A short page means the backwards scan ran out of log, so there is nothing
  // older to fetch. A full page means there may be more, even if this pass
  // happened to read as far as byte zero: the loop stops at the limit, not at
  // the start of the file. Reporting "reached the start" from `pos === 0` would
  // silently truncate paging whenever a whole log fit in one chunk.
  const oldest = records[records.length - 1];
  const nextCursor = records.length < limit || !oldest ? null : oldest.seq;
  return { records, nextCursor, scanned, malformed };
}

function matchesQuery(record: AuditRecord, q: AuditQuery): boolean {
  if (q.beforeSeq !== undefined && !(record.seq < q.beforeSeq)) return false;
  if (q.noteworthy && !isNoteworthy(record)) return false;
  if (q.decision && !q.decision.includes(record.decision)) return false;
  if (q.outcome && !q.outcome.includes(record.outcome)) return false;
  if (q.component && !q.component.includes(record.component)) return false;
  if (q.excludeComponent && q.excludeComponent.includes(record.component)) return false;
  if (q.tenant && !q.tenant.includes(record.tenant ?? "")) return false;
  if (q.actor && !q.actor.includes(record.actor)) return false;
  if (q.tool && !globMatch(q.tool, record.tool)) return false;
  // ISO 8601 UTC strings order lexicographically, which is why the log stores
  // them that way.
  if (q.since && record.ts < q.since) return false;
  if (q.until && record.ts > q.until) return false;
  return true;
}
