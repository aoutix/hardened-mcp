import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { scopeTargets, type ClaudeStdioServer } from "./client-config.js";

/**
 * Claude Desktop's extensions: the servers a person installed with one click
 * from Claude's own Extensions page, rather than by editing its settings file.
 *
 * Read only, and never written. An extension's files are Claude's: it
 * installed them, it updates them, and it decides whether each one runs. So
 * bringing one into the toolbox never touches them; the person switches the
 * extension off in Claude themselves, and this reader is how the console sees
 * whether they have.
 *
 * Everything lives in the same folder as `claude_desktop_config.json`, which
 * is why the folder is taken from `scopeTargets` rather than worked out again
 * here: one rule for where Claude Desktop keeps its files, on every platform.
 *
 * - `extensions-installations.json` lists what is installed, by id;
 * - `Claude Extensions/<id>/manifest.json` says how to start each one;
 * - `Claude Extensions Settings/<id>.json` says whether it is switched on.
 *
 * The id comes from a file another program wrote and becomes part of a path,
 * so it is held to plain characters and the folder it names must stay inside
 * the extensions folder. An id that fails either is skipped, never followed.
 */

export interface DesktopExtension {
  /** Claude's own id for it, e.g. `ant.dir.ant.anthropic.filesystem`. */
  readonly id: string;
  /** What Claude shows it as. */
  readonly displayName: string;
  /** The manifest's short name, used to name the server in the toolbox. */
  readonly name: string;
  /** Switched on in Claude → Settings → Extensions. */
  readonly enabled: boolean;
  /** The extension's own folder: where `${__dirname}` points and where it starts. */
  readonly dir: string;
  /** How Claude starts it, with Claude's placeholders filled in. Null when it can't be brought in. */
  readonly server: ClaudeStdioServer | null;
  readonly importable: boolean;
  /** Why it can't be brought in, in words a person can act on. */
  readonly reason?: string;
}

export interface ExtensionOptions {
  readonly home?: string;
  /** Overridable so the per-platform folders can be tested on one machine. */
  readonly platform?: string;
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const PLACEHOLDER = /\$\{([^}]*)\}/g;

const USER_CONFIG_REASON =
  "Claude keeps this extension's own settings itself (the sensitive ones in the system keychain), and they can't be " +
  "read here. Add it from the console instead, with its settings typed in.";

