import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { SecretStore, expandPath, readRegistry, type RegistryEntry } from "hmcp-core";
import {
  GuardInstallError,
  adoptRevert,
  backupPath,
  connectClient,
  detectClients,
  guardStatus,
  importCandidates,
  installGuard,
  outdatedLaunch,
  loadGatewayConfig,
  restartHintFor,
  uninstallGuard,
  type ImportCandidate,
  type Upstream
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { HttpError, route, unprocessable, type Route } from "../http.js";
import { APPS, type AppChoice } from "../model/apps.js";
import { appServersFor, connectionState, targetFor, type AppServer } from "../model/app-servers.js";
import {
  allNotes,
  backupStamp,
  deleteNote,
  noteMatches,
  readNote,
  safeToDelete,
  toolboxDigests,
  unchangedSinceMade,
  writeNote,
  type AppNote,
  type NoteItem
} from "../model/app-connect-note.js";
import { adoptToolboxId, asHttp, bringIn, connectedToolbox, otherAppsUsing, type BringInResult, type Connected, type NewToolboxChoice } from "../model/bring-in.js";
import { egressChangesFor, readGatewayFile } from "../model/gateway-config.js";
import { deleteImportRecord, readImportRecord, readLiveImportRecord, upstreamDigest } from "../model/import-record.js";
import { removeNewToolbox } from "../model/new-toolbox.js";
import { removeProvisional, saveProvisional } from "../model/provisional-tools.js";
import { loadServer } from "../model/server.js";
import { toolboxLabel } from "../model/toolbox-label.js";
import { LABELS, gatewayAudit, launchOf, parse, pathDirsFromEnv, projectDirOf, record, recordRefresh, withoutSameFile, type ConnectDeps } from "./connect.js";
import { undoImport } from "./connect-import.js";
import { DEFAULT_GATEWAY_ID, DEFAULT_GATEWAY_LABEL, secretUsage } from "./servers-add.js";

/**
 * "Connect your AI app" in one click: no project folder, no server set up by
 * hand. The app's own servers are read, tested, and moved behind a toolbox,
 * and the app is connected to that toolbox. Its Undo puts it all back.
 *
 * All the moving is `bringIn`'s (model/bring-in.ts), with its rules intact:
 * every server is tested first, only the ones that connected move, and a
 * refusal part-way puts every write back. This adds:
 *
 * - Nothing that loosens protection is done on the click alone. A server
 *   that would need an OK stays in the app, listed in `left` as "needs-ok".
 *   The one exception: the allow-list entry for a server's own HTTPS address
 *   on a plain DNS name, which the app already reaches. Those addresses are
 *   listed in the reply (`allowedHosts`) and written in the activity log.
 * - An app's servers never go into a toolbox the person didn't choose. One
 *   is used without asking only when the app is already connected to it, or
 *   when a one-click connect made it and every server in it is this app's
 *   own or one this app already has. Any other toolbox must be named in the
 *   request, as the page showed it. With no toolbox at all, one is made.
 * - A toolbox that already lets servers reach the local network accepts no
 *   new address on a click: a public-looking name may lead somewhere private.
 * - A note of what this did (model/app-connect-note.ts), so Undo takes back
 *   exactly that and nothing a person did by hand.
 * - What each server offered when tested (model/provisional-tools.ts), so its
 *   tools can be shown before the app has started the toolbox.
 *
 * Names only go back to the browser, as with Bring in servers.
 */

export interface ConnectAppDeps extends ConnectDeps {
  /** Whether the app looks open right now: advice only, never a reason to refuse. Null when it can't be told. */
  readonly running?: (app: AppChoice) => Promise<boolean | null>;
}

const APP_IDS = APPS.map((a) => a.id) as [string, ...string[]];
const REGISTRY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const AppBody = z
  .object({
    app: z.enum(APP_IDS),
    /** Claude Code only: also turn on the guard, which records Claude Code's own tools. */
    guard: z.boolean().optional(),
    /** The toolbox the page showed, to confirm putting the app's servers into one that has servers of its own. */
    toolbox: z.string().regex(REGISTRY_ID).optional(),
    // Used only when a toolbox has to be made. The same limits as POST /gateways.
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "a name is lower-case letters, digits, dashes and underscores").optional(),
    label: z.string().min(1).max(200).optional(),
    /** Where Claude Code's one-project servers are looked for. Default: the console's own folder. Nothing in it is written. */
    projectDir: z.string().min(1).optional(),
    confirm: z.literal(true)
  })
  .strict();

const UndoBody = z.object({ app: z.enum(APP_IDS), projectDir: z.string().min(1).optional(), confirm: z.literal(true) }).strict();

/* ------------------------------------------------------------- helpers */

/** Where the older "Undo connection" button is, named the same way on the page and here. */
export const OLDER_UNDO = `"Undo connection" under Advanced in Connect your AI app`;

/** Whether a toolbox is only watching or protecting, as the picker says it. Null when it can't be read. */
function modeOf(entry: RegistryEntry): "watching" | "protecting" | null {
  try {
    return loadServer(entry).policy.enforcement === "enforce" ? "protecting" : "watching";
  } catch {
    return null;
  }
}

/** The process names an app runs as, for the "quit it first" hint. Apps not listed are not checked. */
const PROCESS_NAMES: Readonly<Record<string, readonly string[]>> = {
  "claude-desktop": ["Claude"],
  cursor: ["Cursor"],
  codex: ["ChatGPT", "codex"],
  windsurf: ["Windsurf"]
};

/** `pgrep -x`: advice only, so any failure is "can't tell". */
export function pgrepRunning(app: AppChoice): Promise<boolean | null> {
  const names = PROCESS_NAMES[app.id];
  if (!names || process.platform === "win32") return Promise.resolve(null);
  const one = (name: string) =>
    new Promise<boolean | null>((done) => {
      execFile("pgrep", ["-x", name], { timeout: 2_000, windowsHide: true }, (err) => {
        if (!err) return done(true);
        // pgrep exits 1 for "no such process"; anything else (not installed, timed out) is "can't tell".
        done((err as { code?: unknown }).code === 1 ? false : null);
      });
    });
  return Promise.all(names.map(one)).then((r) => (r.includes(true) ? true : r.includes(null) ? null : false));
}

