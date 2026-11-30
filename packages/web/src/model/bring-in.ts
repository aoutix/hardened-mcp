import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseDocument, stringify } from "yaml";
import { SecretStore, expandPath, parsePolicy, writeAtomically, type Policy, type RegistryEntry } from "hmcp-core";
import {
  ClientConfigError,
  ImportClientError,
  adoptRevert,
  connectClient,
  importCandidates,
  isRemote,
  keyWords,
  moveOutOfClient,
  parseServers,
  planImportSecrets,
  readBackup,
  readClientConfig,
  restartHintFor,
  runsToolbox,
  scopeTargets,
  writeBackup,
  type ImportCandidate,
  type ImportLock,
  type MaterializedDraft,
  type ProbeTool,
  type Scope,
  type ScopeTarget,
  type Upstream
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { HttpError, conflict, unprocessable } from "../http.js";
import { loadServer, type LoadedServer } from "./server.js";
import {
  applyPolicyChanges,
  commitGatewayText,
  egressChangesFor,
  gatewayLoosens,
  parseGatewayText,
  readGatewayFile,
  refuseIfOverridesOff,
  sameExcept,
  unchangedBatch,
  type PolicyBatchResult,
  type PolicyChange
} from "./gateway-config.js";
import { runProbe, scratchPolicy, scratchSecretStore, scrubSecrets, withProbeSlot } from "./probe.js";
import { readImportRecord, readLiveImportRecord, upstreamDigest, writeImportRecord, type ImportItem } from "./import-record.js";
import { recordedToolbox, targetFor } from "./app-servers.js";
import { toolboxLabel } from "./toolbox-label.js";
import { localLoosens, planNewToolbox, removeNewToolbox, writeNewToolbox, type NewToolbox, type NewToolboxPlan } from "./new-toolbox.js";
import { LABELS, gatewayAudit, launchOf, pathDirsFromEnv, record } from "../routes/connect.js";
import { upstreamYaml } from "../routes/servers-add.js";

/**
 * "Bring in servers": moving the servers an AI app runs by itself into a
 * toolbox, so every call they make is checked. Into the toolbox the app is
 * connected to, or into a new one made for it in the same step.
 *
 * The same rules as adding a server by hand hold, with one more file in play:
 *
 * - Every server is tested first, the way "Test it" tests one, against a
 *   scratch copy of the keys and the policy. Only servers that connected are
 *   brought in; the rest stay in the app, untouched, and the reply says why.
 * - Writes go keys, then policy, then gateway.yaml, then the app's settings
 *   -- each one put back if a later one is refused. The app's file is last so
 *   that at every moment a server is in the app, the toolbox, or both; never
 *   in neither.
 * - A server leaves the app only after its entry is kept in the connection's
 *   undo record, so "Undo connection" gives it back too.
 *
 * A new toolbox can't be empty, so it is made only once the servers have
 * been tested, with the ones that connected: keys, then the toolbox's files
 * and its row in the console, then the app connected to it, then the
 * servers taken out of the app. If none connected, nothing is written.
 *
 * Nothing about a server but its name goes back to the browser: no command
 * line, address, setting value or key. A failure's message has every one of
 * those taken out before it is sent.
 */

/** The toolbox an app was connected to from the console, as `connectedToolbox` finds it. */
export interface Connected {
  readonly target: ScopeTarget;
  readonly entry: RegistryEntry;
  readonly server: LoadedServer;
  readonly configPath: string;
  readonly entryName: string;
  readonly home: string;
  /**
   * Set when the app's undo record names this toolbox by an id the console
   * no longer has (it was found by what the app runs): that old id and the
   * record's `created_at`, for `adoptToolboxId`.
   */
  readonly staleId?: { readonly id: string; readonly createdAt: string };
}

/** A toolbox made for the app in the same step: its name (also its folder) and what the console calls it. */
export interface NewToolboxChoice {
  readonly new: { readonly name: string; readonly label?: string };
}

export interface BringInOptions {
  readonly options: ApiOptions;
  readonly scope: Scope;
  /** The project folder, already checked. */
  readonly cwd: string;
  /** Entry names in the app's settings. */
  readonly names: readonly string[];
  /** Claude Desktop extension ids. */
  readonly extensions: readonly string[];
  readonly acknowledged?: { readonly loosens: true } | undefined;
  readonly toolbox: Connected | NewToolboxChoice;
  /** Who did it, for the activity log. */
  readonly actor: string;
  /** New toolbox only: the folders for the app's PATH. Default: the console's own PATH (`pathDirsFromEnv`). */
  readonly pathDirs?: readonly string[];
  /**
   * One-click connect only. Instead of refusing the whole batch when it
   * would let more through, each server is weighed on its own: one whose
   * every loosening line `accept` takes goes on, and any other is left in
   * the app, untouched, and listed in `held` with what it would loosen.
   * What was accepted is still recorded in the activity log.
   */
  readonly hold?: {
    readonly accept: (line: string, upstream: Upstream, server: { readonly needsLocalHttp: boolean }) => boolean;
    /** Said for a server held for lines `accept` refused, in place of the usual words. */
    readonly why?: string;
  };
  /**
   * With `hold`: stop once each server has been weighed, before anything is
   * started or written, and return only `held`. What a one-click preview
   * shows, so it says what the click would decide.
   */
  readonly dryRun?: boolean;
}

export interface BringInResult {
  readonly imported: { name: string; source: string; upstream: string; tools: number; keysLocked: string[] }[];
  readonly takenOut: { name: string; source: string; upstream: string }[];
  readonly failures: { name: string; source: string; code: string; message: string }[];
  /** With `hold` only: the servers left in the app because they need a person's OK. */
  readonly held: { name: string; source: string; key: string; loosens: string[]; why: string }[];
  /** What each server brought in offered when tested, for a list shown before the toolbox first runs. */
  readonly probed: { upstream: string; digest: string; tools: ProbeTool[] }[];
  readonly restartHint: string;
  readonly extensionsToSwitchOff: { id: string; name: string; enabled: boolean }[];
  readonly otherApps: string[];
  readonly warning: string | null;
  /**
   * The toolbox the servers went into, and whether this made it. Null when a
   * new toolbox was asked for and no server connected, so none was made.
   */
  readonly toolbox: { id: string; label: string; configPath: string; created: boolean; entryName: string } | null;
  /** The toolbox this made, file by file, so a later Undo removes exactly that. Null when none was made. */
  readonly made: Omit<NewToolbox, "entry"> | null;
}

/**
 * The toolbox this app was connected to from the console. An app that is
 * not connected, or was connected with adopt (which already moved its
 * servers in, and owns its files), has nothing to bring servers into.
 */
export function connectedToolbox(options: ApiOptions, scope: ScopeTarget["scope"], cwd: string): Connected {
  const home = homedir();
  const target = targetFor(scope, cwd, home);
  let backup;
  try {
    backup = readBackup(target);
  } catch (err) {
    throw unprocessable((err as Error).message);
  }
  if (!backup || backup.scope !== scope) {
    throw unprocessable(`Connect the app first: ${LABELS[scope]} isn't connected to a toolbox from this console, so there is nothing to bring its servers into.`);
  }
  if (backup.generated.length > 0 || !backup.registry_id) {
    throw unprocessable(
      `${LABELS[scope]} was connected the older way, which already moved its servers into its toolbox. ` +
        `Undo that connection and connect it again from here to bring servers in this way.`
    );
  }
  const entry = recordedToolbox(backup, options.registryPath, { scope, cwd, home });
  if (!entry || entry.kind !== "gateway") {
    throw unprocessable(`Connect the app first: the toolbox ${LABELS[scope]} was connected to is no longer in this console.`);
  }
  const configPath = resolve(expandPath(entry.config_path));
  /*
   * The record is not enough: Claude Code's `local` record is shared by every
   * project, and an entry deleted by hand leaves it behind. Taking servers out
   * of a place that doesn't run the toolbox would leave them nowhere.
   */
  if (!runsToolbox({ scope, cwd, home }, backup.gateway_entry_name, configPath)) {
    throw unprocessable(
      `Connect the app first: ${LABELS[scope]} here doesn't run the toolbox (its "${backup.gateway_entry_name}" entry isn't in its settings), ` +
        `so there is nothing to bring its servers into.`
    );
  }
  let server: LoadedServer;
  try {
    server = loadServer(entry);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unprocessable(`toolbox "${entry.id}" could not be loaded: ${(err as Error).message}`);
  }
  return {
    target,
    entry,
    server,
    configPath,
    entryName: backup.gateway_entry_name,
    home,
    ...(entry.id !== backup.registry_id ? { staleId: { id: backup.registry_id, createdAt: backup.created_at } } : {})
  };
}

/**
 * Points the app's records at its toolbox's id now, when `connectedToolbox`
 * found the toolbox by what the app runs because the id it was connected
 * under is gone. Called once a request has passed its own checks, so a
 * refused request writes nothing.
 *
 * The import record goes first, then the app's undo record. A step that
 * fails part-way loses nothing: `readLiveImportRecord` keeps a record while
 * either id is one the console doesn't have, and the next call finds the
 * undo record still naming the old id and finishes the job. The undo record
 * is read again just before: one undone, or made again (a new `created_at`),
 * since `connectedToolbox` read it is left alone.
 */
export function adoptToolboxId(registryPath: string, connected: Connected): void {
  const stale = connected.staleId;
  if (!stale) return;
  const { target, entry } = connected;
  let now;
  try {
    now = readBackup(target);
  } catch {
    return;
  }
  if (!now || now.scope !== target.scope || now.created_at !== stale.createdAt || now.registry_id !== stale.id) return;
  try {
    const rec = readImportRecord(registryPath, target);
    if (rec && rec.gateway_id === stale.id) writeImportRecord(registryPath, target, { ...rec, gateway_id: entry.id });
    writeBackup(target, { ...now, registry_id: entry.id });
  } catch (err) {
    throw unprocessable(`${LABELS[target.scope]}'s records could not be updated to its toolbox's new id, so nothing else was changed: ${(err as Error).message}`);
  }
}

/**
 * The values of one server that must not reach the browser: every setting
 * and header value as the app had it, and any part of its command line or
 * address shaped like a key. The program's own name and its ordinary
 * arguments are left alone, so a failure such as "node: not found" still
 * reads as itself.
 */
function valuesOf(c: ImportCandidate): string[] {
  const out: string[] = [];
  for (const planned of c.plan?.upstreams ?? []) {
    const u = planned.upstream;
    const literal = Object.values(u.transport === "stdio" ? u.env : u.headers).filter((v): v is string => typeof v === "string");
    // The same shapes that keep a server out (`keyWords`), in case a message quotes the command line or address.
    out.push(...literal, ...keyWords(u.transport === "stdio" ? [u.command, ...u.args] : [u.url]));
  }
  out.push(...Object.values(c.plan?.gatewayEnv ?? {}));
  return out;
}

/**
 * Puts back what a refused import wrote, every step tried even when one
 * before it fails: a gateway.yaml that can't be restored must not also leave
 * the new keys behind. Returns what could not be put back, without keys.
 */
export function rollBack(steps: readonly (readonly [string, () => void])[], values: readonly string[]): string[] {
  const problems: string[] = [];
  for (const [what, step] of steps) {
    try {
      step();
    } catch (err) {
      problems.push(scrubbed(`${what} could not be put back as it was (${(err as Error).message ?? String(err)})`, values));
    }
  }
  return problems;
}

/** A refusal's message without any of those values in it. */
function scrubbed(message: string, values: readonly string[]): string {
  return scrubSecrets(message, values);
}

/** `text` with these servers added at the end of `upstreams`, comments and layout kept. */
function withUpstreams(text: string, upstreams: readonly Upstream[]): string {
  const doc = parseDocument(text);
  for (const u of upstreams) doc.addIn(["upstreams"], doc.createNode(upstreamYaml(u)));
  return doc.toString();
}

/** The other apps whose settings run this toolbox, so the person knows what else now runs these servers. */
export function otherAppsUsing(configPath: string, except: ScopeTarget, cwd: string, home: string): string[] {
  const out: string[] = [];
  for (const target of scopeTargets({ cwd, home })) {
    if (target.scope === except.scope) continue;
    try {
      const { servers } = parseServers(readClientConfig(target.scope, { cwd, home }).servers);
      const uses = [...servers.values()].some((s) => {
        if (isRemote(s)) return false;
        const i = s.args.indexOf("-c");
        const at = i >= 0 ? s.args[i + 1] : undefined;
        return at !== undefined && resolve(dirname(target.path), at) === configPath;
      });
      if (uses && !out.includes(LABELS[target.scope])) out.push(LABELS[target.scope]);
    } catch {
      /* an unreadable file is not evidence either way */
    }
  }
  return out;
}

/** The gateway engine's refusals as the console's error shape. */
export function asHttp(err: unknown, values: readonly string[] = []): never {
  if (err instanceof HttpError) throw err;
  const message = scrubbed((err as Error).message ?? String(err), values);
  if (err instanceof ImportClientError && /changed/.test(message)) throw conflict(message);
  if (err instanceof ClientConfigError) throw unprocessable(message);
  throw unprocessable(`nothing was changed: ${message}`);
}

const TOOLBOX_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

interface Prepared {
  readonly c: ImportCandidate;
  readonly upstream: Upstream;
  readonly locks: readonly ImportLock[];
}

/**
 * An app with no toolbox yet: refused before anything is tested when it
 * already has a connection, since connecting would then be refused only
 * after the servers had been started.
 */
function refuseIfConnected(target: ScopeTarget, scope: Scope): void {
  let backup;
  try {
    backup = readBackup(target);
  } catch (err) {
    throw unprocessable((err as Error).message);
  }
  if (backup) {
    throw unprocessable(
      `${LABELS[scope]} is already connected to a toolbox by hardened-mcp ("${backup.gateway_entry_name}"). ` +
        `Bring its servers into that toolbox, or undo that connection first.`
    );
  }
}

/**
 * Whether the app may still run a toolbox this made: an undo record naming
 * it, or an entry in the app's settings started with its gateway.yaml. A file
 * that can't be read is taken as yes, so nothing it may need is deleted.
 */
function appMayRun(scope: Scope, cwd: string, home: string, target: ScopeTarget, made: NewToolbox): boolean {
  try {
    if (readBackup(target)?.registry_id === made.id) return true;
    const { servers } = parseServers(readClientConfig(scope, { cwd, home }).servers);
    return [...servers.values()].some((s) => {
      if (isRemote(s)) return false;
      const i = s.args.indexOf("-c");
      const at = i >= 0 ? s.args[i + 1] : undefined;
      return at !== undefined && resolve(dirname(target.path), at) === resolve(made.configPath);
    });
  } catch {
    return true;
  }
}

/**
 * Brings the chosen servers of one app into a toolbox. Throws the console's
 * refusals (`HttpError`); a refusal after anything was written puts every
 * write back first, newest first.
 */
export async function bringIn(args: BringInOptions): Promise<BringInResult> {
  const { options, scope, cwd } = args;
  const isNew = "new" in args.toolbox;
  const connected = isNew ? null : (args.toolbox as Connected);
  const newChoice = isNew ? (args.toolbox as NewToolboxChoice).new : null;
  const home = connected ? connected.home : homedir();
  const target = connected ? connected.target : targetFor(scope, cwd, home);
  if (newChoice) {
    // Also the folder name under ~/.hmcp/gateways, so nothing that could climb out of it: the rule POST /gateways holds.
    if (!TOOLBOX_NAME.test(newChoice.name)) throw unprocessable("a name is lower-case letters, digits, dashes and underscores");
    refuseIfConnected(target, scope);
  }

  let candidates: readonly ImportCandidate[];
  try {
    ({ candidates } = importCandidates({
      scope,
      cwd,
      home,
      ...(connected ? { gatewayConfigPath: connected.configPath, entryName: connected.entryName } : {}),
      secrets: new SecretStore()
    }));
  } catch (err) {
    asHttp(err);
  }

  /* what was asked for, each checked against what the app has now */
  const picked: ImportCandidate[] = [];
  const pick = (key: string, source: "config" | "extension") => {
    const c = candidates.find((x) => x.source === source && x.key === key);
    if (!c) {
      throw unprocessable(`"${key}" isn't in ${LABELS[scope]} any more. Check again.`);
    }
    if (!c.importable) throw unprocessable(`"${c.name}" can't be brought in: ${c.reason ?? "it isn't supported"}`);
    if (!picked.includes(c)) picked.push(c);
  };
  for (const name of args.names) pick(name, "config");
  for (const id of args.extensions) pick(id, "extension");
  if (picked.length === 0) throw unprocessable("Choose at least one server to bring in.");
  const values = picked.flatMap(valuesOf);

  // Already in the toolbox: nothing to add or test, only the app's copy to take out.
  const toAdd = picked.filter((c) => c.inToolbox === undefined);
  const real = new SecretStore();
  let prepared: Prepared[];
  try {
    const taken = new Map<string, string>();
    prepared = toAdd.map((c) => {
      const { plan, locks } = planImportSecrets(c.plan!, real, taken);
      return { c, upstream: plan.upstreams[0]!.upstream, locks };
    });
  } catch (err) {
    asHttp(err, values);
  }
  const secrets = [...values, ...prepared.flatMap((p) => p.locks.map((l) => l.value))];

  /* everything this would loosen, confirmed before anything starts */
  const changesFor = (list: readonly Prepared[]): PolicyChange[] =>
    list.flatMap((p) => egressChangesFor(p.upstream, { localNetwork: p.c.needsLocalHttp }));
  const newToolboxFor = (list: readonly Prepared[], id?: string): NewToolboxPlan =>
    planNewToolbox(
      { name: newChoice!.name, upstreams: list.map((p) => p.upstream), policyChanges: changesFor(list), ...(id ? { id } : {}), ...(newChoice!.label ? { label: newChoice!.label } : {}) },
      options.registryPath
    );
  // Connected toolbox only: as it was before anything was written, for the checks and the rollback.
  let gatewayFile: ReturnType<typeof readGatewayFile> | null = null;
  let policyPath: string | null = null;
  let policyBefore = "";
  if (connected) {
    gatewayFile = readGatewayFile(connected.configPath);
    policyPath = connected.server.policyFile !== null && connected.server.gateway.config.policy_writes ? connected.server.policyFile : null;
    policyBefore = policyPath ? readFileSync(policyPath, "utf8") : "";
  }
  /** Everything bringing these servers in would loosen; throws the refusals that no OK can get past. */
  const loosensOf = (list: readonly Prepared[]): string[] => {
    const all = changesFor(list);
    if (connected) {
      let preview: PolicyBatchResult = unchangedBatch(policyBefore);
      if (policyPath) {
        preview = applyPolicyChanges(policyBefore, all, policyPath);
        refuseIfOverridesOff(gatewayFile!.config, preview.loosens);
      } else if (all.length > 0 && applyPolicyChanges(stringify(connected.server.policy), all).changed) {
        throw unprocessable(
          "This toolbox's rules can't be changed from the console, and these servers need its network rules changed. " +
            "Change them by hand, or bring the servers into another toolbox."
        );
      }
      return [
        ...gatewayLoosens(gatewayFile!.config, parseGatewayText(withUpstreams(gatewayFile!.text, list.map((p) => p.upstream)))),
        ...preview.loosens
      ];
    }
    // Also refuses a name or folder already taken, before anything starts.
    const planned = newToolboxFor(list);
    /*
     * A new toolbox's policy is written with each server's address already
     * allowed, so no loosening line names it. Weighed one by one (`hold`),
     * each address is said as a line of its own, the way adding it to a
     * toolbox that exists says it, so a wildcard or odd address can't slip
     * onto the allow-list unseen.
     */
    const hosts = args.hold
      ? list.flatMap((p) =>
          egressChangesFor(p.upstream, { localNetwork: p.c.needsLocalHttp }).flatMap((c) => (c.kind === "egress-allow" ? [`Your toolbox may connect to ${c.host}`] : []))
        )
      : [];
    return [...new Set([...localLoosens(planned.local), ...planned.loosens, ...hosts])];
  };

  /* one-click: each server weighed alone, and one that needs an OK left in the app */
  const held: BringInResult["held"] = [];
  if (args.hold) {
    const accept = args.hold.accept;
    const kept: Prepared[] = [];
    for (const p of prepared) {
      let lines: string[];
      let why: string | null = null;
      try {
        lines = loosensOf([p]);
      } catch (err) {
        // A name already taken (409) is about the toolbox, not this server: refused for all.
        if (!(err instanceof HttpError) || err.status !== 422) throw err;
        lines = [];
        // The overrides-off refusal quotes the lines, which can name an address: said in its own words instead.
        why =
          (err.detail as { problem?: string } | undefined)?.problem === "overrides-off"
            ? "It would need this toolbox's protection loosened, which this toolbox doesn't allow from the console."
            : scrubbed(err.message, secrets);
      }
      const extra = lines.filter((line) => !accept(line, p.upstream, p.c));
      if (why === null && extra.length === 0) {
        kept.push(p);
        continue;
      }
      held.push({
        name: p.c.name,
        source: p.c.source,
        key: p.c.key,
        loosens: extra.map((line) => scrubbed(line, secrets)),
        // Said without the lines themselves, which can name its address: only names go back from one click.
        why:
          why ??
          args.hold.why ??
          (p.c.needsLocalHttp || extra.some((line) => /local network|plain http/.test(line))
            ? "It needs your OK first: it is on this computer or the local network, or uses an unencrypted web address, and the toolbox would have to allow that."
            : "It needs your OK first: bringing it in would let more through than the toolbox allows now.")
      });
    }
    prepared = kept;
  }

  const loosens = loosensOf(prepared);
  // Under `hold`, every line left is one `accept` took for one of these servers.
  const acceptedAll = args.hold !== undefined && loosens.every((line) => prepared.some((p) => args.hold!.accept(line, p.upstream, p.c)));
  if (args.dryRun) {
    return {
      imported: [],
      takenOut: [],
      failures: [],
      held,
      probed: [],
      made: null,
      restartHint: restartHintFor(target, process.platform),
      extensionsToSwitchOff: [],
      otherApps: [],
      warning: loosens.length > 0 && !acceptedAll ? "These servers together would need an OK." : null,
      toolbox: null
    };
  }
  // What each server is tested against: the toolbox's policy, or the one a new toolbox would start with.
  let basePolicy: Policy;
  let probeCwd: string;
  if (connected) {
    basePolicy = connected.server.policy;
    probeCwd = connected.server.cwd;
  } else {
    basePolicy = parsePolicy(parseDocument(newToolboxFor(prepared).policyYaml).toJS(), "policy.yaml");
    /*
     * The toolbox's folder doesn't exist yet, so a server is tested from the
     * home folder, as Test it tests one for a toolbox not made yet. Once made,
     * the toolbox runs it from its own folder; a server set from a project
     * has that folder written into it, and runs from there either way.
     */
    probeCwd = home;
  }
  if (loosens.length > 0 && args.acknowledged?.loosens !== true && !acceptedAll) {
    throw unprocessable(`bringing these servers in lets more through and needs confirming: ${loosens.join("; ")}`, {
      needs: "loosens",
      loosens
    });
  }

  /* test each one, as Test it does: scratch keys, scratch policy */
  const passed: (Prepared & { tools: number; probeTools: ProbeTool[] })[] = [];
  const failures: { name: string; source: string; code: string; message: string }[] = [];
  for (const p of prepared) {
    const outcome = await withProbeSlot(async () => {
      const materialized: MaterializedDraft = {
        upstream: p.upstream,
        secretsToCreate: p.locks.map((l) => ({ ...l })),
        secretsReferenced: [],
        egressHosts: [],
        localNetwork: p.c.needsLocalHttp,
        problems: {}
      };
      const scratch = scratchSecretStore(materialized, real);
      try {
        return await runProbe(p.upstream, {
          policy: scratchPolicy(basePolicy, p.upstream, p.c.needsLocalHttp),
          secrets: scratch.store,
          cwd: probeCwd
        });
      } finally {
        scratch.dispose();
      }
    });
    if (outcome.ok) passed.push({ ...p, tools: outcome.tools.length, probeTools: outcome.tools });
    else {
      failures.push({
        name: p.c.name,
        source: p.c.source,
        code: outcome.problem?.code ?? "unknown",
        message: scrubbed(outcome.problem?.message ?? "It didn't answer.", secrets)
      });
    }
  }
  const takeOut = picked.filter((c) => c.inToolbox !== undefined);
  const extensionsToSwitchOff = [...passed.map((p) => p.c), ...takeOut]
    .filter((c) => c.source === "extension")
    .map((c) => ({ id: c.key, name: c.name, enabled: c.enabled ?? true }));
  let restartHint = restartHintFor(target, process.platform);
  const otherApps = connected ? otherAppsUsing(connected.configPath, target, cwd, home) : [];
  const leaving = [...passed.map((p) => p.c), ...takeOut].filter((c) => c.source === "config");
  // A new toolbox is never made with no servers in it, whatever else is chosen.
  if (passed.length === 0 && (leaving.length === 0 || !connected)) {
    return {
      imported: [],
      takenOut: [],
      failures,
      held,
      probed: [],
      made: null,
      restartHint,
      extensionsToSwitchOff,
      otherApps,
      warning: connected ? null : "None of the servers connected, so no toolbox was made and nothing was changed.",
      toolbox: connected
        ? { id: connected.entry.id, label: toolboxLabel(connected.entry), configPath: connected.configPath, created: false, entryName: connected.entryName }
        : null
    };
  }
  // The new toolbox as it will be written: the servers that connected, and nothing else.
  const finalPlan = connected ? null : newToolboxFor(passed);

  /* keys first: the servers refer to them */
  const created: string[] = [];
  const rollbackKeys = () => {
    for (const name of created) {
      try {
        real.delete(name);
      } catch {
        /* best effort; the rollback must reach the files too */
      }
    }
  };
  const createdFor = new Map<string, string[]>();
  let policyWritten = false;
  let gatewayWritten = false;
  let made: NewToolbox | null = null;
  let attached: Awaited<ReturnType<typeof connectClient>> | null = null;
  try {
    for (const p of passed) {
      const mine: string[] = [];
      for (const lock of p.locks) {
        const saved = real.get(lock.name);
        if (saved) {
          if (saved.kind === "value" && saved.value === lock.value) continue;
          throw conflict(`A locked key called "${lock.name}" was saved meanwhile, so nothing was changed. Check again.`);
        }
        const stamp = new Date().toISOString();
        real.set(lock.name, { kind: "value", value: lock.value, label: lock.label, created_at: stamp, updated_at: stamp });
        created.push(lock.name);
        mine.push(lock.name);
      }
      createdFor.set(p.c.key, mine);
    }

    if (connected) {
      /* then the policy, then gateway.yaml: the servers never run without their network rules */
      const batch = policyPath && passed.length > 0 ? applyPolicyChanges(policyBefore, changesFor(passed), policyPath) : unchangedBatch(policyBefore);
      if (batch.changed) {
        if (readFileSync(policyPath!, "utf8") !== policyBefore) {
          throw conflict("This toolbox's protection settings changed while the servers were being tested, so nothing was changed. Check again.");
        }
        writeAtomically(policyPath!, batch.text);
        policyWritten = true;
      }
      if (passed.length > 0) {
        // Read again: a gateway.yaml changed while the servers were tested is not written over.
        const fresh = readGatewayFile(connected.configPath);
        const adding = passed.map((p) => p.upstream);
        commitGatewayText({
          file: fresh,
          text: withUpstreams(fresh.text, adding),
          expectedDigest: gatewayFile!.digest,
          acknowledgedLoosens: true,
          intended: (before, after) =>
            sameExcept(before, after, ["upstreams"]) &&
            after.upstreams.length === before.upstreams.length + adding.length &&
            before.upstreams.every((u, i) => JSON.stringify(u) === JSON.stringify(after.upstreams[i])) &&
            adding.every((u, i) => after.upstreams[before.upstreams.length + i]?.name === u.name)
              ? null
              : "bringing the servers in would have changed something else too"
        });
        gatewayWritten = true;
      }
    } else {
      /* then the toolbox, with its row in the console, then the app connected to it */
      made = writeNewToolbox(finalPlan!, options.registryPath);
      attached = await connectClient({
        scope,
        cwd,
        home,
        gatewayConfigPath: made.configPath,
        pathDirs: [...(args.pathDirs ?? pathDirsFromEnv())],
        registryId: made.id,
        ...launchOf(options)
      });
      // An entry that already ran this file was there before the toolbox was: not a connection this made.
      if (attached.alreadyConnected) {
        throw unprocessable(
          `${LABELS[scope]} already had an entry ("${attached.entryName}") pointing at ${made.configPath}, so it was not connected to the new toolbox. ` +
            `Remove that entry from its settings, then try again.`
        );
      }
      restartHint = attached.restartHint;
    }

    /* the app's settings last */
    if (leaving.length > 0) moveOutOfClient({ scope, cwd, home }, Object.fromEntries(leaving.map((c) => [c.key, c.entry])));
  } catch (err) {
    const problems: string[] = [];
    /*
     * A new toolbox, and the keys made for it, go only once the app is known
     * not to run it: taking away a toolbox the app's settings still start
     * would leave the app's servers in neither place.
     */
    let keepToolbox = false;
    if (made) {
      let revertFailed = false;
      if (attached && !attached.alreadyConnected) {
        // The connection's own Undo: the app's file back as it was, and its undo record gone.
        try {
          await adoptRevert({ scope, cwd, home, registry: options.registryPath });
        } catch (revertErr) {
          revertFailed = true;
          problems.push(scrubbed(`${LABELS[scope]}'s settings could not be put back as they were (${(revertErr as Error).message ?? String(revertErr)})`, secrets));
        }
      }
      // Also when connecting itself failed part-way: the app's file may name the toolbox with no undo record yet.
      keepToolbox = revertFailed || appMayRun(scope, cwd, home, target, made);
      if (keepToolbox) {
        problems.push(
          `the new toolbox "${made.id}" was kept, with its locked keys, because ${LABELS[scope]}'s settings may still run it (${made.configPath}); ` +
            `undo that connection from the console, then remove the toolbox`
        );
      }
    }
    problems.push(
      ...rollBack(
        connected
          ? [
              ["gateway.yaml", () => gatewayWritten && writeAtomically(connected.configPath, gatewayFile!.text)],
              ["the protection settings", () => policyWritten && writeAtomically(policyPath!, policyBefore)],
              ["the locked keys", rollbackKeys]
            ]
          : keepToolbox
            ? []
            : [
                ["the new toolbox", () => made && removeNewToolbox(made, options.registryPath)],
                ["the locked keys", rollbackKeys]
              ],
        secrets
      )
    );
    // The refusal itself is what is reported; anything that could not be undone is added to it.
    if (problems.length === 0) asHttp(err, secrets);
    try {
      asHttp(err, secrets);
    } catch (refusal) {
      if (refusal instanceof HttpError) {
        // Something stayed behind, so the usual "nothing was changed" opening would not be true.
        const opening = refusal.message.replace(/^nothing was changed: /, "this stopped part-way and was not fully undone: ");
        throw new HttpError(refusal.status, refusal.code, `${opening} Also: ${problems.join("; ")}.`, refusal.detail);
      }
      throw refusal;
    }
  }

  const entry = connected ? connected.entry : made!.entry;
  const configPath = connected ? connected.configPath : made!.configPath;
  /* what Undo needs: names only */
  const items: ImportItem[] = [
    ...passed.map((p) => ({
      key: p.c.key,
      name: p.c.name,
      source: p.c.source,
      upstream: p.upstream.name,
      added: true,
      keys_created: createdFor.get(p.c.key) ?? [],
      digest: upstreamDigest(p.upstream)
    })),
    ...takeOut.map((c) => ({ key: c.key, name: c.name, source: c.source, upstream: c.inToolbox!, added: false, keys_created: [] }))
  ];
  const warnings: string[] = [];
  /*
   * gateway.yaml is the person's own file and keeps the mode they gave it.
   * Its keys are locked, so it holds none; but it names them and holds the
   * servers' plain settings, so a copy others can read is pointed out.
   */
  try {
    if (passed.length > 0 && statSync(configPath).mode & 0o077) {
      warnings.push(
        `Your toolbox's settings file can be read by other users of this computer; your keys are locked, but consider making it private: chmod 600 ${configPath}`
      );
    }
  } catch {
    /* no modes to speak of (Windows) */
  }
  try {
    const before = readLiveImportRecord(options.registryPath, target);
    const earlier = before && before.gateway_id === entry.id ? before.items : [];
    /*
     * A copy the app wrote back and this only took out again is the same
     * server an earlier import added: that item stays, with its keys and
     * digest, so Undo still takes it out of the toolbox.
     */
    const same = (a: ImportItem, b: ImportItem) => a.key === b.key && a.source === b.source;
    const fresh = items.filter((n) => !(n.added === false && earlier.some((i) => same(i, n) && i.added && i.upstream === n.upstream)));
    // Taken out of the app again just now, so not "back in the app" any more: its Undo must put it back there.
    const retaken = (i: ImportItem) => items.some((n) => same(i, n) && n.added === false && i.added && i.upstream === n.upstream);
    const kept = earlier
      .filter((i) => !fresh.some((n) => same(i, n)))
      .map((i) => {
        if (!retaken(i)) return i;
        const { back_in_app: _back, ...rest } = i;
        return rest;
      });
    writeImportRecord(options.registryPath, target, {
      version: 1,
      scope,
      config_path: target.path,
      where: target.where,
      gateway_id: entry.id,
      created_at: before?.created_at ?? new Date().toISOString(),
      items: [...kept, ...fresh]
    });
  } catch (err) {
    warnings.push(
      `The servers were brought in, but the note Undo needs could not be saved (${(err as Error).message}). ` +
        `Undo connection still gives the app its servers back.`
    );
  }

  const imported = passed.map((p) => ({ name: p.c.name, source: p.c.source, upstream: p.upstream.name, tools: p.tools, keysLocked: [...p.c.keySettings] }));
  const takenOut = takeOut.map((c) => ({ name: c.name, source: c.source, upstream: c.inToolbox! }));
  const log = gatewayAudit(configPath, args.actor);
  const audits: (string | null)[] = [];
  if (made && attached) {
    // The same records making the toolbox and connecting the app leave when done one at a time.
    const plan = finalPlan!;
    audits.push(
      record(log, {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.create",
        reason: `gateway "${plan.name}" created via the console by ${args.actor}, fronting ${plan.upstreamNames.join(", ")}`,
        outcome: "completed",
        args_redacted: { name: plan.name, upstreams: [...plan.upstreamNames], mode: plan.mode, posture: plan.posture, registry_id: made.id }
      }),
      record(log, {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.attach",
        reason: `${LABELS[scope]} connected to this gateway via the console by ${args.actor}, as "${attached.entryName}" in ${attached.configPath}`,
        outcome: "completed",
        args_redacted: { scope, client_config: attached.configPath, entry: attached.entryName, registry_id: made.id }
      })
    );
  }
  audits.push(
    record(log, {
      tool: "(connect)",
      effect: null,
      decision: "allow",
      rule_id: "connect.import",
      reason:
        `${imported.length} server(s) brought into this gateway from ${LABELS[scope]} via the console by ${args.actor}` +
        (leaving.length > 0 ? `; ${leaving.length} taken out of ${target.path}` : "") +
        (failures.length > 0 ? `; ${failures.length} left in the app because they did not connect` : ""),
      outcome: "completed",
      args_redacted: {
        scope,
        client_config: target.path,
        imported: imported.map((i) => ({ name: i.name, source: i.source, upstream: i.upstream })),
        taken_out: leaving.map((c) => c.key),
        secrets_created: created,
        failed: failures.map((f) => f.name),
        loosens,
        registry_id: entry.id
      }
    })
  );
  for (const audit of new Set(audits)) if (audit) warnings.push(audit);
  return {
    imported,
    takenOut,
    failures,
    held,
    probed: passed.map((p) => ({ upstream: p.upstream.name, digest: upstreamDigest(p.upstream), tools: p.probeTools })),
    made: made ? { id: made.id, configPath: made.configPath, policyPath: made.policyPath, dir: made.dir, createdDir: made.createdDir, files: [...made.files] } : null,
    restartHint,
    extensionsToSwitchOff,
    otherApps,
    warning: warnings.length > 0 ? warnings.join(" ") : null,
    toolbox: {
      id: entry.id,
      label: toolboxLabel(entry),
      configPath,
      created: made !== null,
      entryName: connected ? connected.entryName : attached!.entryName
    }
  };
}
