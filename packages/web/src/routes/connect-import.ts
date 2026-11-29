import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseDocument, stringify } from "yaml";
import { z } from "zod";
import { SecretStore, expandPath, readRegistry, writeAtomically, type RegistryEntry } from "hmcp-core";
import {
  ClientConfigError,
  ImportClientError,
  importCandidates,
  isRemote,
  keyWords,
  moveOutOfClient,
  parseServers,
  planImportSecrets,
  putBackInClient,
  readBackup,
  readClientConfig,
  restartHintFor,
  runsToolbox,
  scopeTargets,
  type ImportCandidate,
  type ImportLock,
  type MaterializedDraft,
  type ScopeTarget,
  type Upstream
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { HttpError, conflict, unprocessable, type Route, route } from "../http.js";
import { loadServer, type LoadedServer } from "../model/server.js";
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
} from "../model/gateway-config.js";
import { runProbe, scratchPolicy, scratchSecretStore, scrubSecrets, withProbeSlot } from "../model/probe.js";
import { deleteImportRecord, readLiveImportRecord, upstreamDigest, writeImportRecord, type ImportItem } from "../model/import-record.js";
import { targetFor } from "../model/app-servers.js";
import { LABELS, ScopeSchema, gatewayAudit, parse, projectDirOf, record } from "./connect.js";
import { removeServerRules } from "./runtime.js";
import { secretUsage, upstreamYaml } from "./servers-add.js";

/**
 * "Bring in servers": moving the servers an AI app runs by itself into the
 * toolbox it is connected to, so every call they make is checked.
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
 * Nothing about a server but its name goes back to the browser: no command
 * line, address, setting value or key. A failure's message has every one of
 * those taken out before it is sent.
 */

const ImportBody = z
  .object({
    scope: ScopeSchema,
    projectDir: z.string().min(1).optional(),
    /** Entry names in the app's settings. */
    names: z.array(z.string().min(1).max(200)).max(100),
    /** Claude Desktop extension ids. */
    extensions: z.array(z.string().min(1).max(200)).max(100),
    acknowledged: z.object({ loosens: z.literal(true) }).strict().optional(),
    confirm: z.literal(true)
  })
  .strict();

const UndoBody = z
  .object({
    scope: ScopeSchema,
    projectDir: z.string().min(1).optional(),
    confirm: z.literal(true)
  })
  .strict();

interface Connected {
  readonly target: ScopeTarget;
  readonly entry: RegistryEntry;
  readonly server: LoadedServer;
  readonly configPath: string;
  readonly entryName: string;
  readonly home: string;
}

/**
 * The toolbox this app was connected to from the console. An app that is
 * not connected, or was connected with adopt (which already moved its
 * servers in, and owns its files), has nothing to bring servers into.
 */