/**
 * The toolbox an app that isn't connected yet would go into: the only one
 * there is, else the first one made in the console (under ~/.hmcp/gateways).
 * Null when there is none of either, and then one is made.
 */
function defaultToolbox(registryPath: string): RegistryEntry | null {
  const gateways = readRegistry(registryPath).servers.filter((s) => s.kind === "gateway");
  if (gateways.length === 1) return gateways[0]!;
  const made = resolve(homedir(), ".hmcp", "gateways") + sep;
  return gateways.find((s) => resolve(expandPath(s.config_path)).startsWith(made)) ?? null;
}

/** The server names in a toolbox, for the page to show before anything goes into it. */
function toolboxServers(entry: RegistryEntry): string[] {
  try {
    return loadGatewayConfig(resolve(expandPath(entry.config_path))).config.upstreams.map((u) => u.name);
  } catch {
    return [];
  }
}

/**
 * A toolbox one click may put this app into without asking: one a one-click
 * connect made (by a note that still describes a real connection), in which
 * every server is either this app's own -- from this app's matching note, as
 * it was brought in -- or one this app already has itself, so connecting
 * hands it nothing new. A toolbox holding another app's servers is asked
 * about, like any other.
 */
function oneClickToolboxFor(registryPath: string, entry: RegistryEntry, app: AppChoice, cwd: string): boolean {
  const home = homedir();
  const configPath = resolve(expandPath(entry.config_path));
  // A note left by a connection undone some other way (`adopt --revert` at a terminal, say) never counts.
  const live = allNotes(registryPath).filter((n) => {
    const scope = APPS.find((a) => a.id === n.app)?.scope;
    return scope !== undefined && scope === n.scope && noteMatches(n, targetFor(scope, cwd, home));
  });
  if (!live.some((n) => n.created_toolbox?.id === entry.id && resolve(n.created_toolbox.configPath) === configPath)) return false;
  let upstreams: readonly Upstream[];
  try {
    upstreams = loadGatewayConfig(configPath).config.upstreams;
  } catch {
    return false;
  }
  const own = live
    .filter((n) => n.app === app.id && n.gateway_id === entry.id)
    .flatMap((n) => n.items.filter((i) => i.added && i.digest !== undefined));
  let alreadyHas: Set<string>;
  try {
    const { candidates } = importCandidates({ scope: app.scope, cwd, home, gatewayConfigPath: configPath, secrets: new SecretStore() });
    alreadyHas = new Set(candidates.flatMap((c) => (c.inToolbox !== undefined ? [c.inToolbox] : [])));
  } catch {
    return false;
  }
  return upstreams.every((u) => alreadyHas.has(u.name) || own.some((i) => i.upstream === u.name && i.digest === upstreamDigest(u)));
}

/** A name for a new toolbox whose folder and id are both free: "main", then "main-2", ... */
function freeToolboxName(registryPath: string): string {
  const taken = new Set(readRegistry(registryPath).servers.map((s) => s.id));
  for (let n = 1; n <= 50; n++) {
    const name = n === 1 ? DEFAULT_GATEWAY_ID : `${DEFAULT_GATEWAY_ID}-${n}`;
    const dir = join(homedir(), ".hmcp", "gateways", name);
    if (!taken.has(name) && !existsSync(join(dir, "gateway.yaml")) && !existsSync(join(dir, "policy.yaml"))) return name;
  }
  // Every one taken: the toolbox plan refuses it, in words.
  return DEFAULT_GATEWAY_ID;
}

/** A DNS name of at least two labels: no wildcard, no `?`, nothing a pattern could match more than once. */
const PLAIN_DNS = /^[a-z0-9-]+(\.[a-z0-9-]+)+\.?$/i;

/**
 * The allow-list entry (`host` or `host:port`) for a server reached over
 * HTTPS at a plain public DNS name, or null for anything else: another
 * protocol, a wildcard or odd host (`*.example.com`, also when written
 * `%2a`), a bare IPv4 or IPv6 address, localhost, a `.local` name, or one the
 * app's settings place on the local network.
 */
