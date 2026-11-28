import type { DatabaseSync } from "node:sqlite";
import { TOOL_INVENTORY_SCHEMA } from "./inventory.js";
import { RUNTIME_STATE_SCHEMA } from "./runtime-state.js";
import { TOOL_CHANGE_SCHEMA, TOOL_PIN_SCHEMA } from "./pins.js";

/**
 * Schema versioning for the approvals database.
 *
 * Until this existed the whole schema lifecycle was four `CREATE TABLE IF NOT
 * EXISTS` statements, which is fine for adding a *table* and silently useless
 * for adding a *column*: the statement is a no-op against a table that already
 * exists, so an upgraded binary would open an old database, see none of its
 * new columns, and fail at the first query with `no such column`. Nothing
 * would have detected it and nothing would have repaired it.
 *
 * `PRAGMA user_version` is the version counter. It is an integer SQLite keeps
 * in the database header, it costs nothing to read, and — the reason it is the
 * right choice here rather than a bookkeeping table — it is transactional, so
 * a migration and the stamp that records it commit or roll back together.
 * There is no window in which the work is done but the version says otherwise.
 */

/**
 * Adds a column unless the table already has it.
 *
 * `ALTER TABLE ... ADD COLUMN` throws on a duplicate, which would abort the
 * migration and leave the version stamp behind it — a database that fails to
 * open on every subsequent start. A column add is naturally idempotent and
 * this makes it so, which matters whenever the schema and the stamp disagree:
 * a database created fresh at the latest schema but carrying an older
 * `user_version`, or one opened by two builds in either order.
 */
