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
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";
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
}

export interface ConnectClientResult {
  configPath: string;
  entryName: string;
  backupPath: string;
  /** True when the entry was already there and pointed at this gateway. */
  alreadyConnected: boolean;
  /** Plain words: "Restart Claude Desktop once so it picks this up." */
  restartHint: string;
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

  // Already pointing at this gateway, under whatever name: nothing to do.
  const existing = Object.entries(file.servers).find(([, entry]) => pointsAt(entry, gatewayConfig, target));
  if (existing) {
    return { configPath: target.path, entryName: existing[0], backupPath: backupPath(target), alreadyConnected: true, restartHint };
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
  const node = stableNodePath({ execPath: options.execPath ?? process.execPath, pathDirs: options.pathDirs ?? [], platform });
  const launch = launchCommand(platform, node);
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

  return { configPath: target.path, entryName, backupPath: backupPath(target), alreadyConnected: false, restartHint };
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