export function plainHttpsEntry(upstream: Upstream, needsLocalHttp = false): string | null {
  if (upstream.transport !== "http") return null;
  let url: URL;
  try {
    url = new URL(upstream.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname;
  if (!PLAIN_DNS.test(host)) return null;
  const bare = host.toLowerCase().replace(/\.$/, "");
  if (isIP(bare) !== 0 || bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local")) return null;
  const changes = egressChangesFor(upstream, { localNetwork: needsLocalHttp });
  if (changes.some((c) => c.kind === "egress-local-network" || c.kind === "egress-plain-http")) return null;
  const allow = changes.find((c) => c.kind === "egress-allow");
  return allow && allow.kind === "egress-allow" ? allow.host : null;
}

/** The one loosening a click may carry: that entry on the allow-list, and the POST its protocol needs. */
export function ownHttpsAddress(line: string, upstream: Upstream, server: { readonly needsLocalHttp: boolean } = { needsLocalHttp: false }): boolean {
  const entry = plainHttpsEntry(upstream, server.needsLocalHttp);
  if (entry === null) return false;
  return line === "Your toolbox may send POST requests" || line === `Your toolbox may connect to ${entry}`;
}

/**
 * What a click may accept for this toolbox. One that already lets servers
 * reach the local network (`block_private_ips: false`) accepts no new
 * address at all: a plain-looking name such as `nas.lan` may lead to a
 * private address there, and nothing about the name can tell.
 */
function holdFor(toolbox: Connected | null): NonNullable<Parameters<typeof bringIn>[0]["hold"]> {
  if (toolbox && toolbox.server.policy.egress.block_private_ips === false) {
    return {
      accept: () => false,
      why: "It needs your OK first: this toolbox already lets servers reach your local network, so a new web address can't be checked to be a public one."
    };
  }
  return { accept: ownHttpsAddress };
}

type LeftKind = "cant-move" | "failed" | "needs-ok" | "project-only" | "off";
interface Left {
  name: string;
  kind: LeftKind;
  why: string;
}
interface Planned {
  auto: boolean;
  kind?: LeftKind;
  why?: string;
  /** The preview couldn't tell, so it says the server may need an OK rather than that it will move. */
  maybe?: true;
}

const MAY_NEED_OK = "It may need your OK: the console couldn't tell ahead of time whether bringing it in would let more through.";
const keyOf = (source: string, key: string) => `${source}:${key}`;

/**
 * What one click would decide for each server, worked out the way the click
 * works it out (`bringIn` stopped before anything starts) against the toolbox
 * it would use. Whether a server then answers its test can't be known ahead.
 */
async function previewFor(
  options: ApiOptions,
  app: AppChoice,
  cwd: string,
  chosen: RegistryEntry | null,
  entryName: string | null
): Promise<Map<string, Planned>> {
  const out = new Map<string, Planned>();
  const home = homedir();
  let toolbox: Connected | NewToolboxChoice;
  let configPath: string | undefined;
  if (chosen) {
    try {
      configPath = resolve(expandPath(chosen.config_path));
      toolbox = { target: targetFor(app.scope, cwd, home), entry: chosen, server: loadServer(chosen), configPath, entryName: entryName ?? "hmcp", home };
    } catch {
      return out;
    }
  } else {
    toolbox = { new: { name: freeToolboxName(options.registryPath) } };
  }
  let candidates: readonly ImportCandidate[];
  try {
    candidates = importCandidates({
      scope: app.scope,
      cwd,
      home,
      ...(configPath ? { gatewayConfigPath: configPath, entryName: entryName ?? "hmcp" } : {}),
      secrets: new SecretStore()
    }).candidates;
  } catch {
    return out;
  }
  const wanted = candidates.filter((c) => c.importable && !(c.source === "extension" && c.enabled === false));
  if (wanted.length === 0) return out;
  try {
    const dry = await bringIn({
      options,
      scope: app.scope,
      cwd,
      names: wanted.filter((c) => c.source === "config").map((c) => c.key),
      extensions: wanted.filter((c) => c.source === "extension").map((c) => c.key),
      toolbox,
      actor: "preview",
      hold: holdFor("new" in toolbox ? null : toolbox),
      dryRun: true
    });
    for (const h of dry.held) out.set(keyOf(h.source, h.key), { auto: false, kind: "needs-ok", why: h.why });
    if (dry.warning) for (const c of wanted) if (!out.has(keyOf(c.source, c.key))) out.set(keyOf(c.source, c.key), { auto: false, kind: "needs-ok", why: MAY_NEED_OK, maybe: true });
    for (const c of wanted) if (!out.has(keyOf(c.source, c.key))) out.set(keyOf(c.source, c.key), { auto: true });
  } catch {
    for (const c of wanted) out.set(keyOf(c.source, c.key), { auto: false, kind: "needs-ok", why: MAY_NEED_OK, maybe: true });
  }
  return out;
}

/** How one server the app has is treated by one click, as the picker shows it before anything runs. */
function plannedFor(s: AppServer, preview: Map<string, Planned>): Planned {
  if (!s.importable) return { auto: false, kind: "cant-move", why: s.reason ?? "It can't be brought in." };
  if (s.source === "extension" && s.enabled === false) {
    return { auto: false, kind: "off", why: "It is switched off in Claude Desktop, so it is left as it is." };
  }
  return preview.get(keyOf(s.source, s.source === "extension" ? (s.extensionId ?? s.name) : s.name)) ?? { auto: false, kind: "needs-ok", why: MAY_NEED_OK, maybe: true };
}

/** Claude Code's servers for one project only, which stay where they are. */
function projectOnly(app: AppChoice, cwd: string, registryPath: string): (AppServer & { scope: string; auto: false; kind: LeftKind; why: string })[] {
  if (app.id !== "claude-code") return [];
  const scopes = withoutSameFile(detectClients({ cwd }).filter((c) => c.scope === "local" || c.scope === "project")).map((c) => c.scope);
  return scopes.flatMap((scope) =>
    appServersFor(scope, cwd, registryPath).servers.map((s) => ({
      ...s,
      scope,
      auto: false as const,
      kind: "project-only" as const,
      why: `It is set for one project only (${cwd}), so it stays in Claude Code. Bring it in from Advanced if you want it in every project.`
    }))
  );
}

/** What stays out of the activity log after connecting, in plain words. */
function notRecordedFor(app: AppChoice, guardOn: boolean, left: readonly Left[]): string[] {
  const out: string[] = [];
  if (app.id === "claude-code") {
    if (!guardOn) {
      out.push("Claude Code's own tools: reading and editing files, running commands, opening web pages (turn on recording Claude Code's own actions to record them)");
    }
  } else if (app.id === "claude-desktop") {
    out.push("Claude Desktop's own built-in tools");
  } else if (app.id === "codex") {
    out.push("Codex's and the ChatGPT app's own built-in tools");
  } else {
    out.push(`${app.name}'s own built-in tools`);
  }
  if (app.id === "claude-desktop" || app.id === "claude-code") {
    out.push("Connectors (add-ons) you added on claude.ai: they run in your Claude account, not on this computer");
  }
  if (app.id === "codex") out.push("Connectors added to your ChatGPT account: they run in OpenAI's cloud, not on this computer");
  for (const l of left) out.push(`"${l.name}", which stays in ${app.name}`);
  return out;
}

/** Apps whose servers live in a company's cloud, which a toolbox on this computer can't sit in front of. */
const CLOUD = [
  {
    label: "Claude on claude.ai",
    note: "Connectors (add-ons) you added on claude.ai live in your Claude account, not on this computer, so they can't be connected from here."
  },
  {
    label: "ChatGPT on chatgpt.com",
    note:
      "ChatGPT on chatgpt.com, and connectors added to your ChatGPT account, live in OpenAI's cloud. They need a public web address " +
      "with sign-in, which a toolbox on this computer isn't."
  },
  { label: "Gemini on the web", note: "Gemini's web app runs in Google's cloud, so it can't reach a toolbox on this computer." }
];

async function pathDirsOf(deps: ConnectDeps): Promise<string[]> {
  let dirs: string[] = [];
  try {
    dirs = (await deps.pathDirs?.()) ?? [];
  } catch {
    // The machine check failing is no reason to refuse; the console's own PATH stands in.
  }
  return dirs.length > 0 ? dirs : pathDirsFromEnv();
}

function appFor(id: string): AppChoice {
  return APPS.find((a) => a.id === id)!;
}

/** A 409 that says which toolbox the page should show and confirm. */
function chooseToolbox(message: string, entry: RegistryEntry | null): HttpError {
  return new HttpError(409, "conflict", message, {
    needs: "toolbox",
    toolbox: entry ? { id: entry.id, label: toolboxLabel(entry), servers: toolboxServers(entry) } : null
  });
}

/**
 * A refusal, with what could not be put back added to it. Its words must not
 * say nothing changed while the app is still connected.
 */
function withProblems(err: unknown, problems: readonly string[]): unknown {
  if (problems.length === 0) return err;
  const base = err instanceof HttpError ? err : unprocessable((err as Error).message ?? String(err));
  const message = `${base.message.replace(/nothing was changed/gi, "the servers were left as they were")} Also: ${problems.join("; ")}.`;
  return new HttpError(base.status, base.code, message, base.detail);
}

/* -------------------------------------------------------------- routes */

export function connectAppRoutes(options: ApiOptions, deps: ConnectAppDeps = {}): Route[] {
  const guardHome = () => options.home ?? homedir();
  return [
    /** Every app this build can connect, what each has, and what one click would do with it. Writes nothing. */
    route("GET", "/api/v1/connect/apps", async (ctx) => {
      const cwd = projectDirOf(ctx.query.get("projectDir"));
      const home = homedir();
      const reports = detectClients({ cwd });
      const fallback = defaultToolbox(options.registryPath);
      const rows = readRegistry(options.registryPath).servers;
      const apps = [];
      // One app after another: each preview reads the same files, and none of them is slow.
      for (const app of APPS) {
        const report = reports.find((r) => r.scope === app.scope)!;
        const info = appServersFor(app.scope, cwd, options.registryPath);
        const attached = info.attachedTo ? rows.find((s) => s.id === info.attachedTo!.gatewayId) : undefined;
        const chosen = attached ?? (info.connection === null ? fallback : null);
        let running: boolean | null = null;
        try {
          running = deps.running ? await deps.running(app) : null;
        } catch {
          running = null;
        }
        const preview = await previewFor(options, app, cwd, chosen, info.attachedTo?.entryName ?? null);
        // One-click Undo, offered on the card after a reload: a note from a click that still describes this connection.
        const note = readNote(options.registryPath, app.id);
        const undoable = info.connection === "console" && !!note && noteMatches(note, targetFor(app.scope, cwd, home));
        // Connected, but its entry starts an older copy of the toolbox than this one: said before the click. Reads only.
        const outdated =
          info.connection === "console" && attached && info.attachedTo
            ? outdatedLaunch({
                scope: app.scope,
                cwd,
                home,
                gatewayConfigPath: resolve(expandPath(attached.config_path)),
                entryName: info.attachedTo.entryName,
                pathDirs: pathDirsFromEnv(),
                ...launchOf(options)
              })
            : null;
        apps.push({
          id: app.id,
          label: app.name,
          scope: app.scope,
          scopeLabel: app.label,
          // Windsurf's folder outlives it (it is Devin Desktop now): only a settings file says it is in use.
          installed: app.id === "windsurf" ? report.exists : report.installed,
          connected: info.connection === "console",
          connection: info.connection,
          undoable,
          outdated,
          toolbox: chosen
            ? {
                id: chosen.id,
                label: toolboxLabel(chosen),
                servers: toolboxServers(chosen),
                // Watching or protecting: what recording Claude Code's own actions would then do.
                mode: modeOf(chosen),
                // Send its id back as `toolbox` to confirm: it has servers the person may not want this app to have.
                needsConfirm: !attached && !oneClickToolboxFor(options.registryPath, chosen, app, cwd)
              }
            : null,
          running,
          error: report.error,
          servers: [...info.servers.map((s) => ({ ...s, scope: app.scope, ...plannedFor(s, preview) })), ...projectOnly(app, cwd, options.registryPath)]
        });
      }
      return {
        toolbox: fallback ? { id: fallback.id, label: toolboxLabel(fallback), servers: toolboxServers(fallback) } : null,
        apps,
        cloud: CLOUD
      };
    }),

    route("POST", "/api/v1/connect/app", async (ctx) => {
      const body = parse(AppBody, ctx.body);
      const app = appFor(body.app);
      if (body.guard === true && app.id !== "claude-code") {
        throw unprocessable("Recording Claude Code's own actions only works with Claude Code, so it can only be turned on with Claude Code.");
      }
      const scope = app.scope;
      const cwd = projectDirOf(body.projectDir);
      const home = homedir();
      const target = targetFor(scope, cwd, home);
      const state = connectionState(target, options.registryPath, { cwd, home });
      if (state.kind === "adopt") {
        throw unprocessable(
          `${app.name} was connected the older way, which already moved its servers into its toolbox. Use ${OLDER_UNDO}, then connect it again here.`
        );
      }
      if (state.kind === "entry-missing" || state.kind === "toolbox-missing") {
        throw unprocessable(
          `${app.name} has a connection from this console that no longer works (${state.kind === "entry-missing" ? "its toolbox entry is gone from its settings" : "its toolbox is no longer in the console"}). ` +
            `Use ${OLDER_UNDO}, then connect it again here.`
        );
      }
      // An earlier note counts only while it still describes this very connection.
      const written = readNote(options.registryPath, app.id);
      const before = written && noteMatches(written, target) ? written : undefined;
      const alreadyConnected = state.kind === "console";
      const pathDirs = await pathDirsOf(deps);
      const warnings: string[] = [];
      const problems: string[] = [];

      /* the toolbox: the one it's connected to, one the person confirmed, a one-click one, or a new one */
      let connected: Connected | null = null;
      let attachedHere = false;
      let updated: { from: string; to: string } | null = null;
      if (alreadyConnected) {
        connected = connectedToolbox(options, scope, cwd);
        if (body.toolbox !== undefined && body.toolbox !== connected.entry.id) {
          throw chooseToolbox(`${app.name} is already connected to ${toolboxLabel(connected.entry)}, not the toolbox you chose. Check again.`, connected.entry);
        }
        // Its toolbox found by what it runs, under a new id: its records are pointed at that id first.
        adoptToolboxId(options.registryPath, connected);
        // Its entry may start an older copy of the toolbox (an upgrade since): pointed at this one, nothing else changed.
        const at = { scope, cwd, home, gatewayConfigPath: connected.configPath, entryName: connected.entryName, pathDirs, ...launchOf(options) };
        // Why it was left alone is said only when the card offered the update, not on every click.
        const offered = outdatedLaunch(at) !== null;
        try {
          const again = await connectClient({ ...at, registryId: connected.entry.id, refresh: true });
          updated = again.refreshed;
          if (again.leftAsIs && offered) warnings.push(again.leftAsIs);
          const w = recordRefresh(connected.configPath, ctx.actor, scope, again, connected.entry.id);
          if (w) warnings.push(w);
        } catch (err) {
          warnings.push(`${app.name} still starts the copy of your toolbox it started before, because updating it failed: ${(err as Error).message}`);
        }
      } else {
        const existing = defaultToolbox(options.registryPath);
        if (!existing && body.toolbox !== undefined) {
          throw chooseToolbox("The toolbox you chose is no longer in the console, so nothing was changed. Check again.", null);
        }
        if (existing) {
          if (body.toolbox !== undefined && body.toolbox !== existing.id) {
            throw chooseToolbox(`${app.name} would go into ${toolboxLabel(existing)}, not the toolbox you chose, so nothing was changed. Check again.`, existing);
          }
          if (body.toolbox === undefined && !oneClickToolboxFor(options.registryPath, existing, app, cwd)) {
            const servers = toolboxServers(existing);
            throw chooseToolbox(
              `${app.name}'s servers would go into ${toolboxLabel(existing)}, which already has servers of its own` +
                (servers.length > 0 ? ` (${servers.join(", ")})` : "") +
                `, and ${app.name} would be able to use them too. Nothing was changed. Choose that toolbox on the page to confirm.`,
              existing
            );
          }
          const configPath = resolve(expandPath(existing.config_path));
          let attached;
          try {
            attached = await connectClient({ scope, cwd, home, gatewayConfigPath: configPath, pathDirs, registryId: existing.id, ...launchOf(options) });
          } catch (err) {
            asHttp(err);
          }
          if (attached.alreadyConnected) {
            throw unprocessable(
              `${app.name} already has an entry ("${attached.entryName}") running ${toolboxLabel(existing)}, made outside this console, so there is no connection here to bring servers into. ` +
                `Remove that entry from its settings, then connect again.`
            );
          }
          attachedHere = true;
          const warning = record(gatewayAudit(configPath, ctx.actor), {
            tool: "(connect)",
            effect: null,
            decision: "allow",
            rule_id: "connect.attach",
            reason: `${LABELS[scope]} connected to this gateway via the console by ${ctx.actor}, as "${attached.entryName}" in ${attached.configPath}`,
            outcome: "completed",
            args_redacted: { scope, client_config: attached.configPath, entry: attached.entryName, registry_id: existing.id }
          });
          if (warning) warnings.push(warning);
          try {
            connected = connectedToolbox(options, scope, cwd);
          } catch (err) {
            await undoAttach(options, app, cwd, home, problems);
            throw withProblems(err, problems);
          }
        }
      }

      // The one-click note that made this toolbox, if any, and whether its files are still as it left them.
      const creator = connected ? allNotes(options.registryPath).find((n) => n.created_toolbox?.id === connected!.entry.id) : undefined;
      const creatorUnchanged = creator?.created_toolbox ? unchangedSinceMade(creator.created_toolbox) : false;

      // Set once the servers have moved: from then on nothing is undone here, and nothing after it throws.
      let committed = false;
      try {
        /* what the app has, and what one click does with each */
        let candidates: readonly ImportCandidate[] = [];
        let malformed: readonly { name: string; message: string }[] = [];
        try {
          ({ candidates, malformed } = importCandidates({
            scope,
            cwd,
            home,
            ...(connected ? { gatewayConfigPath: connected.configPath, entryName: connected.entryName } : {}),
            secrets: new SecretStore()
          }));
        } catch (err) {
          asHttp(err);
        }
        const left: Left[] = [];
        const names: string[] = [];
        const extensions: string[] = [];
        for (const c of candidates) {
          if (!c.importable) left.push({ name: c.name, kind: "cant-move", why: c.reason ?? "It can't be brought in." });
          else if (c.source === "extension" && c.enabled === false) {
            left.push({ name: c.name, kind: "off", why: "It is switched off in Claude Desktop, so it is left as it is." });
          } else (c.source === "config" ? names : extensions).push(c.key);
        }
        for (const m of malformed) left.push({ name: m.name, kind: "cant-move", why: `Its entry in ${app.name}'s settings can't be read: ${m.message}` });
        for (const s of projectOnly(app, cwd, options.registryPath)) left.push({ name: s.name, kind: s.kind, why: s.why });

        if (!connected && names.length === 0 && extensions.length === 0) {
          return { status: "needs-server" as const, app: app.id, left };
        }

        const result: BringInResult | null =
          names.length + extensions.length > 0
            ? await bringIn({
                options,
                scope,
                cwd,
                names,
                extensions,
                toolbox: connected ?? { new: { name: body.name ?? freeToolboxName(options.registryPath), label: body.label ?? DEFAULT_GATEWAY_LABEL } },
                actor: ctx.actor,
                pathDirs,
                hold: holdFor(connected)
              })
            : null;
        committed = true;
        for (const f of result?.failures ?? []) left.push({ name: f.name, kind: "failed", why: f.message });
        for (const h of result?.held ?? []) left.push({ name: h.name, kind: "needs-ok", why: h.why });
        // A new toolbox is never made empty: none of the servers connected, and nothing was written.
        const toolbox =
          result?.toolbox ??
          (connected
            ? { id: connected.entry.id, label: toolboxLabel(connected.entry), configPath: connected.configPath, created: false, entryName: connected.entryName }
            : null);
        if (!toolbox) return { status: "needs-server" as const, app: app.id, left };
        if (result?.warning) warnings.push(result.warning);
        try {
          saveProvisional(options.registryPath, toolbox.id, result?.probed ?? []);
        } catch (err) {
          warnings.push(`The tools couldn't be noted for the console to show before the toolbox runs (${(err as Error).message}).`);
        }

        const imported = (result?.imported ?? []).map((i) => ({ name: i.name, upstream: i.upstream, tools: i.tools }));
        const takenOut = (result?.takenOut ?? []).map((t) => ({ name: t.name, upstream: t.upstream }));
        /* the HTTPS addresses the click put on the allow-list, said back so the person sees them */
        let allowedHosts: string[] = [];
        try {
          const now = loadGatewayConfig(toolbox.configPath).config.upstreams;
          allowedHosts = [
            ...new Set(
              imported.flatMap((i) => {
                const u = now.find((x) => x.name === i.upstream);
                const entry = u ? plainHttpsEntry(u) : null;
                return entry ? [entry] : [];
              })
            )
          ];
        } catch {
          /* the toolbox's file can't be read now; the activity log still has them */
        }

        /* the guard, for Claude Code, if asked */
        // Carried only from a note that still matches, for this same toolbox.
        const carry = before && before.gateway_id === toolbox.id ? before : undefined;
        let guard: AppNote["guard"] = carry?.guard && resolve(carry.guard.config_path) === resolve(toolbox.configPath) ? carry.guard : null;
        if (body.guard === true) {
          const where = { scope: "user" as const, home: guardHome() };
          try {
            const status = guardStatus(where);
            if (status.installed && status.configPath !== null && resolve(status.configPath) !== resolve(toolbox.configPath)) {
              warnings.push("Claude Code's own actions are already recorded by another toolbox, so that was left as it is.");
            } else {
              const installed = installGuard({
                ...where,
                configPath: toolbox.configPath,
                entryName: toolbox.entryName,
                ...(options.guardCliPath ? { local: true, cliPath: options.guardCliPath } : {})
              });
              if (installed.changed) {
                guard = { settings_path: installed.settingsPath, config_path: resolve(toolbox.configPath) };
                const w = record(gatewayAudit(toolbox.configPath, ctx.actor), {
                  tool: "(guard)",
                  effect: null,
                  decision: "allow",
                  rule_id: "guard.install",
                  reason: `recording Claude Code's own actions was turned on by ${ctx.actor} in the console, while connecting Claude Code: hooks added to ${installed.settingsPath}`,
                  outcome: "completed",
                  args_redacted: { scope: "user", settings: installed.settingsPath, server_id: toolbox.id }
                });
                if (w) warnings.push(w);
              } else if (guard === null) {
                // Already on, exactly so, before this: not this connect's to turn off.
                warnings.push("Claude Code's own actions were already recorded by this toolbox, so Undo will leave that on.");
              }
            }
          } catch (err) {
            const why = err instanceof GuardInstallError ? err.message : `it was refused (${(err as Error).message})`;
            warnings.push(`Claude Code is connected, but recording Claude Code's own actions couldn't be turned on: ${why}`);
          }
        }
        // Whether Claude Code's own tools are recorded now, by this connect's guard or one already on for this toolbox.
        const guardNow = (() => {
          if (app.id !== "claude-code") return null;
          try {
            const s = guardStatus({ scope: "user", home: guardHome() });
            return s.installed && s.configPath !== null && resolve(s.configPath) === resolve(toolbox.configPath) ? s.settingsPath : null;
          } catch {
            return null;
          }
        })();

        /* the note Undo needs: this click's own servers, tied to this connection */
        const asked = new Set([...names.map((n) => keyOf("config", n)), ...extensions.map((e) => keyOf("extension", e))]);
        const moved = new Set([...(result?.imported ?? []), ...(result?.takenOut ?? [])].map((x) => keyOf(x.source, x.upstream)));
        const recordNow = readImportRecord(options.registryPath, target);
        const mine: NoteItem[] = (recordNow && recordNow.gateway_id === toolbox.id ? recordNow.items : [])
          .filter((i) => asked.has(keyOf(i.source, i.key)) && moved.has(keyOf(i.source, i.upstream)))
          .map((i) => ({ key: i.key, source: i.source, upstream: i.upstream, added: i.added, ...(i.digest !== undefined ? { digest: i.digest } : {}) }));
        // As in the import record: a copy only taken out again doesn't replace the item that added it.
        const earlierItems = carry?.items ?? [];
        const sameItem = (a: NoteItem, b: NoteItem) => a.key === b.key && a.source === b.source;
        const freshItems = mine.filter((m) => !(m.added === false && earlierItems.some((i) => sameItem(i, m) && i.added && i.upstream === m.upstream)));
        const items = [...earlierItems.filter((i) => !freshItems.some((m) => sameItem(i, m))), ...freshItems];
        const refreshed = (c: NonNullable<AppNote["created_toolbox"]>) => ({ ...c, digests: toolboxDigests(c.configPath, c.policyPath) });
        let createdToolbox: AppNote["created_toolbox"] = null;
        if (result?.made) createdToolbox = refreshed({ ...result.made, files: [...result.made.files], digests: { gateway: "-", policy: "-" } });
        else if (carry?.created_toolbox) createdToolbox = creatorUnchanged && creator?.app === app.id ? refreshed(carry.created_toolbox) : carry.created_toolbox;
        // Another app's one-click made this toolbox: its note learns what this click wrote, if nobody changed the files meanwhile.
        if (creator && creator.app !== app.id && creatorUnchanged && creator.created_toolbox) {
          try {
            writeNote(options.registryPath, { ...creator, created_toolbox: refreshed(creator.created_toolbox) });
          } catch {
            /* that note then keeps its toolbox on Undo, which is the safe way round */
          }
        }
        const stamp = backupStamp(target);
        // One-click Undo needs both the app's backup and this note; without either, it isn't offered.
        let undoable = stamp !== null;
        if (stamp) {
          try {
            writeNote(options.registryPath, {
              version: 2,
              app: app.id,
              scope,
              config_path: target.path,
              gateway_id: toolbox.id,
              backup: stamp,
              // Its connection is this click's, or an earlier click's that is still the one in place.
              connected_here: attachedHere || toolbox.created || (carry !== undefined && alreadyConnected && carry.connected_here),
              created_toolbox: createdToolbox,
              guard,
              items,
              connected_at: carry?.connected_at ?? new Date().toISOString()
            });
          } catch (err) {
            undoable = false;
            warnings.push(`Connected, but the note Undo needs couldn't be saved (${(err as Error).message}); ${OLDER_UNDO} still works.`);
          }
        } else {
          warnings.push(`Connected, but ${app.name}'s undo record couldn't be read, so one-click Undo won't be offered; ${OLDER_UNDO} still works.`);
        }

        const w = record(gatewayAudit(toolbox.configPath, ctx.actor), {
          tool: "(connect)",
          effect: null,
          decision: "allow",
          rule_id: "connect.app",
          reason:
            `${app.name} connected in one click via the console by ${ctx.actor}: ${imported.length} server(s) brought in, ` +
            `${takenOut.length} taken out of the app as already in the toolbox, ${left.length} left in the app` +
            (toolbox.created ? `; toolbox "${toolbox.id}" made for it` : "") +
            (allowedHosts.length > 0 ? `; web addresses allowed: ${allowedHosts.join(", ")}` : ""),
          outcome: "completed",
          args_redacted: {
            app: app.id,
            scope,
            client_config: target.path,
            registry_id: toolbox.id,
            // This click connected the app (rather than finding it connected already).
            connected_here: attachedHere || toolbox.created,
            toolbox_created: toolbox.created,
            imported: imported.map((i) => i.upstream),
            left: left.map((l) => ({ name: l.name, kind: l.kind })),
            allowed_hosts: allowedHosts,
            guard: guard !== null
          }
        });
        if (w) warnings.push(w);

        return {
          status: "connected" as const,
          app: app.id,
          toolbox: { id: toolbox.id, label: toolbox.label, created: toolbox.created },
          configPath: target.path,
          backupPath: backupPath(target),
          alreadyConnected,
          refreshed: updated,
          imported,
          takenOut,
          left,
          allowedHosts,
          // What the servers brought in now offer, as tested.
          toolCount: imported.reduce((n, i) => n + i.tools, 0),
          extensionsToSwitchOff: result?.extensionsToSwitchOff ?? [],
          guard: guardNow !== null ? { settingsPath: guardNow } : null,
          notRecorded: notRecordedFor(app, guardNow !== null, left),
          restartHint: result?.restartHint ?? restartHintFor(target, process.platform),
          otherApps: result?.otherApps ?? otherAppsUsing(toolbox.configPath, target, cwd, home),
          undoable,
          warning: warnings.length > 0 ? warnings.join(" ") : null
        };
      } catch (err) {
        // A connection made a moment ago for this click goes again, so a refusal leaves the app as it was.
        if (attachedHere && !committed) await undoAttach(options, app, cwd, home, problems);
        throw withProblems(err, problems);
      }
    }),

    /**
     * Undo one click, and only what it did: the app gets back the servers
     * this click moved and loses the toolbox's entry if this click connected
     * it; the toolbox loses what this click brought in, and is deleted only
     * when this made it, it is exactly as one-click left it, and no other app
     * or guard runs it; and the guard goes only if this turned it on and it
     * still checks this toolbox.
     */
    route("POST", "/api/v1/connect/app/undo", async (ctx) => {
      const body = parse(UndoBody, ctx.body);
      const app = appFor(body.app);
      const rec = readNote(options.registryPath, app.id);
      if (!rec) throw unprocessable(`There is nothing to undo: ${app.name} wasn't connected with one click here.`);
      const scope = app.scope;
      const cwd = projectDirOf(body.projectDir);
      const home = homedir();
      const target = targetFor(scope, cwd, home);
      const notes: string[] = [];
      const warnings: string[] = [];
      const row = readRegistry(options.registryPath).servers.find((s) => s.id === rec.gateway_id && s.kind === "gateway");
      const configPath = row ? resolve(expandPath(row.config_path)) : null;
      // Opened first: a toolbox deleted below keeps its log, and the record goes beside what it then decided.
      const log = configPath ? gatewayAudit(configPath, ctx.actor) : null;
      const state = connectionState(target, options.registryPath, { cwd, home });
      const stillConnected = noteMatches(rec, target) && state.kind === "console" && state.attached?.gatewayId === rec.gateway_id;

      if (!stillConnected || !configPath) {
        /* the connection was undone or remade some other way: only the guard and this note are left */
        const guardRemoved = removeGuardIfOurs(guardHome(), rec.guard, notes, warnings);
        deleteNote(options.registryPath, app.id);
        return {
          app: app.id,
          restored: [],
          removed: [],
          keptInToolbox: [],
          keysDeleted: [],
          toolboxDeleted: false,
          disconnected: false,
          guardRemoved,
          restartHint: restartHintFor(target, process.platform),
          note: [`${app.name} is no longer connected the way one click connected it, so there was nothing else to put back.`, ...notes].join(" "),
          warning: warnings.length > 0 ? warnings.join(" ") : null
        };
      }

      const mineKeys = new Set(rec.items.map((i) => keyOf(i.source, i.key)));
      const isMine = (i: { source: string; key: string }) => mineKeys.has(keyOf(i.source, i.key));
      const imported = readLiveImportRecord(options.registryPath, target);
      const items = imported && imported.gateway_id === rec.gateway_id ? imported.items.filter(isMine) : [];
      const others = otherAppsUsing(configPath, target, cwd, home);
      const file = readGatewayFile(configPath);
      const ours = (u: Upstream) => items.some((i) => i.added && i.upstream === u.name && i.digest !== undefined && i.digest === upstreamDigest(u));
      const removable = file.config.upstreams.filter(ours).map((u) => u.name);

      /* whether the toolbox this made can go: every reason it can't is said */
      const created = rec.created_toolbox;
      let keepBecause: string | null = null;
      if (created) {
        if (!rec.connected_here) keepBecause = `${app.name} was connected to it before this`;
        else if (others.length > 0) keepBecause = `${others.join(", ")} also run${others.length === 1 ? "s" : ""} it`;
        else if (!file.config.upstreams.every(ours)) keepBecause = "other servers were added to it since";
        else if (!unchangedSinceMade(created)) keepBecause = "its settings (gateway.yaml or policy.yaml) were changed since it was made";
        else if (!safeToDelete(created, row)) keepBecause = "the note of which files to remove doesn't match this toolbox's own files";
      }
      const deleting = created !== null && keepBecause === null;

      let restored: string[] = [];
      let removed: string[] = [];
      let keptInToolbox: string[] = [];
      let keysDeleted: string[] = [];
      if (deleting) {
        restored = (await revertApp(options, app, cwd, home)).restored;
        deleteImportRecord(options.registryPath, target);
      } else {
        if (items.length > 0) {
          if (others.length > 0) {
            keptInToolbox = removable;
            notes.push(`${others.join(", ")} also run${others.length === 1 ? "s" : ""} this toolbox, so the servers brought in stay in it too.`);
          } else if (removable.length > 0 && removable.length >= file.config.upstreams.length) {
            keptInToolbox = removable;
            notes.push("Taking the servers out would leave the toolbox with none, so they stay in it too.");
          } else {
            const undone = await undoImport(options, scope, cwd, ctx.actor, isMine);
            restored.push(...undone.restored);
            removed = undone.removed;
            keptInToolbox = undone.keptInToolbox;
            keysDeleted = undone.keysDeleted;
            if (undone.note) notes.push(undone.note);
            if (undone.warning) warnings.push(undone.warning);
          }
        }
        if (rec.connected_here) {
          restored.push(...(await revertApp(options, app, cwd, home)).restored);
          deleteImportRecord(options.registryPath, target);
        } else if (keptInToolbox.length > 0) {
          notes.push(`${app.name} was connected before this, so it stays connected; use ${OLDER_UNDO} to give it its servers back.`);
        }
        if (keepBecause) notes.push(`The toolbox made for ${app.name} is kept, because ${keepBecause}.`);
      }

      /* the guard, if this turned it on and it still checks this toolbox: before the toolbox goes, since its hook reads it */
      const guardRemoved = removeGuardIfOurs(guardHome(), rec.guard, notes, warnings);
      let toolboxDeleted = false;
      if (deleting && guardUses(configPath, guardHome(), cwd)) {
        notes.push("The toolbox is kept, because it still records Claude Code's own actions.");
      } else if (deleting) {
        try {
          removeNewToolbox({ ...created!, entry: row! }, options.registryPath);
          toolboxDeleted = true;
        } catch (err) {
          warnings.push(`The toolbox could not be removed (${(err as Error).message}); remove it from its page.`);
        }
        if (toolboxDeleted) {
          keysDeleted = deleteUnusedKeys(options, items.flatMap((i) => i.keys_created));
          removeProvisional(options.registryPath, rec.gateway_id);
        }
      }
      if (!toolboxDeleted && removed.length > 0) removeProvisional(options.registryPath, rec.gateway_id, removed);
      const w = record(log, {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.app.undo",
        reason:
          `connecting ${app.name} in one click undone via the console by ${ctx.actor}: ${restored.length} server(s) put back in ${target.path}` +
          (toolboxDeleted ? `; toolbox "${rec.gateway_id}" removed` : removed.length > 0 ? `; ${removed.length} removed from this gateway` : "") +
          (guardRemoved ? "; recording Claude Code's own actions turned off" : ""),
        outcome: "completed",
        args_redacted: {
          app: app.id,
          scope,
          client_config: target.path,
          registry_id: rec.gateway_id,
          restored,
          removed: toolboxDeleted ? file.config.upstreams.map((u) => u.name) : removed,
          kept_in_toolbox: keptInToolbox,
          toolbox_removed: toolboxDeleted,
          toolbox_kept_because: keepBecause,
          disconnected: rec.connected_here,
          secrets_deleted: keysDeleted,
          guard_removed: guardRemoved
        }
      });
      if (w) warnings.push(w);
      deleteNote(options.registryPath, app.id);
      return {
        app: app.id,
        restored,
        removed,
        keptInToolbox,
        keysDeleted,
        toolboxDeleted,
        disconnected: rec.connected_here,
        guardRemoved,
        restartHint: restartHintFor(target, process.platform),
        note: notes.length > 0 ? notes.join(" ") : null,
        warning: warnings.length > 0 ? warnings.join(" ") : null
      };
    })
  ];
}

/** The app's settings back as they were before the connection, and its undo record gone. */
async function revertApp(options: ApiOptions, app: AppChoice, cwd: string, home: string): Promise<{ restored: string[] }> {
  try {
    const result = await adoptRevert({ scope: app.scope, cwd, home, registry: options.registryPath });
    return { restored: [...result.restored] };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unprocessable(`${app.name}'s settings could not be put back: ${(err as Error).message}`);
  }
}

/** A connection made for a click that was then refused, taken away again. A failure is added to `problems`, for the refusal to carry. */
async function undoAttach(options: ApiOptions, app: AppChoice, cwd: string, home: string, problems: string[]): Promise<void> {
  try {
    await adoptRevert({ scope: app.scope, cwd, home, registry: options.registryPath });
  } catch (err) {
    problems.push(
      `${app.name} is still connected to the toolbox, because disconnecting it again failed (${(err as Error).message}); use ${OLDER_UNDO}`
    );
  }
}

/** Whether a Claude Code guard install checks calls against this toolbox. Can't tell: yes, so nothing it needs is deleted. */
function guardUses(configPath: string, home: string, cwd: string): boolean {
  const uses = (s: { installed: boolean; configPath: string | null }) => s.installed && s.configPath !== null && resolve(s.configPath) === configPath;
  try {
    if (uses(guardStatus({ scope: "user", home }))) return true;
  } catch {
    return true;
  }
  try {
    return uses(guardStatus({ scope: "project", home, projectDir: cwd }));
  } catch {
    return false;
  }
}

/**
 * Turns off the guard this connect turned on, only while it is still that
 * install: the same settings file, checking calls against the same toolbox.
 * One pointed at another toolbox since is someone's later choice, and stays.
 */
function removeGuardIfOurs(home: string, guard: AppNote["guard"], notes: string[], warnings: string[]): boolean {
  if (!guard) return false;
  let status;
  try {
    status = guardStatus({ scope: "user", home });
  } catch (err) {
    warnings.push(`Whether Claude Code's own actions are still recorded couldn't be read (${(err as Error).message}), so that was left as it is.`);
    return false;
  }
  if (!status.installed) return false;
  if (status.configPath === null || resolve(status.configPath) !== resolve(guard.config_path) || resolve(status.settingsPath) !== resolve(guard.settings_path)) {
    notes.push("Claude Code's own actions are now recorded by another toolbox, so that was left on.");
    return false;
  }
  try {
    return uninstallGuard({ scope: "user", home }).removed > 0;
  } catch (err) {
    warnings.push(`Recording Claude Code's own actions could not be turned off (${(err as Error).message}); turn it off on the Connections page.`);
    return false;
  }
}

/** Keys the connect made, once nothing uses them. */
function deleteUnusedKeys(options: ApiOptions, names: readonly string[]): string[] {
  const usage = secretUsage(options);
  const store = new SecretStore();
  const deleted: string[] = [];
  for (const name of names) {
    if ((usage.get(name) ?? []).length > 0) continue;
    try {
      if (store.delete(name)) deleted.push(name);
    } catch {
      /* kept; it is named by nothing and harmless */
    }
  }
  return deleted;
}