function addColumn(db: DatabaseSync, table: string, column: string, decl: string): void {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  if (existing.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/** One step. `up` runs inside a transaction that also stamps the version. */
interface Migration {
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

/**
 * Index + 1 is the version a migration produces, so this array is append-only:
 * editing a published entry changes what a version *means* on databases that
 * already claim it.
 */
const MIGRATIONS: readonly Migration[] = [
  {
    name: "scope approvals, grants and exposure by component and tenant",
    up(db) {
      /*
       * `approvals` and `standing_grants` never carried a server identity at
       * all, let alone a tenant, so every query against them returned every
       * row in a database that is shared between servers by default. Two
       * columns with a constant default is a cheap ALTER; SQLite allows it
       * precisely because no existing row has to be rewritten.
       */
      for (const table of ["approvals", "standing_grants"]) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN component TEXT NOT NULL DEFAULT ''`);
        db.exec(`ALTER TABLE ${table} ADD COLUMN tenant TEXT NOT NULL DEFAULT ''`);
      }

      // The old indexes lead with the columns that are now the least
      // selective, so they are replaced rather than supplemented.
      db.exec("DROP INDEX IF EXISTS approvals_binding");
      db.exec("DROP INDEX IF EXISTS approvals_state");
      db.exec("DROP INDEX IF EXISTS grants_active");
      db.exec(
        "CREATE INDEX approvals_binding ON approvals (component, tenant, binding_hash, state)"
      );
      db.exec("CREATE INDEX approvals_state ON approvals (component, tenant, state, created_at)");
      db.exec(
        "CREATE INDEX grants_active ON standing_grants (component, tenant, state, expires_at)"
      );

      /*
       * `tool_exposure` needs its PRIMARY KEY widened from (component, tool)
       * to (component, tenant, tool), and SQLite cannot alter a primary key in
       * place — the table has to be rebuilt. Safe to do bluntly here because
       * the schema has no foreign keys, views or triggers pointing at it, so
       * there is nothing for the rename to leave dangling.
       */
      db.exec(`
        CREATE TABLE tool_exposure_new (
          component TEXT NOT NULL,
          tenant    TEXT NOT NULL DEFAULT '',
          tool      TEXT NOT NULL,
          reason    TEXT NOT NULL,
          set_at    INTEGER NOT NULL,
          set_by    TEXT NOT NULL,
          PRIMARY KEY (component, tenant, tool)
        )
      `);
      db.exec(`
        INSERT INTO tool_exposure_new (component, tenant, tool, reason, set_at, set_by)
        SELECT component, '', tool, reason, set_at, set_by FROM tool_exposure
      `);
      db.exec("DROP TABLE tool_exposure");
      db.exec("ALTER TABLE tool_exposure_new RENAME TO tool_exposure");

      /*
       * `runtime_state` is deliberately untouched. Its columns are pid,
       * started_at, last_seen and the policy digest: that is the liveness of
       * an operating-system process, and one hosted gateway process serves
       * every tenant at once. Tenants do not have processes, so a tenant
       * column there would be the wrong axis and would cost a second rebuild
       * to say nothing.
       */
    }
  },
  {
    name: "create runtime_state for databases versioned before it existed",
    up(db) {
      /*
       * The table arrived after versioning did, so a database already stamped
       * version 1 was never given it and the console failed on first read with
       * `no such table`. Fresh databases get it from `createLatest`; this is
       * the same statement for the ones that do not.
       */
      db.exec(RUNTIME_STATE_SCHEMA);
    }
  },
  {
    name: "create tool_inventory so a gateway can publish the surface it serves",
    up(db) {
      /*
       * New table, so the same two-line shape as the migration above: fresh
       * databases get it from `createLatest`, and this is the statement for the
       * ones already stamped at an earlier version.
       *
       * Nothing is backfilled, and there is nothing that could be: the rows
       * describe what a *running* process is serving, and the only honest answer
       * for a gateway that has not started since this build is "unknown". A
       * reader already has to treat an absent inventory that way, because a
       * gateway may have exited.
       */
      db.exec(TOOL_INVENTORY_SCHEMA);
    }
  },
  {
    name: "record on each approval why it was held and under which bounds",
    up(db) {
      /*
       * A pending approval said what the call was and never said why it was
       * being asked about. Once an argument bound can *hold* a call rather
       * than only refuse it, the reviewer's question becomes "which bound did
       * this exceed, and by how much" — and the answer was nowhere, because
       * `args_redacted` truncates arrays at 100 and collapses anything past
       * depth 12, so the bounded value itself may not be in the row at all.
       *
       * `rule_id` and `policy_digest` are the other half: which rule held the
       * call, and which policy text that rule came from. Without them an
       * auditor reading a past grant cannot say what the bounds were at the
       * time, only what they are now.
       *
       * Nullable with no default, because for a row written before this
       * migration the honest answer is "not recorded" and not "none".
       */
      addColumn(db, "approvals", "violations", "TEXT");
      addColumn(db, "approvals", "rule_id", "TEXT");
      addColumn(db, "approvals", "policy_digest", "TEXT");
    }
  },
  {
    name: "stamp each approval with the binding scheme it was written under",
    up(db) {
      /*
       * `bindingHash` changed framing: the tool and the arguments became
       * separate fields of one canonical document instead of being
       * concatenated into the digest, so that no tool name could stand in for
       * a different call. Every digest therefore changed.
       *
       * Without this column that would silently strand every approval already
       * in flight. A reviewer approves a call, the binary is upgraded, the
       * agent retries with identical arguments, and the retry computes a digest
       * that matches nothing -- so the call is asked about again. Teaching an
       * agent that retrying produces a second prompt is the opposite of what
       * approvals are for.
       *
       * `DEFAULT 1` is correct for every existing row by definition: they can
       * only have been written under the old framing. New rows write the
       * current version explicitly, and redemption compares a digest only
       * against rows stamped with the scheme that digest came from.
       */
      addColumn(db, "approvals", "binding_version", "INTEGER NOT NULL DEFAULT 1");
    }
  },
  {
    name: "record on each approval which arguments broke a bound",
    up(db) {
      /*
       * `violations` already says *why* a call was held, as prose for a
       * reviewer. This says *which arguments* it was held over, as paths: what
       * a reviewer needs in order to say "and allow calls like this", because
       * the grant that remembers their answer has to bound exactly those
       * arguments and no others.
       *
       * NULL on every existing row, which means "not recorded" and not
       * "none". Nothing is backfilled: the paths cannot be recovered from the
       * prose, and a guess here would become the bounds of a pre-approval.
       */
      addColumn(db, "approvals", "held_args", "TEXT");
    }
  },
  {
    name: "pin what each upstream advertised, so a change to it can be noticed",
    up(db) {
      /*
       * A new table, so `CREATE TABLE IF NOT EXISTS` would have been enough
       * on its own -- but a database opened by this build and then by an
       * older one and then by this one again must still arrive here, and the
       * version stamp is what guarantees that.
       *
       * Nothing is backfilled. Every tool is "first seen" on the next start,
       * which is the honest state: this gateway has no record of what the
       * upstream said before today, and inventing one would mean reporting no
       * change where it cannot know.
       */
      db.exec(TOOL_PIN_SCHEMA);
    }
  },
  {
    name: "publish the changed contracts a gateway is holding, so the console can review them",
    up(db) {
      /*
       * A new table, for the same reason as the inventory: the console is a
       * separate process and could only learn of a changed tool from the audit
       * log, which says that it changed and not what to accept.
       *
       * Nothing is backfilled. A change is pending only in a running gateway's
       * memory, and the next one to start will publish what it finds.
       */
      db.exec(TOOL_CHANGE_SCHEMA);
    }
  },
  {
    name: "let a remembered approval cover only the arguments that were approved",
    up(db) {
      /*
       * "Approve and don't ask again" pinned each value the approved call
       * sent, and let through any argument it had not sent: approving a push
       * of a branch released the same push with `force: true` (R2 N4). A
       * closed grant covers only calls whose every argument it names.
       *
       * 0 on every existing row: a grant written before this was made under
       * the old meaning, and closing it now would quietly change what someone
       * already agreed to -- in the safe direction, but a grant that stops
       * matching is one more question nobody expected. Remembered grants last
       * at most a day by default, so the old ones age out.
       */
      addColumn(db, "standing_grants", "closed", "INTEGER NOT NULL DEFAULT 0");
    }
  }
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.length;

function userVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

/** Whether this database predates versioning, as opposed to being empty. */
function hasLegacyTables(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='approvals'").get();
  return row !== undefined;
}

/**
 * Brings one database up to `LATEST_SCHEMA_VERSION`.
 *
 * `createLatest` is the caller's "fresh database" path: the current
 * `CREATE TABLE` statements, at their newest shape. It matters that a fresh
 * database takes that path rather than replaying history, because replaying
 * would mean every migration has to stay runnable against the schema of its
 * own era for ever.
 *
 * The awkward case this has to get right is that a brand-new database and one
 * written before versioning existed *both* report version 0. They are told
 * apart by looking for a table only the second would have.
 *
 * Concurrency is real here, not theoretical: the default store path is shared,
 * and a console, a CLI and a server may all open it at once. Each step takes
 * the write lock with BEGIN IMMEDIATE and re-reads the version inside the
 * transaction, so a process that loses the race finds the work already done
 * and skips it rather than applying it twice.
 */
export function migrate(db: DatabaseSync, createLatest: (db: DatabaseSync) => void): void {
  const current = userVersion(db);

  if (current > LATEST_SCHEMA_VERSION) {
    /*
     * A newer build has already upgraded this file. Carrying on would mean
     * querying columns this binary does not know about, or worse, writing rows
     * that the newer one will misread. Refusing to open is the honest failure:
     * it names the cause, where `no such column` three calls later does not.
     */
    throw new Error(
      `approvals database is at schema version ${current}, but this build only understands ` +
        `${LATEST_SCHEMA_VERSION}. It was written by a newer hardened-mcp; upgrade this one.`
    );
  }

  if (current === 0 && !hasLegacyTables(db)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-check under the lock: another process may have created it meanwhile.
      if (userVersion(db) === 0 && !hasLegacyTables(db)) {
        createLatest(db);
        db.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION}`);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return;
  }

  for (let version = current; version < LATEST_SCHEMA_VERSION; version++) {
    const migration = MIGRATIONS[version]!;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (userVersion(db) !== version) {
        // Someone else applied this step while we waited for the lock.
        db.exec("ROLLBACK");
        continue;
      }
      migration.up(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(
        `approvals database migration ${version + 1} ("${migration.name}") failed: ` +
          `${(err as Error).message}`
      );
    }
  }
}