/** The folder Claude Desktop keeps its settings and extensions in. */
export function desktopFolder(options: ExtensionOptions = {}): string {
  const home = options.home ?? homedir();
  const target = scopeTargets({ home, ...(options.platform !== undefined ? { platform: options.platform } : {}) }).find(
    (t) => t.scope === "claude-desktop"
  )!;
  return dirname(target.path);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const MB = 1024 * 1024;
/* The most each file may be before it is treated as unreadable. Real ones are a few kilobytes. */
const MAX_INSTALLATIONS_BYTES = 16 * MB;
const MAX_SETTINGS_BYTES = 1 * MB;
/**
 * The largest `manifest.json` read, shared with the console's own reader so
 * the two agree on which manifests exist. Real ones are about 8 KB; one
 * listing many tools can pass 64 KB.
 */
export const MAX_EXTENSION_MANIFEST_BYTES = 1 * MB;

/**
 * A JSON file, or undefined when it is missing, not JSON, not a plain file,
 * or larger than `maxBytes`. Never throws: one bad file costs only itself.
 *
 * These files are another program's, so they are checked before they are
 * read. `statSync` follows a symlink and looks at what it points to: a FIFO
 * would hang the console waiting for a writer, and a link to `/dev/zero`
 * would read until memory runs out.
 */
function readJson(path: string, maxBytes: number): unknown {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The ids Claude lists as installed, in a stable order. */
function installedIds(folder: string): string[] {
  const raw = asRecord(readJson(join(folder, "extensions-installations.json"), MAX_INSTALLATIONS_BYTES));
  const list = raw?.["extensions"];
  const ids = Array.isArray(list)
    ? list.map((e) => asRecord(e)?.["id"]).filter((id): id is string => typeof id === "string")
    : Object.keys(asRecord(list) ?? {});
  return [...new Set(ids)].sort();
}

/** Whether `child` is inside `parent` (and not `parent` itself). */
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Every extension Claude Desktop lists as installed, with whether it can be
 * brought into the toolbox and why not. An empty list when Claude Desktop
 * has none, or is not installed.
 */
export function readDesktopExtensions(options: ExtensionOptions = {}): DesktopExtension[] {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const folder = desktopFolder({ home, platform });
  const extensionsDir = join(folder, "Claude Extensions");
  const settingsDir = join(folder, "Claude Extensions Settings");
  const out: DesktopExtension[] = [];

  for (const id of installedIds(folder)) {
    if (!SAFE_ID.test(id)) continue;
    const dir = resolve(extensionsDir, id);
    if (!inside(extensionsDir, dir) || dirname(dir) !== extensionsDir) continue;

    // Missing settings means Claude never switched it off: it is treated as on, so the person is told to check.
    const settings = asRecord(readJson(join(settingsDir, `${id}.json`), MAX_SETTINGS_BYTES));
    const enabled = settings?.["isEnabled"] !== false;
    const manifest = asRecord(readJson(join(dir, "manifest.json"), MAX_EXTENSION_MANIFEST_BYTES));
    const name = typeof manifest?.["name"] === "string" && manifest["name"] ? (manifest["name"] as string) : id;
    const displayName =
      typeof manifest?.["display_name"] === "string" && manifest["display_name"] ? (manifest["display_name"] as string) : name;
    const base = { id, displayName, name, enabled, dir };

    if (!manifest || !existsSync(dir)) {
      out.push({ ...base, server: null, importable: false, reason: "Its files couldn't be read, so how it starts isn't known here." });
      continue;
    }
    out.push({ ...base, ...startCommand(manifest, { dir, home, platform }) });
  }
  return out;
}

/**
 * How Claude starts one extension, from its manifest: `server.mcp_config`,
 * with this platform's override laid over it and Claude's placeholders
 * filled in. A placeholder this can't fill means the server can't be started
 * the way Claude starts it, so it is reported, not guessed at.
 */
function startCommand(
  manifest: Record<string, unknown>,
  ctx: { dir: string; home: string; platform: string }
): { server: ClaudeStdioServer | null; importable: boolean; reason?: string } {
  const server = asRecord(manifest["server"]);
  const mcp = asRecord(server?.["mcp_config"]);
  if (!mcp || typeof mcp["command"] !== "string" || mcp["command"] === "") {
    return { server: null, importable: false, reason: "Its manifest doesn't say how to start it." };
  }
  const override = asRecord(asRecord(mcp["platform_overrides"])?.[ctx.platform]) ?? {};
  const command = typeof override["command"] === "string" && override["command"] ? (override["command"] as string) : (mcp["command"] as string);
  const args = (Array.isArray(override["args"]) ? override["args"] : Array.isArray(mcp["args"]) ? mcp["args"] : []) as unknown[];
  const env = { ...(asRecord(mcp["env"]) ?? {}), ...(asRecord(override["env"]) ?? {}) };
  if (!args.every((a) => typeof a === "string") || !Object.values(env).every((v) => typeof v === "string")) {
    return { server: null, importable: false, reason: "Part of its manifest isn't in the shape Claude uses, so how it starts isn't known here." };
  }

  /*
   * Settings the person filled in when installing it. Claude keeps them in
   * its own files and, for the sensitive ones, in the system keychain; a
   * copy of the start command without them would start a server missing its
   * key, which looks exactly like it working until the first call.
   */
  const words = [command, ...(args as string[]), ...(Object.values(env) as string[])];
  const declared = Object.keys(asRecord(manifest["user_config"]) ?? {}).length > 0;
  if (declared || words.some((w) => /\$\{user_config\./.test(w))) {
    return { server: null, importable: false, reason: USER_CONFIG_REASON };
  }

  const sep = ctx.platform === "win32" ? "\\" : "/";
  const known: Record<string, string> = { __dirname: ctx.dir, HOME: ctx.home, "/": sep, pathSeparator: sep };
  const unknown = new Set<string>();
  const fill = (text: string) =>
    text.replace(PLACEHOLDER, (match, key: string) => {
      const value = known[key];
      if (value === undefined) unknown.add(match);
      return value ?? match;
    });
  const filled: ClaudeStdioServer = {
    command: fill(command),
    args: (args as string[]).map(fill),
    env: Object.fromEntries(Object.entries(env as Record<string, string>).map(([k, v]) => [k, fill(v)]))
  };
  if (unknown.size > 0) {
    return {
      server: null,
      importable: false,
      reason: `It uses ${[...unknown].join(", ")}, which Claude fills in itself and the toolbox can't. Leave it in Claude, or add it from the console instead.`
    };
  }
  return { server: filled, importable: true };
}
