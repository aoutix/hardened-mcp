/**
 * Put an existing gateway into an AI app's config -- for a gateway built in
 * the console rather than adopted from the app. CONTRACT (phase 0);
 * implemented by workstream F with client-config.ts's helpers.
 *
 * Unlike `adopt`, this replaces nothing: the app's own servers stay exactly
 * where they are and one entry is added beside them. The undo record says so
 * -- nothing replaced, nothing generated -- so Undo removes the entry and
 * never touches the gateway's files, which the console made and still owns.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdoptionPlan } from "./adopt-plan.js";
import { emitClientEntry } from "./adopt-emit.js";
import { clientCommand } from "./adopt-cli.js";
import {
  backupPath,
  clientEditProblem,
  ClientConfigError,
  codexHomeNote,
  readBackup,
  readClientConfig,
  scopeTargets,
  writeBackup,
  writeClientConfig,
  writeWholeFileBackup,
  type Scope as ClientScope,
  type ScopeTarget
} from "./client-config.js";
import { VERSION } from "./version.js";

export interface ConnectClientOptions {
  scope: ClientScope;
  cwd: string;
  home: string;
  gatewayConfigPath: string;
  /** Entry name in the app's config. Default "hmcp". */
  entryName?: string;
  /** Folders of node/uv/docker found by the machine check, for env.PATH. */
  pathDirs?: string[];
  /** Registry id the backup records, so Undo can find it. */
  registryId?: string;
  /** Overridable so per-platform paths and PATH defaults can be tested on one machine. */
  platform?: string;
  /** The node to find a stable path for. Default `process.execPath`; overridable for tests. */
  execPath?: string;
  /**
   * What the app is told to run before `serve -c <config>`. Default: this
   * build's own (`launchCommand`); overridable so tests don't depend on where
   * they run from.
   */
  launch?: Launch;
  /**
   * When the app already runs this toolbox, through an entry of ours that
   * starts another copy of it (an older pinned version, or a project
   * folder), point that entry at this copy. Default false: only a caller
   * that means to update an existing connection asks for it.
   */
  refresh?: boolean;
}

/** A command and the arguments before `serve`. */
export interface Launch {
  command: string;
  args: string[];
}

export interface ConnectClientResult {
  configPath: string;
  entryName: string;
  backupPath: string;
  /** True when the entry was already there and pointed at this gateway. */
  alreadyConnected: boolean;
  /** Plain words: "Restart Claude Desktop once so it picks this up." */
  restartHint: string;
  /**
   * Already connected, and its entry now starts this copy of the toolbox
   * instead of the one it started before: short descriptions of each
   * ("toolbox 0.2.3", "toolbox 0.2.4"). Null when nothing was changed.
   */
  refreshed: { from: string; to: string } | null;
  /** Already connected through an entry that runs something else, so it was left as it is: plain words saying so. */
  leftAsIs: string | null;
}

/** A refusal with nothing written, in words a person can act on. */
export class ConnectClientError extends ClientConfigError {}

const DEFAULT_ENTRY = "hmcp";
/** How many numbered names to try before saying so. */
const MAX_SUFFIX = 9;

