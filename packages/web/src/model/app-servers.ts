import { homedir } from "node:os";
import { resolve } from "node:path";
import { SecretStore, expandPath, readRegistry } from "hmcp-core";
import { importCandidates, readBackup, runsToolbox, scopeTargets, type ImportCandidate, type Scope, type ScopeTarget } from "hmcp-gateway";
import { readLiveImportRecord } from "./import-record.js";

/**
 * What an AI app has, for the Connections page: the servers in its own
 * settings (and, for Claude Desktop, its extensions), whether each could come
 * into the toolbox it is connected to, and what an earlier "Bring in
 * servers" brought.
 *
 * Names only, ever. The app's file holds each server's command line, address
 * and keys; none of that is in what this returns, only what a person needs to
 * recognise a server and decide.
 */

/** The toolbox an app was connected to from the console, when it was. */
export interface AttachedTo {
  readonly gatewayId: string;
  readonly entryName: string;
  readonly configPath: string;
}

export interface AppServer {
  /** The entry's name in the app, or the extension's display name. */
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse";
  readonly source: "config" | "extension";
  readonly importable: boolean;
  readonly reason?: string;
  /** The toolbox already has a server that runs the same program or reaches the same address. */
  readonly inToolbox?: string;
  /** The name it would have in the toolbox. */
  readonly upstreamName?: string;
  /** The settings (env or header names) whose values would go into the locked keys. */
  readonly keysLocked: readonly string[];
  /** Its address is on this computer or the local network, which needs confirming. */
  readonly needsLocalHttp: boolean;
  readonly extensionId?: string;
  /** Extensions only: switched on in Claude. */
  readonly enabled?: boolean;
}

/**
 * How this app is connected, so its card can say what to do: from the console
 * and still running the toolbox; the older way (adopt); from the console but
 * with the toolbox's entry gone from the app; or to a toolbox no longer in
 * the console's list. Null when the console did not connect it.
 */
export type ConnectionKind = "console" | "adopt" | "entry-missing" | "toolbox-missing";

export interface AppServersInfo {
  readonly attachedTo: { readonly gatewayId: string; readonly entryName: string } | null;
  readonly connection: ConnectionKind | null;
  readonly servers: readonly AppServer[];
  readonly imported: readonly { readonly name: string; readonly upstream: string; readonly source: "config" | "extension" }[];
  readonly canUndoImport: boolean;
}

export function targetFor(scope: Scope, cwd: string, home: string = homedir()): ScopeTarget {
  return scopeTargets({ cwd, home }).find((t) => t.scope === scope)!;
}

/**
 * The toolbox this app was connected to with "Connect" in the console: its
 * undo record generated no files (adopt's would have) and names a toolbox
 * still in the console's list. The record must be this scope's own --
 * Claude Code's `user` and `local` share one file -- and the app's settings
 * here must still run that toolbox: `local`'s record is shared by every
 * project, and an entry deleted by hand leaves the record behind.
 */
export function attachedTo(target: ScopeTarget, registryPath: string, at: { cwd: string; home: string }): AttachedTo | null {
  const state = connectionState(target, registryPath, at);
  return state.kind === "console" ? state.attached : null;
}

/** Which `ConnectionKind` this app's connection is, with the toolbox when it is one servers can be brought into. */
export function connectionState(
  target: ScopeTarget,
  registryPath: string,
  at: { cwd: string; home: string }
): { kind: ConnectionKind | null; attached: AttachedTo | null } {
  let backup;
  try {
    backup = readBackup(target);
  } catch {
    return { kind: null, attached: null };
  }
  if (!backup || backup.scope !== target.scope) return { kind: null, attached: null };
  if (backup.generated.length > 0) return { kind: "adopt", attached: null };
  let row;
  try {
    row = backup.registry_id ? readRegistry(registryPath).servers.find((s) => s.id === backup.registry_id && s.kind === "gateway") : undefined;
  } catch {
    row = undefined;
  }
  if (!row) return { kind: "toolbox-missing", attached: null };
  const configPath = resolve(expandPath(row.config_path));
  if (!runsToolbox({ scope: target.scope, cwd: at.cwd, home: at.home }, backup.gateway_entry_name, configPath)) {
    return { kind: "entry-missing", attached: null };
  }
  return { kind: "console", attached: { gatewayId: row.id, entryName: backup.gateway_entry_name, configPath } };
}

/** One candidate as the browser may see it. */
export function appServer(c: ImportCandidate): AppServer {
  return {
    name: c.name,
    transport: c.transport,
    source: c.source,
    importable: c.importable,
    ...(c.reason !== undefined ? { reason: c.reason } : {}),
    ...(c.inToolbox !== undefined ? { inToolbox: c.inToolbox } : {}),
    ...(c.upstreamName !== undefined ? { upstreamName: c.upstreamName } : {}),
    keysLocked: [...c.keySettings],
    needsLocalHttp: c.needsLocalHttp,
    ...(c.source === "extension" ? { extensionId: c.key, enabled: c.enabled ?? true } : {})
  };
}

/**
 * Everything the Connections page shows about one app's own servers. A file
 * that can't be read gives an empty list: the app's row already says why.
 */
export function appServersFor(scope: Scope, cwd: string, registryPath: string): AppServersInfo {
  const home = homedir();
  const target = targetFor(scope, cwd, home);
  const state = connectionState(target, registryPath, { cwd, home });
  const attached = state.attached;
  let candidates: readonly ImportCandidate[] = [];
  try {
    candidates = importCandidates({
      scope,
      cwd,
      home,
      // Read only, to tell whether the toolbox's copy of a server uses the same key as the app's.
      secrets: new SecretStore(),
      ...(attached ? { gatewayConfigPath: attached.configPath, entryName: attached.entryName } : {})
    }).candidates;
  } catch {
    // A toolbox whose files don't load still has an app whose servers can be listed.
    try {
      candidates = importCandidates({ scope, cwd, home, ...(attached ? { entryName: attached.entryName } : {}) }).candidates;
    } catch {
      candidates = [];
    }
  }
  let record;
  try {
    // Read whether or not the app is connected now: a record left by a connection undone elsewhere is tidied away here.
    record = readLiveImportRecord(registryPath, target);
  } catch {
    record = undefined;
  }
  const items = record && record.gateway_id === attached?.gatewayId ? record.items : [];
  return {
    attachedTo: attached ? { gatewayId: attached.gatewayId, entryName: attached.entryName } : null,
    connection: state.kind,
    servers: candidates.map(appServer),
    imported: items.map((i) => ({ name: i.name, upstream: i.upstream, source: i.source })),
    canUndoImport: items.length > 0
  };
}
