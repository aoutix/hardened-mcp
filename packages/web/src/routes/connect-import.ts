import { parseDocument } from "yaml";
import { z } from "zod";
import { SecretStore } from "hmcp-core";
import { putBackInClient, restartHintFor, type Scope } from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { type Route, route, unprocessable } from "../http.js";
import { commitGatewayText, readGatewayFile, sameExcept } from "../model/gateway-config.js";
import { deleteImportRecord, readLiveImportRecord, upstreamDigest, writeImportRecord, type ImportItem } from "../model/import-record.js";
import { adoptToolboxId, asHttp, bringIn, connectedToolbox } from "../model/bring-in.js";
import { LABELS, ScopeSchema, gatewayAudit, parse, projectDirOf, record } from "./connect.js";
import { removeServerRules } from "./runtime.js";
import { secretUsage } from "./servers-add.js";

export { rollBack } from "../model/bring-in.js";

/**
 * "Bring in servers": moving the servers an AI app runs by itself into the
 * toolbox it is connected to, so every call they make is checked. The work
 * is `bringIn`'s (model/bring-in.ts), which says how; this is its door from
 * the console, and the door for its Undo.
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

export function connectImportRoutes(options: ApiOptions): Route[] {
  return [
    route("POST", "/api/v1/connect/import", async (ctx) => {
      const body = parse(ImportBody, ctx.body);
      const cwd = projectDirOf(body.projectDir);
      const toolbox = connectedToolbox(options, body.scope, cwd);
      adoptToolboxId(options.registryPath, toolbox);
      const { toolbox: _toolbox, held: _held, probed: _probed, made: _made, ...result } = await bringIn({
        options,
        scope: body.scope,
        cwd,
        names: body.names,
        extensions: body.extensions,
        acknowledged: body.acknowledged,
        toolbox,
        actor: ctx.actor
      });
      return result;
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
      return undoImport(options, body.scope, projectDirOf(body.projectDir), ctx.actor);
    })
  ];
}

/** Undo "Bring in servers" for one app, as `/connect/import/undo` does it; also one-click connect's Undo. */
export async function undoImport(
  options: ApiOptions,
  scope: Scope,
  cwd: string,
  actor: string,
  /** Only these of the record's items (one-click Undo's own); the rest stay in the record. Default: all. */
  only?: (item: ImportItem) => boolean
) {
  const connected = connectedToolbox(options, scope, cwd);
  adoptToolboxId(options.registryPath, connected);
  const { target, entry, server, configPath, home } = connected;
  /*
   * As it still stands: a server the app's own undo record no longer
   * holds was given back already (an Undo that then failed on the
   * toolbox, or `adopt --revert` at a terminal), and isn't asked for twice.
   */
  const rec = readLiveImportRecord(options.registryPath, target);
  const mine = rec && rec.gateway_id === entry.id ? (only ? rec.items.filter(only) : rec.items) : [];
  if (!rec || mine.length === 0) {
    throw unprocessable(`There is nothing to undo: no servers were brought in from ${LABELS[scope]} here.`);
  }
  // Back in the app already (an Undo that failed half-way): only the toolbox's copy and keys are left to remove.
  const fromApp = mine.filter((i) => i.source === "config" && !i.back_in_app).map((i) => i.key);
  const added = mine.filter((i) => i.added);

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
    put = putBackInClient({ scope: scope, cwd, home }, fromApp, { where: rec.where ?? target.where });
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
        `${LABELS[scope]} has its servers back, but they could not be taken out of the toolbox (${why}), so they are in both for now. ` +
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
  for (const name of mine.filter((i) => !keptInToolbox.includes(i.upstream)).flatMap((i) => i.keys_created)) {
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
  // Items this Undo was not asked about stay, so their own Undo still works.
  const rest = rec.items.filter((i) => !mine.includes(i));
  if (rest.length > 0) writeImportRecord(options.registryPath, target, { ...rec, items: rest });
  else deleteImportRecord(options.registryPath, target);

  const warning = record(gatewayAudit(configPath, actor), {
    tool: "(connect)",
    effect: null,
    decision: "allow",
    rule_id: "connect.import.undo",
    reason: `bringing servers in from ${LABELS[scope]} undone via the console by ${actor}: ${put.restored.length} put back in ${target.path}, ${removing.length} removed from this gateway`,
    outcome: "completed",
    args_redacted: {
      scope: scope,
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
    extensions: mine.filter((i) => i.source === "extension").map((i) => ({ id: i.key, name: i.name })),
    keysDeleted,
    keysKept,
    restartHint: restartHintFor(target, process.platform),
    note: notes.length > 0 ? notes.join(" ") : null,
    warning
  };
}