export async function connectClient(options: ConnectClientOptions): Promise<ConnectClientResult> {
  const platform = options.platform ?? process.platform;
  const scopeOptions = { cwd: options.cwd, home: options.home, platform };
  const target = scopeTargets(scopeOptions).find((t) => t.scope === options.scope);
  if (!target) throw new ConnectClientError(`"${options.scope}" is not an app this version knows how to connect`);
  const gatewayConfig = resolve(options.gatewayConfigPath);
  if (!existsSync(gatewayConfig)) {
    throw new ConnectClientError(`the toolbox's settings file ${gatewayConfig} is not there, so there is nothing to connect`);
  }

  const file = readClientConfig(target.scope, scopeOptions);
  const codexNote = codexHomeNote(target, options.home);
  const restartHint = [
    restartHintFor(target, platform),
    sharedWithVsCode(target, scopeOptions, gatewayConfig),
    codexNote ? `Codex is ${codexNote}.` : ""
  ]
    .filter(Boolean)
    .join(" ");

  const node = stableNodePath({ execPath: options.execPath ?? process.execPath, pathDirs: options.pathDirs ?? [], platform });
  const launch = options.launch ?? launchCommand(platform, node);

  // Already pointing at this gateway, under whatever name: nothing to add.
  const recorded = recordedEntry(target, file.servers, gatewayConfig);
  const existing: [string, unknown] | undefined = recorded
    ? [recorded, file.servers[recorded]]
    : Object.entries(file.servers).find(([, entry]) => pointsAt(entry, gatewayConfig, target));
  if (existing) {
    const [name, entry] = existing;
    const same = { configPath: target.path, entryName: name, backupPath: backupPath(target), alreadyConnected: true, restartHint, refreshed: null };
    if (options.refresh !== true) return { ...same, leftAsIs: null };
    const running = launchOf(entry);
    if (!running) return { ...same, leftAsIs: `"${name}" in ${target.client}'s settings starts your toolbox in its own way, so it was left as it is.` };
    if (!isOlder(running, launch)) return { ...same, leftAsIs: null };
    /*
     * Only a connection this console made is changed: the undo record names
     * this very entry and generated nothing. Anything else (an adoption, an
     * entry added by hand, a second entry beside ours) is someone else's.
     */
    if (recorded !== name || (options.entryName !== undefined && options.entryName !== name)) {
      return { ...same, leftAsIs: `"${name}" in ${target.client}'s settings wasn't added by this console, so it was left as it is.` };
    }
    const from = describeLaunch(running);
    const to = describeLaunch(launch);
    const editProblem = clientEditProblem(file);
    if (editProblem) return { ...same, leftAsIs: `${target.client} still starts ${from}, not ${to}: ${editProblem}` };
    /*
     * An upgrade, or a move from a project folder to the published package:
     * the entry still starts the old copy. Only its command and the arguments
     * before `serve` are changed, and the folders connect would put on PATH
     * are put first; every other setting of the entry, and every other entry,
     * stays. The undo record is not touched, so Undo still takes the entry
     * away by name and puts the file back as it was before the first connection.
     */
    const old = entry as Record<string, unknown>;
    const env: Record<string, unknown> = { ...(isRecord(old["env"]) ? old["env"] : {}) };
    env["PATH"] = mergedPath(pathWith(options.pathDirs ?? [], node, platform), env["PATH"], platform);
    const updated = { ...old, command: launch.command, args: [...launch.args, ...running.tail], env };
    writeClientConfig(file, { ...file.servers, [name]: updated });
    return { ...same, refreshed: { from, to }, leftAsIs: null };
  }

  /*
   * One undo record per folder, and it may belong to an earlier connection
   * or an adoption (Claude Code's `user` and `local` share one file). Writing
   * over it would lose what that Undo needs -- for an adoption, the servers
   * it replaced -- so this stops and says which Undo to use first.
   */
  const earlier = readBackup(target);
  if (earlier) {
    throw new ConnectClientError(
      `${target.client} already has a connection made by hardened-mcp ("${earlier.gateway_entry_name}"), ` +
        `and its undo record is in ${backupPath(target)}. Undo that connection first, then connect this toolbox.`
    );
  }

  // Codex's TOML in a form that cannot be changed safely: refused before anything, the backup included, is written.
  const editProblem = clientEditProblem(file);
  if (editProblem) throw new ConnectClientError(editProblem);

  const entryName = freeName(options.entryName ?? DEFAULT_ENTRY, file.servers, target);
  const empty: AdoptionPlan = {
    upstreams: [],
    skipped: [],
    gatewayEnv: {},
    egressAllow: [],
    egressNeedsLocalHttp: false,
    secretsOnDisk: false,
    nameMap: new Map(),
    malformed: []
  };
  const entry = {
    // VS Code and Copilot CLI name the transport; the others infer it from `command`.
    ...target.stdioFields,
    ...emitClientEntry(empty, { configPath: gatewayConfig, command: launch.command, args: launch.args }),
    /*
     * An app started from the Dock or Start menu gets a minimal PATH, so a
     * server launched with `npx` or `uvx` that passed "Test it" would fail
     * with "not found" the moment the app started it. The folders the machine
     * check found go first, then the folder of the node running this, then
     * the system's own.
     */
    env: {
      PATH: pathWith(options.pathDirs ?? [], node, platform),
      /*
       * The console may be using a keys file or registry somewhere other than
       * the default; the gateway the app starts must read the same ones, or a
       * key saved in the console is never seen. Defaults stay out of the entry.
       */
      ...carriedEnv()
    }
  };

  writeWholeFileBackup(file);
  writeClientConfig(file, { ...file.servers, [entryName]: entry });
  writeBackup(target, {
    version: 1,
    created_at: new Date().toISOString(),
    scope: target.scope,
    config_path: target.path,
    gateway_entry_name: entryName,
    replaced: {},
    generated: [],
    ...(options.registryId ? { registry_id: options.registryId } : {})
  });

  return { configPath: target.path, entryName, backupPath: backupPath(target), alreadyConnected: false, restartHint, refreshed: null, leftAsIs: null };
}

