import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { expandPath, sha256, type RegistryEntry } from "hmcp-core";
import { readBackup, type ScopeTarget } from "hmcp-gateway";

/**
 * What one-click "Connect your AI app" did, so its Undo takes back exactly
 * that: the toolbox only if this made it (and it is still as made), the
 * app's connection only if this made it, the guard only if this turned it
 * on, and only the servers this brought in.
 *
 * One file per app, beside the console's list. Names, paths and digests
 * only; nothing in it is a secret.
 *
 * A note is believed only while it describes the connection that is really
 * there: the app's own undo record must name the same toolbox, under the same
 * entry name, made at the same moment. A connection undone and made again
 * some other way leaves a note that no longer matches, and it is ignored.
 */

const NoteItemSchema = z
  .object({
    key: z.string().min(1),
    source: z.enum(["config", "extension"]),
    upstream: z.string().min(1),
    added: z.boolean(),
    digest: z.string().optional()
  })
  .strict();
export type NoteItem = z.infer<typeof NoteItemSchema>;

const CreatedSchema = z
  .object({
    id: z.string().min(1),
    configPath: z.string().min(1),
    policyPath: z.string().min(1),
    dir: z.string().min(1),
    createdDir: z.boolean(),
    files: z.array(z.string()),
    /** gateway.yaml and policy.yaml as this left them, so Undo can tell they were changed since. */
    digests: z.object({ gateway: z.string().min(1), policy: z.string().min(1) }).strict()
  })
  .strict();
export type CreatedToolbox = z.infer<typeof CreatedSchema>;

export const AppNoteSchema = z
  .object({
    version: z.literal(2),
    app: z.string().min(1),
    scope: z.string().min(1),
    config_path: z.string().min(1),
    gateway_id: z.string().min(1),
    /** The app's undo record as it stood after connecting: what ties this note to that connection. */
    backup: z.object({ entry_name: z.string().min(1), created_at: z.string().min(1) }).strict(),
    connected_here: z.boolean(),
    created_toolbox: CreatedSchema.nullable(),
    /** The guard this turned on: where, and which toolbox it checks against. */
    guard: z.object({ settings_path: z.string().min(1), config_path: z.string().min(1) }).strict().nullable(),
    /** The servers this brought in or took out of the app, and nothing earlier. */
    items: z.array(NoteItemSchema),
    connected_at: z.string()
  })
  .strict();
export type AppNote = z.infer<typeof AppNoteSchema>;

function notesDir(registryPath: string): string {
  return join(dirname(registryPath), "connect-apps");
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function notePath(registryPath: string, appId: string): string {
  if (!APP_ID.test(appId)) throw new Error(`"${appId}" is not an app id`);
  return join(notesDir(registryPath), `${appId}.json`);
}

/** The note as written, or undefined when there is none or it can't be read. Not yet checked against the connection. */
export function readNote(registryPath: string, appId: string): AppNote | undefined {
  const path = notePath(registryPath, appId);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = AppNoteSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success && parsed.data.app === appId ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function allNotes(registryPath: string): AppNote[] {
  const dir = notesDir(registryPath);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readNote(registryPath, f.slice(0, -".json".length)))
    .filter((n): n is AppNote => n !== undefined);
}

/** Atomic and 0600, like the console's other notes. */
export function writeNote(registryPath: string, note: AppNote): void {
  AppNoteSchema.parse(note);
  const path = notePath(registryPath, note.app);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(note, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort: Windows has no such modes */
  }
  renameSync(tmp, path);
}

export function deleteNote(registryPath: string, appId: string): void {
  const path = notePath(registryPath, appId);
  if (existsSync(path)) unlinkSync(path);
}

/** The app's undo record as a note records it, or null when there is none for this scope. */
export function backupStamp(target: ScopeTarget): AppNote["backup"] | null {
  try {
    const b = readBackup(target);
    return b && b.scope === target.scope ? { entry_name: b.gateway_entry_name, created_at: b.created_at } : null;
  } catch {
    return null;
  }
}

/** Whether a note still describes the connection that is really there. */
export function noteMatches(note: AppNote, target: ScopeTarget): boolean {
  if (note.scope !== target.scope || note.config_path !== target.path) return false;
  try {
    const b = readBackup(target);
    return (
      b !== undefined &&
      b.scope === target.scope &&
      b.registry_id === note.gateway_id &&
      b.gateway_entry_name === note.backup.entry_name &&
      b.created_at === note.backup.created_at
    );
  } catch {
    return false;
  }
}

/** A file's bytes as a digest; "missing" when it isn't there. */
function fileDigest(path: string): string {
  try {
    return sha256(readFileSync(path, "utf8"));
  } catch {
    return "missing";
  }
}

export function toolboxDigests(configPath: string, policyPath: string): CreatedToolbox["digests"] {
  return { gateway: fileDigest(configPath), policy: fileDigest(policyPath) };
}

/** Both files exactly as the note last left them. */
export function unchangedSinceMade(created: CreatedToolbox): boolean {
  const now = toolboxDigests(created.configPath, created.policyPath);
  return now.gateway === created.digests.gateway && now.policy === created.digests.policy;
}

/**
 * Whether the files a note says to delete are a console-made toolbox's own
 * and nothing else: gateway.yaml and policy.yaml in one folder directly under
 * ~/.hmcp/gateways (where a new toolbox is always made), and the toolbox the
 * console's list has under that id. A note edited by hand can't point a
 * delete anywhere else.
 */
export function safeToDelete(created: CreatedToolbox, row: RegistryEntry | undefined): boolean {
  const dir = resolve(created.dir);
  const config = resolve(created.configPath);
  const policy = resolve(created.policyPath);
  const own = new Set([join(dir, "gateway.yaml"), join(dir, "policy.yaml")]);
  return (
    row !== undefined &&
    row.kind === "gateway" &&
    row.id === created.id &&
    resolve(expandPath(row.config_path)) === config &&
    dirname(config) === dir &&
    config === join(dir, "gateway.yaml") &&
    policy === join(dir, "policy.yaml") &&
    created.files.every((f) => own.has(resolve(f))) &&
    dirname(dir) === resolve(homedir(), ".hmcp", "gateways")
  );
}

/* ------------------------------------------------- the other undo paths */

/** "Undo connection" on the Connections page: that app's note goes, since its connection did. */
export function dropNotesForApp(registryPath: string, target: ScopeTarget): void {
  for (const n of allNotes(registryPath)) if (n.scope === target.scope && n.config_path === target.path) deleteNote(registryPath, n.app);
}

/** A toolbox removed from the console: every note about it goes. */
export function dropNotesForToolbox(registryPath: string, gatewayId: string): void {
  for (const n of allNotes(registryPath)) if (n.gateway_id === gatewayId) deleteNote(registryPath, n.app);
}

/**
 * The guard turned off on its own page: no note may turn it off again later.
 * Only that part of the note goes; the rest still describes a connection that
 * is there.
 */
export function dropGuardFromNotes(registryPath: string, settingsPath: string): void {
  for (const n of allNotes(registryPath)) {
    if (n.guard && resolve(n.guard.settings_path) === resolve(settingsPath)) writeNote(registryPath, { ...n, guard: null });
  }
}
