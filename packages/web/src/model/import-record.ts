import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { canonicalJson, expandPath, readRegistry, sha256 } from "hmcp-core";
import { loadGatewayConfig, readBackup, type ScopeTarget, type Upstream } from "hmcp-gateway";

/**
 * What one "Bring in servers" did, so its Undo can take back exactly that.
 *
 * Kept by the console, beside its list of toolboxes, rather than in the app's
 * undo record: that record's shape is shared with `adopt --revert` and older
 * builds, and is strict. The servers' own entries -- keys and all -- are in
 * the app's undo record already (its `replaced` map); this file holds only
 * names: which entry became which server, which locked keys the import made,
 * and where each came from. Nothing in it is a secret, and it is still
 * readable by its owner only, like everything else under `~/.hmcp`.
 *
 * One file per app settings location (`local` has one per project, inside
 * the same `~/.claude.json`), named by a hash so no path from another
 * program's file becomes a file name here.
 */

export const ImportItemSchema = z
  .object({
    /** The entry's name in the app, or the extension's id. */
    key: z.string().min(1),
    /** What a person knows it by. */
    name: z.string().min(1),
    source: z.enum(["config", "extension"]),
    /** The server it is in the toolbox. */
    upstream: z.string().min(1),
    /** False when the toolbox already had it, and the import only took the app's copy out. */
    added: z.boolean(),
    /** Locked keys this import created for it (names only). */
    keys_created: z.array(z.string()),
    /**
     * What the server ran as it was brought in (`upstreamDigest`), so Undo
     * removes it only while it is still that server: one set up again by
     * hand under the same name is the person's, and stays.
     */
    digest: z.string().optional(),
    /**
     * Already back in the app's settings -- an Undo put it back, then could
     * not take it out of the toolbox -- so a later Undo only takes it out of
     * the toolbox and deletes its keys.
     */
    back_in_app: z.boolean().optional()
  })
  .strict();
export type ImportItem = z.infer<typeof ImportItemSchema>;

export const ImportRecordSchema = z
  .object({
    version: z.literal(1),
    scope: z.string().min(1),
    config_path: z.string().min(1),
    /**
     * Where in that file the servers were (`projects[<folder>].mcpServers`
     * for Claude Code's `local`). Absent in a record from an earlier build of
     * this branch; see `readImportRecord`.
     */
    where: z.string().min(1).optional(),
    gateway_id: z.string().min(1),
    created_at: z.string(),
    items: z.array(ImportItemSchema)
  })
  .strict();
export type ImportRecord = z.infer<typeof ImportRecordSchema>;

/**
 * What a server runs, for "is it still the one the import added": program,
 * arguments, folder and address. Never its settings or keys.
 */
export function upstreamDigest(u: Upstream): string {
  return sha256(
    canonicalJson(u.transport === "stdio" ? { t: "stdio", command: u.command, args: u.args, cwd: u.cwd ?? null } : { t: "http", url: u.url })
  );
}

/** Where the record for this app settings location lives. */
export function importRecordPath(registryPath: string, target: ScopeTarget): string {
  return join(dirname(registryPath), "imports", `${sha256(target.scope, target.path, target.where).slice(0, 32)}.json`);
}

/** The record, or undefined when there is none or it can't be read (then there is nothing this can undo). */
export function readImportRecord(registryPath: string, target: ScopeTarget): ImportRecord | undefined {
  const path = importRecordPath(registryPath, target);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = ImportRecordSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success || parsed.data.scope !== target.scope) return undefined;
    /*
     * A record without `where` is from an earlier build. Its file name is a
     * hash of this very scope, file and place, so it was written for here:
     * the place is filled in rather than the record ignored, which would
     * leave its servers with no Undo.
     */
    if (parsed.data.where !== undefined && parsed.data.where !== target.where) return undefined;
    return { ...parsed.data, where: parsed.data.where ?? target.where };
  } catch {
    return undefined;
  }
}

/** Atomic and 0600, like the app's own undo record. */
export function writeImportRecord(registryPath: string, target: ScopeTarget, record: ImportRecord): void {
  ImportRecordSchema.parse(record);
  const path = importRecordPath(registryPath, target);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort: Windows has no such modes */
  }
  renameSync(tmp, path);
}

export function deleteImportRecord(registryPath: string, target: ScopeTarget): boolean {
  const path = importRecordPath(registryPath, target);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

/**
 * The record as it still stands. The app's undo record is the truth about
 * what was taken out of the app: `adopt --revert` at a terminal, or an older
 * console, puts servers back without knowing this file exists.
 *
 * - The connection itself gone (no undo record, or one for another toolbox):
 *   the whole record goes. Undoing the connection said the servers brought
 *   in stay in the toolbox.
 * - Except that a record naming a toolbox id the console doesn't have, or
 *   beside an undo record that does, is kept as it is: a toolbox whose id
 *   changed is being pointed at its new one (`adoptToolboxId`), and a step
 *   of that left half-done must not lose what Undo needs.
 * - A server the app's record no longer holds is back in the app already.
 *   If the toolbox still has it as the import added it, it is kept, marked
 *   so: an Undo that put it back and then failed on the toolbox must still
 *   be able to take it out of the toolbox and delete its keys. Otherwise it
 *   is dropped.
 */
export function readLiveImportRecord(registryPath: string, target: ScopeTarget): ImportRecord | undefined {
  const rec = readImportRecord(registryPath, target);
  if (!rec) return undefined;
  let backup;
  try {
    backup = readBackup(target);
  } catch {
    // An unreadable record is not evidence that anything was given back.
    return rec;
  }
  if (backup && backup.scope === target.scope && backup.registry_id !== rec.gateway_id) {
    let ids: Set<string>;
    try {
      ids = new Set(readRegistry(registryPath).servers.map((s) => s.id));
    } catch {
      // No list to check against is no evidence the toolbox is another one.
      return rec;
    }
    if (!ids.has(rec.gateway_id) || (backup.registry_id !== undefined && !ids.has(backup.registry_id))) return rec;
  }
  const held = backup && backup.scope === target.scope && backup.registry_id === rec.gateway_id ? backup.replaced : undefined;
  const upstreams = held ? toolboxUpstreams(registryPath, rec.gateway_id) : undefined;
  const items = held
    ? rec.items.flatMap((i) => {
        if (i.source !== "config") return [i];
        if (Object.hasOwn(held, i.key)) {
          // Out of the app again (brought in once more): no longer back in it, so Undo puts it back.
          const { back_in_app: _back, ...rest } = i;
          return [rest];
        }
        // A toolbox that can't be read is no evidence the server left it: kept.
        const still = upstreams === undefined || upstreams.some((u) => u.name === i.upstream && (i.digest === undefined || upstreamDigest(u) === i.digest));
        return i.added && still ? [{ ...i, back_in_app: true }] : [];
      })
    : [];
  if (JSON.stringify(items) === JSON.stringify(rec.items)) return rec;
  try {
    if (items.length === 0) deleteImportRecord(registryPath, target);
    else writeImportRecord(registryPath, target, { ...rec, items });
  } catch {
    /* tidied next time; what is returned is already right */
  }
  return items.length === 0 ? undefined : { ...rec, items };
}

/** The toolbox's servers as its gateway.yaml has them now, or undefined when it can't be read. */
function toolboxUpstreams(registryPath: string, gatewayId: string): readonly Upstream[] | undefined {
  try {
    const row = readRegistry(registryPath).servers.find((s) => s.id === gatewayId);
    return row ? loadGatewayConfig(expandPath(row.config_path)).config.upstreams : undefined;
  } catch {
    return undefined;
  }
}