/**
 * Whether an app's entry for this toolbox starts an older copy of it, said
 * as short descriptions ("toolbox 0.2.3", "toolbox 0.2.4"), or null when it
 * starts this one, isn't ours, or can't be read. Reads only; for the page to
 * say so before the click.
 */
export function outdatedLaunch(options: {
  scope: ClientScope;
  cwd: string;
  home: string;
  gatewayConfigPath: string;
  /** The entry to look at; default the first that points at this toolbox. */
  entryName?: string;
  pathDirs?: string[];
  platform?: string;
  execPath?: string;
  launch?: Launch;
}): { runs: string; current: string } | null {
  try {
    const platform = options.platform ?? process.platform;
    const scopeOptions = { cwd: options.cwd, home: options.home, platform };
    const target = scopeTargets(scopeOptions).find((t) => t.scope === options.scope);
    if (!target) return null;
    const gatewayConfig = resolve(options.gatewayConfigPath);
    const servers = readClientConfig(target.scope, scopeOptions).servers;
    const entry =
      options.entryName !== undefined
        ? Object.hasOwn(servers, options.entryName)
          ? servers[options.entryName]
          : undefined
        : Object.values(servers).find((e) => pointsAt(e, gatewayConfig, target));
    if (entry === undefined || !pointsAt(entry, gatewayConfig, target)) return null;
    // Only what a refresh would change: a connection this console made, under the name its undo record gives.
    const name = Object.keys(servers).find((k) => servers[k] === entry);
    if (name === undefined || recordedEntry(target, servers, gatewayConfig) !== name) return null;
    const running = launchOf(entry);
    if (!running) return null;
    const node = stableNodePath({ execPath: options.execPath ?? process.execPath, pathDirs: options.pathDirs ?? [], platform });
    const launch = options.launch ?? launchCommand(platform, node);
    return isOlder(running, launch) ? { runs: describeLaunch(running), current: describeLaunch(launch) } : null;
  } catch {
    return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `.../gateway/dist/cli.js` or `.../hmcp-gateway/dist/cli.js`, as a checkout or an installed package has it. */
const OWN_CLI = /(?:^|[\\/])(?:hmcp-)?gateway[\\/]dist[\\/]cli\.js$/;
/** A pinned version, and only a version: `file:`, `git:` and address specs are not ours. */
const PINNED = /^hmcp-gateway@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/**
 * What an entry of ours starts, split at `serve` (or at `-c`, for an entry
 * written without it): the command, the arguments before, and the rest,
 * which is kept as it is. Null when the entry is not one of the two forms
 * the console and `adopt` write -- `<node> <...>/gateway/dist/cli.js` or
 * `npx -y hmcp-gateway@<version>` -- which means a person changed it.
 */
function launchOf(entry: unknown): (Launch & { tail: string[] }) | null {
  if (!isRecord(entry) || entry["url"] !== undefined) return null;
  const { command, args } = entry;
  if (typeof command !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string")) return null;
  const words = args as string[];
  const serveAt = words.indexOf("serve");
  const split = serveAt >= 0 ? serveAt : words.indexOf("-c");
  if (split < 0) return null;
  const before = words.slice(0, split);
  const tail = words.slice(split);
  const name = basename(command.replace(/\\/g, "/"));
  const node = /^node(\.exe)?$/i.test(name) && before.length === 1 && OWN_CLI.test(before[0]!);
  const npx = /^npx(\.cmd)?$/i.test(name) && before.length === 2 && before[0] === "-y" && PINNED.test(before[1]!);
  return node || npx ? { command, args: before, tail } : null;
}

/**
 * The entry this console's own connection made: the one its undo record
 * names, when that record is for this app, generated nothing (an adoption
 * did), and the entry still points at this toolbox.
 */
function recordedEntry(target: ScopeTarget, servers: Record<string, unknown>, gatewayConfig: string): string | undefined {
  let record;
  try {
    record = readBackup(target);
  } catch {
    return undefined;
  }
  if (!record || record.scope !== target.scope || record.generated.length > 0) return undefined;
  const name = record.gateway_entry_name;
  return Object.hasOwn(servers, name) && pointsAt(servers[name], gatewayConfig, target) ? name : undefined;
}

const pathParts = (p: string) => p.split(/[\\/]/);

/** Whether a file sits inside a git checkout or worktree (a `.git` folder or file in a folder above it). */
function inGitCheckout(path: string): boolean {
  // Only the folder that holds the outermost node_modules -- the project an
  // install belongs to -- is asked. A global install's own folder is never a
  // checkout, even where a folder above it is (Homebrew's prefix, ~/.nvm, a
  // home folder kept in git), and those installs stay published copies.
  const parts = resolve(path).split(/[\\/]/);
  const at = parts.indexOf("node_modules");
  if (at <= 0) return false;
  return existsSync(join(parts.slice(0, at).join("/") || "/", ".git"));
}

/** The version of a published copy -- a pinned npx version, or an installed package outside any checkout -- else null. */
function publishedVersion(launch: Launch): string | null {
  const name = basename(launch.command.replace(/\\/g, "/"));
  if (/^npx(\.cmd)?$/i.test(name)) {
    return launch.args.length === 2 && launch.args[0] === "-y" ? (PINNED.exec(launch.args[1]!)?.[1] ?? null) : null;
  }
  const cli = launch.args.length === 1 ? launch.args[0]! : "";
  if (!/^node(\.exe)?$/i.test(name) || !OWN_CLI.test(cli) || !pathParts(cli).includes("node_modules") || inGitCheckout(cli)) return null;
  return installedVersion(cli);
}

/**
 * Whether an entry starts an older copy than `now`, and so may be moved to
 * it: only ever to a published copy, from a copy in a project folder or a
 * lower version. Never to a checkout, never down, and never between two
 * spellings of the same version.
 */
function isOlder(running: Launch, now: Launch): boolean {
  const current = publishedVersion(now);
  if (current === null) return false;
  const pinned = running.args.length === 2 ? PINNED.exec(running.args[1]!)?.[1] : undefined;
  if (pinned !== undefined) return compareVersions(pinned, current) < 0;
  const cli = running.args[0]!;
  if (!pathParts(cli).includes("node_modules")) return true;
  const installed = installedVersion(cli);
  return installed !== null && compareVersions(installed, current) < 0;
}

/** Semver order: numbers first, then a pre-release before its release. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = [v.split("-")[0]!, v.includes("-") ? v.slice(v.indexOf("-") + 1) : null];
    return { nums: core.split(".").map(Number), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  const xs = x.pre.split(".");
  const ys = y.pre.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i];
    const q = ys[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** PATH for a refreshed entry: the folders connect puts there first, then the ones it had, each once. */
function mergedPath(wanted: string, had: unknown, platform: string): string {
  const separator = platform === "win32" ? ";" : ":";
  const dirs = [...wanted.split(separator), ...(typeof had === "string" ? had.split(separator) : [])].filter((d) => d.length > 0);
  return [...new Set(dirs)].join(separator);
}

/**
 * A launch in a few words a person can read: "toolbox 0.2.4" for a version,
 * "a copy in the project folder "x"" for a checkout. Never a path: a folder's
 * name at most.
 */
export function describeLaunch(launch: Launch): string {
  for (const word of launch.args) {
    const pinned = PINNED.exec(word);
    if (pinned) return `toolbox ${pinned[1]}`;
  }
  const cli = launch.args.find((w) => OWN_CLI.test(w));
  if (cli === undefined) return "another copy of the toolbox";
  const parts = pathParts(cli);
  if (parts.includes("node_modules")) {
    const version = installedVersion(cli);
    return version ? `toolbox ${version}` : "an installed copy of the toolbox";
  }
  // `<folder>/packages/gateway/dist/cli.js`: the checkout's own folder, by name.
  const folder = parts.length >= 5 && parts[parts.length - 4] === "packages" ? parts[parts.length - 5] : "";
  return folder ? `a copy in the project folder "${folder}"` : "a copy in a project folder";
}

/** The version in the package.json beside an installed `dist/cli.js`, when it is the gateway's own and a plain version. */
function installedVersion(cli: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(dirname(cli)), "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return pkg.name === "hmcp-gateway" && typeof pkg.version === "string" && PINNED.test(`hmcp-gateway@${pkg.version}`) ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * Copilot in VS Code may read Copilot CLI's file as well as its own
 * (unverified against a real install), so with both connected the toolbox
 * can show up twice there. Said when the other one is already connected by
 * hardened-mcp: it has an undo record, or an entry pointing at this toolbox.
 */
function sharedWithVsCode(target: ScopeTarget, scopeOptions: { cwd: string; home: string; platform: string }, gatewayConfig: string): string {
  const other = target.scope === "copilot-cli" ? "vscode-user" : target.scope === "vscode-user" ? "copilot-cli" : undefined;
  if (!other) return "";
  try {
    const otherTarget = scopeTargets(scopeOptions).find((t) => t.scope === other)!;
    const connected =
      readBackup(otherTarget) !== undefined ||
      Object.values(readClientConfig(other, scopeOptions).servers).some((entry) => pointsAt(entry, gatewayConfig, otherTarget));
    if (!connected) return "";
  } catch {
    return "";
  }
  return "GitHub Copilot CLI and VS Code are both connected, so the two entries may both appear in VS Code; that is harmless, and you can switch one off there.";
}

/** Whether an app entry runs `serve -c <this gateway's config>`. */
function pointsAt(entry: unknown, gatewayConfig: string, target: ScopeTarget): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const args = (entry as { args?: unknown }).args;
  if (!Array.isArray(args)) return false;
  const at = args.indexOf("-c");
  const value = at >= 0 ? args[at + 1] : undefined;
  return typeof value === "string" && resolve(dirname(target.path), value) === gatewayConfig;
}

/**
 * The entry name, or the first free numbered one. A name already taken by
 * something else is that person's server and is never overwritten.
 */
function freeName(base: string, servers: Record<string, unknown>, target: ScopeTarget): string {
  if (servers[base] === undefined) return base;
  for (let n = 2; n <= MAX_SUFFIX; n++) {
    const candidate = `${base}-${n}`;
    if (servers[candidate] === undefined) return candidate;
  }
  throw new ConnectClientError(
    `${target.client} already has servers called "${base}" through "${base}-${MAX_SUFFIX}". ` +
      `Rename or remove one of them in ${target.path}, then connect again.`
  );
}

/** This build's own `cli.js`, which sits beside this file in `dist`. */
function cliPath(): string {
  return stableBrewPath(fileURLToPath(new URL("./cli.js", import.meta.url)));
}

/**
 * What the app runs, with absolute paths.
 *
 * A copy on disk that will stay put -- a checkout, or a normal install --
 * is run directly by this node: no PATH lookup at all, which is what makes
 * it work from an app with a minimal PATH. A copy npx unpacked into its
 * cache can be cleaned away at any time, so that case runs the published
 * package through the npx beside this node instead.
 */
function launchCommand(platform: string, node: string): { command: string; args: string[] } {
  const cli = cliPath();
  if (existsSync(cli) && !cli.includes(`${sep}_npx${sep}`)) return { command: node, args: [cli] };
  const { command, args } = clientCommand({ local: false, pinVersion: VERSION });
  const npx = join(dirname(node), platform === "win32" ? "npx.cmd" : "npx");
  return { command: existsSync(npx) ? npx : command, args };
}

const ENV_CARRIED = ["HMCP_SECRETS_FILE", "HMCP_REGISTRY"] as const;

/** The console's own non-default file locations, made absolute. */
function carriedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ENV_CARRIED) {
    const value = process.env[name];
    if (value) out[name] = resolve(value);
  }
  return out;
}

const realpath = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

/** `<prefix>/Cellar/<formula>/<version>/<rest>`: a Homebrew folder that `brew upgrade` deletes. */
const CELLAR = /^(.*)[\\/]Cellar[\\/]([^\\/]+)[\\/][^\\/]+[\\/](.*)$/;

/**
 * Homebrew's version-free link for a file under a versioned Cellar folder
 * (`<prefix>/opt/<formula>/<rest>`), when it exists and is the same file.
 * Anything else comes back unchanged.
 */
function stableBrewPath(path: string): string {
  const m = CELLAR.exec(path);
  if (!m) return path;
  const opt = join(m[1]!, "opt", m[2]!, m[3]!);
  const real = realpath(path);
  return real !== undefined && realpath(opt) === real ? opt : path;
}

/**
 * A path to the running node that survives an upgrade.
 *
 * `process.execPath` is the resolved file, which for Homebrew is
 * `/opt/homebrew/Cellar/node/26.4.0/bin/node`. That folder is deleted by
 * `brew upgrade` and cleanup, and an app entry naming it can no longer start
 * the gateway at all. So look for a `node` on the found folders, then on
 * PATH, that is the same file (by realpath) through a path that is not
 * itself versioned -- `/opt/homebrew/bin/node`, an nvm or volta shim -- then
 * Homebrew's `opt` link, and only then the running path.
 */
export function stableNodePath(options: {
  execPath?: string;
  pathDirs?: readonly string[];
  envPath?: string;
  platform?: string;
} = {}): string {
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const real = realpath(execPath);
  if (real === undefined) return execPath;
  const separator = platform === "win32" ? ";" : platform === process.platform ? delimiter : ":";
  const envDirs = (options.envPath ?? process.env["PATH"] ?? "").split(separator);
  const exe = platform === "win32" ? "node.exe" : "node";
  for (const dir of [...(options.pathDirs ?? []), ...envDirs]) {
    if (!dir) continue;
    const candidate = join(dir, exe);
    if (CELLAR.test(candidate)) continue;
    if (realpath(candidate) === real) return candidate;
  }
  return stableBrewPath(execPath);
}

const SYSTEM_PATH: Record<string, string[]> = {
  darwin: ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
  linux: ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
  win32: ["C:\\Windows\\system32", "C:\\Windows", "C:\\Windows\\System32\\Wbem"]
};

/** The PATH the app gives the gateway: found folders, node's folder, then the system's. */
export function pathFor(pathDirs: readonly string[], platform: string = process.platform): string {
  return pathWith(pathDirs, stableNodePath({ pathDirs, platform }), platform);
}

function pathWith(pathDirs: readonly string[], node: string, platform: string): string {
  const system = SYSTEM_PATH[platform] ?? SYSTEM_PATH["linux"]!;
  const dirs = [...pathDirs, dirname(node), ...system].filter((d) => d.length > 0);
  return [...new Set(dirs)].join(platform === "win32" ? ";" : ":");
}

/** What a person does next in each app, in plain words. */
export function restartHintFor(target: ScopeTarget, platform: string): string {
  switch (target.scope) {
    case "claude-desktop":
      return platform === "darwin"
        ? "Quit Claude Desktop completely (Claude menu, then Quit) and open it again. You only need to do this once."
        : "Close Claude Desktop completely (including from the system tray) and open it again. You only need to do this once.";
    case "user":
    case "local":
      return "Start a new Claude Code session so it picks this up. Sessions already open will not see it.";
    case "project":
      return "Start a new Claude Code session in this project. The first time, Claude Code asks whether to use the servers in this project's .mcp.json: say yes.";
    case "cursor-project":
    case "cursor-user":
      return "In Cursor, open Settings, then MCP, and make sure the new entry is switched on. If it does not appear, restart Cursor once.";
    case "vscode-project":
    case "vscode-user":
      return "In VS Code, open the Command Palette, run \"MCP: List Servers\" and start the new entry. Reloading the window works too.";
    case "windsurf":
      return "In Windsurf, open the MCP servers list in the Cascade panel and press refresh, or restart Windsurf once.";
    case "copilot-cli":
      return "Restart GitHub Copilot CLI (or start a new session) so it picks up the change.";
    case "antigravity":
    case "antigravity-project":
      return "Restart Antigravity CLI (or start a new session) so it picks up the change.";
    case "devin":
    case "devin-project":
      return "Restart Devin Desktop (or start a new session) so it picks up the change.";
    case "junie":
    case "junie-project":
      return "Restart Junie or your JetBrains IDE (or start a new session) so it picks up the change.";
    case "codex":
      return "Restart Codex or the ChatGPT desktop app so it picks up the change.";
    case "codex-project":
      return "Restart Codex so it picks up the change. Codex reads a project's own settings only when you have marked the project as trusted.";
    case "roo-project":
      return "Restart Roo Code by reloading the VS Code window (or start a new session) so it picks up the change.";
    default:
      return `Restart ${target.client} once so it picks this up.`;
  }
}