function connectedToolbox(options: ApiOptions, scope: ScopeTarget["scope"], cwd: string): Connected {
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
  const entry = readRegistry(options.registryPath).servers.find((s) => s.id === backup.registry_id);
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
  return { target, entry, server, configPath, entryName: backup.gateway_entry_name, home };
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
function otherAppsUsing(configPath: string, except: ScopeTarget, cwd: string, home: string): string[] {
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
function asHttp(err: unknown, values: readonly string[] = []): never {
  if (err instanceof HttpError) throw err;
  const message = scrubbed((err as Error).message ?? String(err), values);
  if (err instanceof ImportClientError && /changed/.test(message)) throw conflict(message);
  if (err instanceof ClientConfigError) throw unprocessable(message);
  throw unprocessable(`nothing was changed: ${message}`);
}

interface Prepared {
  readonly c: ImportCandidate;
  readonly upstream: Upstream;
  readonly locks: readonly ImportLock[];
}

export function connectImportRoutes(options: ApiOptions): Route[] {
  return [
    route("POST", "/api/v1/connect/import", async (ctx) => {
      const body = parse(ImportBody, ctx.body);
      const cwd = projectDirOf(body.projectDir);
      const { target, entry, server, configPath, entryName, home } = connectedToolbox(options, body.scope, cwd);

      let candidates: readonly ImportCandidate[];
      try {
        ({ candidates } = importCandidates({ scope: body.scope, cwd, home, gatewayConfigPath: configPath, entryName, secrets: new SecretStore() }));
      } catch (err) {
        asHttp(err);
      }

      /* what was asked for, each checked against what the app has now */
      const picked: ImportCandidate[] = [];
      const pick = (key: string, source: "config" | "extension") => {
        const c = candidates.find((x) => x.source === source && x.key === key);
        if (!c) {
          throw unprocessable(`"${key}" isn't in ${LABELS[body.scope]} any more. Check again.`);
        }
        if (!c.importable) throw unprocessable(`"${c.name}" can't be brought in: ${c.reason ?? "it isn't supported"}`);
        if (!picked.includes(c)) picked.push(c);
      };
      for (const name of body.names) pick(name, "config");
      for (const id of body.extensions) pick(id, "extension");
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
      const gatewayFile = readGatewayFile(configPath);
      const policyPath = server.policyFile !== null && server.gateway.config.policy_writes ? server.policyFile : null;
      const policyBefore = policyPath ? readFileSync(policyPath, "utf8") : "";
      const changesFor = (list: readonly Prepared[]): PolicyChange[] =>
        list.flatMap((p) => egressChangesFor(p.upstream, { localNetwork: p.c.needsLocalHttp }));
      const all = changesFor(prepared);
      let preview: PolicyBatchResult = unchangedBatch(policyBefore);
      if (policyPath) {
        preview = applyPolicyChanges(policyBefore, all, policyPath);
        refuseIfOverridesOff(gatewayFile.config, preview.loosens);
      } else if (all.length > 0 && applyPolicyChanges(stringify(server.policy), all).changed) {
        throw unprocessable(
          "This toolbox's rules can't be changed from the console, and these servers need its network rules changed. " +
            "Change them by hand, or bring the servers into another toolbox."
        );
      }
      const loosens = [
        ...gatewayLoosens(gatewayFile.config, parseGatewayText(withUpstreams(gatewayFile.text, prepared.map((p) => p.upstream)))),
        ...preview.loosens
      ];
      if (loosens.length > 0 && body.acknowledged?.loosens !== true) {
        throw unprocessable(`bringing these servers in lets more through and needs confirming: ${loosens.join("; ")}`, {
          needs: "loosens",
          loosens
        });
      }

      /* test each one, as Test it does: scratch keys, scratch policy */
      const passed: (Prepared & { tools: number })[] = [];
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
              policy: scratchPolicy(server.policy, p.upstream, p.c.needsLocalHttp),
              secrets: scratch.store,
              cwd: server.cwd
            });
          } finally {
            scratch.dispose();
          }
        });
        if (outcome.ok) passed.push({ ...p, tools: outcome.tools.length });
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
      const restartHint = restartHintFor(target, process.platform);
      const otherApps = otherAppsUsing(configPath, target, cwd, home);
      const leaving = [...passed.map((p) => p.c), ...takeOut].filter((c) => c.source === "config");
      if (passed.length === 0 && leaving.length === 0) {
        return { imported: [], takenOut: [], failures, restartHint, extensionsToSwitchOff, otherApps, warning: null };
      }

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
          const fresh = readGatewayFile(configPath);
          const adding = passed.map((p) => p.upstream);
          commitGatewayText({
            file: fresh,
            text: withUpstreams(fresh.text, adding),
            expectedDigest: gatewayFile.digest,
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

        /* the app's settings last */
        if (leaving.length > 0) moveOutOfClient({ scope: body.scope, cwd, home }, Object.fromEntries(leaving.map((c) => [c.key, c.entry])));
      } catch (err) {
        const problems = rollBack(
          [
            ["gateway.yaml", () => gatewayWritten && writeAtomically(configPath, gatewayFile.text)],
            ["the protection settings", () => policyWritten && writeAtomically(policyPath!, policyBefore)],
            ["the locked keys", rollbackKeys]
          ],
          secrets
        );
        // The refusal itself is what is reported; anything that could not be undone is added to it.
        if (problems.length === 0) asHttp(err, secrets);
        try {
          asHttp(err, secrets);
        } catch (refusal) {
          if (refusal instanceof HttpError) {
            throw new HttpError(refusal.status, refusal.code, `${refusal.message} Also: ${problems.join("; ")}.`, refusal.detail);
          }
          throw refusal;
        }
      }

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
        const kept = before && before.gateway_id === entry.id ? before.items.filter((i) => !items.some((n) => n.key === i.key && n.source === i.source)) : [];
        writeImportRecord(options.registryPath, target, {
          version: 1,
          scope: body.scope,
          config_path: target.path,
          where: target.where,
          gateway_id: entry.id,
          created_at: before?.created_at ?? new Date().toISOString(),
          items: [...kept, ...items]
        });
      } catch (err) {
        warnings.push(
          `The servers were brought in, but the note Undo needs could not be saved (${(err as Error).message}). ` +
            `Undo connection still gives the app its servers back.`
        );
      }

      const imported = passed.map((p) => ({ name: p.c.name, source: p.c.source, upstream: p.upstream.name, tools: p.tools, keysLocked: [...p.c.keySettings] }));
      const takenOut = takeOut.map((c) => ({ name: c.name, source: c.source, upstream: c.inToolbox! }));
      const audit = record(gatewayAudit(configPath, ctx.actor), {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.import",
        reason:
          `${imported.length} server(s) brought into this gateway from ${LABELS[body.scope]} via the console by ${ctx.actor}` +
          (leaving.length > 0 ? `; ${leaving.length} taken out of ${target.path}` : "") +
          (failures.length > 0 ? `; ${failures.length} left in the app because they did not connect` : ""),
        outcome: "completed",
        args_redacted: {
          scope: body.scope,
          client_config: target.path,
          imported: imported.map((i) => ({ name: i.name, source: i.source, upstream: i.upstream })),
          taken_out: leaving.map((c) => c.key),
          secrets_created: created,
          failed: failures.map((f) => f.name),
          loosens,
          registry_id: entry.id
        }
      });
      if (audit) warnings.push(audit);
      return { imported, takenOut, failures, restartHint, extensionsToSwitchOff, otherApps, warning: warnings.length > 0 ? warnings.join(" ") : null };
    }),

    /**
     * Undo "Bring in servers": the app gets back the servers it gave up, and
     * the toolbox loses the ones the import added (with their ready-made
     * rules, and keys the import made that nothing else uses). Servers the
     * toolbox already had are left in it.
     *
     * The app's file is written first and the toolbox after, the reverse of
     * the import, for the same reason: a failure half-way leaves a server in
     * both, which is harmless, never in neither.
     */
    route("POST", "/api/v1/connect/import/undo", async (ctx) => {
      const body = parse(UndoBody, ctx.body);
      const cwd = projectDirOf(body.projectDir);
      const { target, entry, server, configPath, home } = connectedToolbox(options, body.scope, cwd);
      /*
       * As it still stands: a server the app's own undo record no longer
       * holds was given back already (an Undo that then failed on the
       * toolbox, or `adopt --revert` at a terminal), and isn't asked for twice.
       */
      const rec = readLiveImportRecord(options.registryPath, target);
      if (!rec || rec.items.length === 0 || rec.gateway_id !== entry.id) {
        throw unprocessable(`There is nothing to undo: no servers were brought in from ${LABELS[body.scope]} here.`);
      }
      // Back in the app already (an Undo that failed half-way): only the toolbox's copy and keys are left to remove.
      const fromApp = rec.items.filter((i) => i.source === "config" && !i.back_in_app).map((i) => i.key);
      const added = rec.items.filter((i) => i.added);

      /*
       * Checked before anything is written. A server is taken out only while
       * it still runs what the import added: one set up again by hand under
       * the same name is the person's now, and stays, with a word about it.
       */
      const file = readGatewayFile(configPath);
      const removing: string[] = [];
      const keptInToolbox: string[] = [];
      for (const item of added) {
        const u = file.config.upstreams.find((x) => x.name === item.upstream);
        if (!u) continue;
        if (item.digest !== undefined && upstreamDigest(u) === item.digest) removing.push(u.name);
        else keptInToolbox.push(u.name);
      }
      if (removing.length > 0 && removing.length >= file.config.upstreams.length) {
        throw unprocessable(
          "Taking these servers out would leave the toolbox with none, and a toolbox needs at least one. Add another server to it first, or undo the whole connection."
        );
      }

      let put: { restored: string[]; missing: string[] };
      try {
        put = putBackInClient({ scope: body.scope, cwd, home }, fromApp, { where: rec.where ?? target.where });
      } catch (err) {
        asHttp(err);
      }

      const notes: string[] = [];
      if (keptInToolbox.length > 0) {
        notes.push(
          `${keptInToolbox.map((n) => `“${n}”`).join(", ")} ${keptInToolbox.length === 1 ? "was" : "were"} changed in your toolbox since it was brought in, ` +
            `so ${keptInToolbox.length === 1 ? "it stays" : "they stay"} there. Remove ${keptInToolbox.length === 1 ? "it" : "them"} from the toolbox's page if you don't want ${keptInToolbox.length === 1 ? "it" : "them"}.`
        );
      }
      const removedRules: string[] = [];
      if (removing.length > 0) {
        const doc = parseDocument(file.text);
        for (const name of removing) {
          const at = (doc.toJS() as { upstreams: { name: string }[] }).upstreams.findIndex((u) => u.name === name);
          if (at >= 0) doc.deleteIn(["upstreams", at]);
        }
        try {
          commitGatewayText({
            file,
            text: doc.toString(),
            expectedDigest: file.digest,
            acknowledgedLoosens: false,
            intended: (before, after) =>
              sameExcept(before, after, ["upstreams"]) &&
              JSON.stringify(before.upstreams.filter((u) => !removing.includes(u.name))) === JSON.stringify(after.upstreams)
                ? null
                : "taking the servers out would have changed something else too"
          });
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          throw unprocessable(
            `${LABELS[body.scope]} has its servers back, but they could not be taken out of the toolbox (${why}), so they are in both for now. ` +
              `Remove them from the toolbox's page, or try Undo again.`
          );
        }
        for (const name of removing) {
          const cleanup = removeServerRules(server, name);
          removedRules.push(...cleanup.removed);
          if (cleanup.note) notes.push(cleanup.note);
        }
      }

      /* keys the import made, if nothing uses them now */
      const usage = secretUsage(options);
      const keysDeleted: string[] = [];
      const keysKept: string[] = [];
      const store = new SecretStore();
      for (const name of rec.items.filter((i) => !keptInToolbox.includes(i.upstream)).flatMap((i) => i.keys_created)) {
        if ((usage.get(name) ?? []).length > 0) {
          keysKept.push(name);
          continue;
        }
        try {
          if (store.delete(name)) keysDeleted.push(name);
        } catch {
          keysKept.push(name);
        }
      }
      deleteImportRecord(options.registryPath, target);

      const warning = record(gatewayAudit(configPath, ctx.actor), {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.import.undo",
        reason: `bringing servers in from ${LABELS[body.scope]} undone via the console by ${ctx.actor}: ${put.restored.length} put back in ${target.path}, ${removing.length} removed from this gateway`,
        outcome: "completed",
        args_redacted: {
          scope: body.scope,
          client_config: target.path,
          restored: put.restored,
          removed: removing,
          rules_removed: removedRules,
          secrets_deleted: keysDeleted,
          registry_id: entry.id
        }
      });
      return {
        restored: put.restored,
        missing: put.missing,
        removed: removing,
        keptInToolbox,
        extensions: rec.items.filter((i) => i.source === "extension").map((i) => ({ id: i.key, name: i.name })),
        keysDeleted,
        keysKept,
        restartHint: restartHintFor(target, process.platform),
        note: notes.length > 0 ? notes.join(" ") : null,
        warning
      };
    })
  ];
}
