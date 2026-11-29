import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { realPathDeepest } from "hmcp-core";
import {
  ClientConfigError,
  detectIndent,
  isRemote,
  parseServers,
  readClientConfig,
  scopeTargets,
  writePrivateText,
  writeTextPreservingMode,
  type ClaudeServer
} from "./client-config.js";
import type { Upstream } from "./config.js";
import { loadPacks } from "./packs.js";

/**
 * The other ways an AI app on this computer can change GitHub without going
 * through hmcp -- the "doors" around the toolbox.
 *
 * hmcp can hold a GitHub change for a person only if the change goes through
 * it. Claude Code also has a terminal, and in that terminal `gh` and
 * `git push` reach GitHub with whatever sign-in this computer already has.
 * So a toolbox that asks before every change is only a safety layer if those
 * other ways are shut, and this module is how the console finds out which
 * ones are open.
 *
 * Two rules run through all of it. Detection only ever reads, and reports
 * names and yes/no answers: never a token, a password line, a URL or a
 * command line, because the answer travels to a browser. And a door that
 * cannot be checked from here says so ("unknown") rather than being reported
 * shut: Claude's own GitHub connection lives on Anthropic's servers, and a
 * password kept in the system keychain can only be read by asking the person.
 *
 * The one door this can close is Claude Code's, because Claude Code enforces
 * its own `permissions.deny` rules. Closing it adds exactly three rules, keeps
 * a record of which of them it added, and undo removes only those.
 */

export type GithubDoorId =
  | "claude-code-terminal"
  | "gh-login"
  | "git-credentials"
  | "env-token"
  | "other-servers"
  | "github-app-access"
  | "claude-connector";

/** The doors only a person, signed in, can close: hmcp can only open the page and remember their answer. */
export const MANUAL_GITHUB_DOORS = ["github-app-access", "claude-connector"] as const;
export type ManualGithubDoorId = (typeof MANUAL_GITHUB_DOORS)[number];

/** Why those two can't be closed from here, in one line. */
export const MANUAL_DOOR_WHY =
  "GitHub and Anthropic only let you, signed in, remove an app's access — no program can do it for you, which is what keeps malware from doing it.";

/** A page to open, and the button to press once it is open. */
export interface GithubDoorLink {
  readonly label: string;
  readonly url: string;
  readonly press: string;
}

export interface GithubDoor {
  readonly id: GithubDoorId;
  readonly label: string;
  /**
   * "unknown": it can't be checked from this computer, which is not the same
   * as shut. "harder": Claude Code's block is in place, which makes a way
   * around hmcp much harder but is never a guarantee, so never "closed".
   */
  readonly state: "open" | "closed" | "harder" | "unknown";
  /** What was found, in plain words. Names and places only, never a value. */
  readonly detail: string;
  /** What to do about it, as steps. Empty when there is nothing to do. */
  readonly fix: readonly string[];
  /** Claude Code's door only: which settings hold rules hmcp added, so can be undone. */
  readonly undoable?: readonly ClaudeCodeScope[];
  /** A door only a person can close: the pages to open, and why it can't be done for them. */
  readonly links?: readonly GithubDoorLink[];
  readonly why?: string;
  /**
   * The person said they closed it. "closed" then means "you confirmed", not
   * "checked": nothing on this computer can see the other side.
   */
  readonly confirmed?: boolean;
}

/** Where the block goes: every project, or only the one the console is looking at. */
export type ClaudeCodeScope = "user" | "project";

/**
 * The rules. `gh` and `git push` are the two commands that change GitHub with
 * this computer's own sign-in; the WebFetch rule stops Claude Code's own web
 * tool calling GitHub's API. Claude Code checks deny rules before it runs
 * anything, and a deny wins over an allow in any settings file.
 */
export const CLAUDE_CODE_GITHUB_RULES = ["Bash(gh:*)", "Bash(git push:*)", "WebFetch(domain:api.github.com)"] as const;

/** The variables `gh`, git helpers and GitHub's own server read a key from. */
const TOKEN_VARIABLES = ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN"] as const;

/** A variable name that looks like it holds a GitHub key: GH_TOKEN, GITHUB_PAT, GH_ENTERPRISE_TOKEN... */
function looksLikeGithubKeyName(name: string): boolean {
  // Whole words only: GITHUB_PATH and GITHUB_EVENT_PATH, which every GitHub
  // Actions runner sets, hold file paths, not keys.
  return (
    (TOKEN_VARIABLES as readonly string[]).includes(name) ||
    /^(GITHUB|GH)(_[A-Z0-9]+)*_(TOKEN|PAT|KEY|SECRET)(_[A-Z0-9]+)*$/i.test(name)
  );
}

/**
 * git's settings outside the home folder. Apple's git turns the macOS
 * keychain on in its own file, so a Mac with nothing in `~/.gitconfig` can
 * still have GitHub's password saved; Git for Windows does the same with Git
 * Credential Manager. Read only, and only to see which password helper is
 * named.
 */
export function defaultSystemGitConfigs(env: Readonly<Record<string, string | undefined>>, platform: string): string[] {
  if (platform === "win32") {
    return [
      "C:\\Program Files\\Git\\etc\\gitconfig",
      "C:\\Program Files (x86)\\Git\\etc\\gitconfig",
      ...(env["ProgramData"] ? [join(env["ProgramData"], "Git", "config")] : [])
    ];
  }
  return [
    "/etc/gitconfig",
    "/opt/homebrew/etc/gitconfig",
    "/usr/local/etc/gitconfig",
    "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
    "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig"
  ];
}

/** One server an AI app runs itself, outside the toolbox. */
export interface AppServer {
  /** The app, e.g. "Cursor (all projects)". */
  readonly client: string;
  readonly name: string;
  readonly server: ClaudeServer;
}

export interface GithubDoorOptions {
  readonly home: string;
  /** The project folder, for Claude Code's project settings and the apps' project files. */
  readonly cwd: string;
  /** The console's environment. Only the names of the key variables are ever looked at. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  /** Overridable so a test never reads this computer's own git settings. */
  readonly systemGitConfigs?: readonly string[];
  /** A small text file's contents, or undefined when it isn't there. Overridable for tests. */
  readonly readFile?: (path: string) => string | undefined;
  /** The servers each app runs itself. Defaults to reading the apps' own settings files. */
  readonly listAppServers?: () => { servers: AppServer[]; unreadable: string[] };
}

function readText(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/** Claude Code's settings file for a scope. A project gets its local file, which Claude Code keeps out of git. */
export function claudeCodeSettingsPath(scope: ClaudeCodeScope, options: { home: string; cwd: string }): string {
  return scope === "user"
    ? join(resolve(options.home), ".claude", "settings.json")
    : join(resolve(options.cwd), ".claude", "settings.local.json");
}

export function githubDoors(options: GithubDoorOptions): GithubDoor[] {
  const read = options.readFile ?? readText;
  return [
    claudeCodeDoor(options),
    ghDoor(options, read),
    gitCredentialsDoor(options, read),
    envDoor(options),
    otherServersDoor(options),
    ...manualDoors(readGithubDoorConfirmations(options.home))
  ];
}

/* ------------------------------------------------------------- Claude Code */

const RULE_LIST = CLAUDE_CODE_GITHUB_RULES.join(", ");

function claudeCodeDoor(options: GithubDoorOptions): GithubDoor {
  const userPath = claudeCodeSettingsPath("user", options);
  const localPath = claudeCodeSettingsPath("project", options);
  // Claude Code merges the rules of every file it reads; a deny in any one of them holds.
  const files = [...new Set([userPath, join(resolve(options.cwd), ".claude", "settings.json"), localPath])];
  const holding: string[] = [];
  const unreadable: string[] = [];
  const denied = new Set<string>();
  for (const path of files) {
    if (!existsSync(path)) continue;
    let deny: string[];
    try {
      deny = denyRules(readSettings(path, "checked")).deny;
    } catch {
      unreadable.push(path);
      continue;
    }
    if (CLAUDE_CODE_GITHUB_RULES.some((r) => deny.includes(r))) holding.push(path);
    for (const rule of deny) denied.add(rule);
  }
  const missing = CLAUDE_CODE_GITHUB_RULES.filter((r) => !denied.has(r));
  const platform = options.platform ?? process.platform;
  let record: UndoRecord;
  try {
    record = readUndoRecord(options.home);
  } catch {
    // A record that can't be read offers no undo; closing and undoing refuse with the reason.
    record = { version: 1, files: {} };
  }
  const undoable = (["user", "project"] as const).filter(
    (s) => record.files[settingsKey(s === "user" ? userPath : localPath, platform)] !== undefined
  );
  const base = { id: "claude-code-terminal" as const, label: "Claude Code's terminal", ...(undoable.length > 0 ? { undoable } : {}) };
  const fix = [
    "Choose “Block GitHub in Claude Code” below.",
    `Or add these to "permissions": { "deny": [...] } in ${userPath} yourself: ${RULE_LIST}.`,
    "Restart Claude Code afterwards."
  ];

  if (missing.length === 0) {
    /*
     * Never "closed": a prefix rule stops the obvious commands, and Claude
     * Code enforces it, but a command that reaches gh or git another way is
     * not matched by it. Saying "closed" would be the overclaim this card
     * exists to avoid.
     */
    return {
      ...base,
      state: "harder",
      detail:
        "Claude Code is told not to run gh or git push or fetch GitHub's API; a determined workaround (another path to gh, sh -c, curl, a git alias) " +
        `can still get through. The rules are in ${holding.join(" and ")}.`,
      fix: ["For a guarantee, also log gh out and remove saved GitHub logins for git (below)."]
    };
  }
  if (unreadable.length > 0) {
    return {
      ...base,
      state: "unknown",
      detail: `Claude Code's settings file ${unreadable.join(" and ")} can't be read, so it isn't clear whether gh and git push are blocked.`,
      fix: [`Open ${unreadable[0]} in a text editor and fix the mistake in it, then check again.`]
    };
  }
  return {
    ...base,
    state: "open",
    detail:
      missing.length === CLAUDE_CODE_GITHUB_RULES.length
        ? "Claude Code can run gh and git push in its terminal, which changes GitHub without asking hmcp."
        : `Some of the rules are there, but not all. Still missing: ${missing.join(", ")}.`,
    fix
  };
}

type Settings = Record<string, unknown> & { permissions?: Record<string, unknown> };

/**
 * Claude Code's settings file as an object, `{}` when there is none. Refuses
 * a file it can't read rather than guess: writing over it would lose
 * whatever the person had there.
 */
function readSettings(path: string, doing: "checked" | "changed", shown = path): Settings {
  if (!existsSync(path)) return {};
  const refuse = (why: string): never => {
    throw new ClientConfigError(
      `Claude Code's settings file ${shown} ${why}, so it can't be ${doing} and nothing was changed. ` +
        `Open it in a text editor, fix it, and try again.`
    );
  };
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    /*
     * Only the line number. The parser's own message quotes the text around
     * the mistake, and a settings file's `env` block can hold a key.
     */
    const line = jsonErrorLine(text, (err as Error).message);
    throw new ClientConfigError(
      `${shown} isn't valid JSON${line === undefined ? "" : ` at line ${line}`}; fix it in a text editor. Nothing was changed.`
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return refuse("doesn't hold settings");
  const permissions = (parsed as Settings).permissions;
  if (permissions !== undefined && (typeof permissions !== "object" || permissions === null || Array.isArray(permissions))) {
    return refuse(`has a "permissions" that isn't a group of settings`);
  }
  if (permissions?.["deny"] !== undefined && !Array.isArray(permissions["deny"])) {
    return refuse(`has a "permissions.deny" that isn't a list`);
  }
  return parsed as Settings;
}

/** The line a JSON.parse error points at, as a number and nothing else. */
function jsonErrorLine(text: string, message: string): number | undefined {
  const line = /\bline (\d+)/.exec(message)?.[1];
  if (line) return Number(line);
  const position = /\bposition (\d+)/.exec(message)?.[1];
  if (position) return text.slice(0, Number(position)).split("\n").length;
  // A file cut short: the mistake is at its end.
  if (/end of JSON input/i.test(message)) return text.split("\n").length;
  return undefined;
}

/**
 * The file a settings path really is: through a symlink (a dotfiles repo
 * often links `~/.claude/settings.json`), so the write lands in the file and
 * the link stays a link. A file not made yet is spelled from its deepest
 * folder that exists, so it reads the same before and after it is written.
 */
function realTarget(path: string): string {
  return realPathDeepest(resolve(path));
}

/** One spelling per file for the undo record: real, and case-folded where the file system ignores case. */
function settingsKey(path: string, platform: string): string {
  const real = realTarget(path);
  return platform === "darwin" || platform === "win32" ? real.toLowerCase() : real;
}

function denyRules(settings: Settings): { deny: string[] } {
  const deny = settings.permissions?.["deny"];
  return { deny: Array.isArray(deny) ? deny.filter((r): r is string => typeof r === "string") : [] };
}

/* --------------------------------------------- closing Claude Code's door */

/**
 * What hmcp added to each settings file, so undo removes exactly that. A rule
 * the person already had is never recorded, so it is never taken away. Kept
 * under `~/.hmcp` beside the other undo records, readable by its owner only.
 */
const UndoRecordSchema = z
  .object({
    version: z.literal(1),
    files: z.record(
      z.string(),
      z
        .object({
          added: z.array(z.string()),
          /** The outermost thing hmcp created: the file, `permissions`, or `permissions.deny`. Undo tidies it away once empty. */
          created: z.enum(["file", "permissions", "deny"]).nullable(),
          at: z.string()
        })
        .strict()
    )
  })
  .strict();
type UndoRecord = z.infer<typeof UndoRecordSchema>;

export function claudeCodeGithubUndoPath(home: string): string {
  return join(resolve(home), ".hmcp", "claude-code-github-block.json");
}

/**
 * Throws when the record is there but can't be read. Writing a fresh one
 * over it would forget which rules hmcp added, and undo would then leave them
 * in for good; so nothing is changed until the person moves it aside.
 */
function readUndoRecord(home: string): UndoRecord {
  const path = claudeCodeGithubUndoPath(home);
  const text = readText(path);
  if (text === undefined) return { version: 1, files: {} };
  try {
    return UndoRecordSchema.parse(JSON.parse(text));
  } catch {
    throw new ClientConfigError(
      `hmcp's record of what it added to Claude Code's settings (${path}) can't be read, so nothing was changed. ` +
        `Move that file aside and try again; any rules it listed may then need removing from Claude Code's settings by hand.`
    );
  }
}

function writeUndoRecord(home: string, record: UndoRecord): void {
  const path = claudeCodeGithubUndoPath(home);
  if (Object.keys(record.files).length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  writePrivateText(path, `${JSON.stringify(record, null, 2)}\n`);
}

/** The settings written back in the file's own indent and line ending, atomically, keeping its mode. */
function writeSettings(path: string, before: string | null, settings: Settings): void {
  const newline = before === null || before.endsWith("\n") ? "\n" : "";
  writeTextPreservingMode(path, `${JSON.stringify(settings, null, detectIndent(before))}${newline}`);
}

export interface ClaudeCodeGithubOptions {
  readonly settingsPath: string;
  /** Where the undo record is kept (`<home>/.hmcp`). */
  readonly home: string;
  /** Whether file names ignore case here (macOS, Windows), for the undo record's key. */
  readonly platform?: string;
}

/** Adds whichever of the three rules are missing. `added` is empty, and nothing written, when all were there. */
export function closeClaudeCodeGithub(options: ClaudeCodeGithubOptions): { settingsPath: string; added: string[] } {
  const shown = resolve(options.settingsPath);
  const path = realTarget(shown);
  const key = settingsKey(shown, options.platform ?? process.platform);
  // Read first, so a broken record stops everything before the settings are touched.
  const record = readUndoRecord(options.home);
  const before = readText(path) ?? null;
  const settings = readSettings(path, "changed", shown);
  const { deny } = denyRules(settings);
  const rawDeny = (settings.permissions?.["deny"] as unknown[] | undefined) ?? [];
  const missing = CLAUDE_CODE_GITHUB_RULES.filter((r) => !deny.includes(r));
  if (missing.length === 0) return { settingsPath: shown, added: [] };

  const created = before === null ? "file" : settings.permissions === undefined ? "permissions" : settings.permissions["deny"] === undefined ? "deny" : null;
  const previous = record.files[key];
  const next: UndoRecord = {
    version: 1,
    files: {
      ...record.files,
      [key]: {
        added: [...new Set([...(previous?.added ?? []), ...missing])],
        created: previous?.created ?? created,
        at: new Date().toISOString()
      }
    }
  };
  // The record first: a block written without one could never be undone from here.
  writeUndoRecord(options.home, next);
  try {
    writeSettings(path, before, { ...settings, permissions: { ...(settings.permissions ?? {}), deny: [...rawDeny, ...missing] } });
  } catch (err) {
    writeUndoRecord(options.home, record);
    throw err;
  }
  return { settingsPath: shown, added: [...missing] };
}

/** Removes only the rules hmcp added to this file. `removed` is empty when it added none. */
export function reopenClaudeCodeGithub(options: ClaudeCodeGithubOptions): { settingsPath: string; removed: string[] } {
  const shown = resolve(options.settingsPath);
  const path = realTarget(shown);
  const key = settingsKey(shown, options.platform ?? process.platform);
  const record = readUndoRecord(options.home);
  const entry = record.files[key];
  if (!entry) return { settingsPath: shown, removed: [] };
  const { [key]: _done, ...rest } = record.files;
  if (!existsSync(path)) {
    writeUndoRecord(options.home, { version: 1, files: rest });
    return { settingsPath: shown, removed: [] };
  }

  const before = readText(path) ?? null;
  const settings = readSettings(path, "changed", shown);
  const deny = [...((settings.permissions?.["deny"] as unknown[] | undefined) ?? [])];
  const removed: string[] = [];
  // One copy each: a second, identical rule the person added by hand is theirs.
  for (const rule of entry.added) {
    const at = deny.lastIndexOf(rule);
    if (at === -1) continue;
    deny.splice(at, 1);
    removed.push(rule);
  }

  const permissions: Record<string, unknown> = { ...(settings.permissions ?? {}), deny };
  if (deny.length === 0 && entry.created !== null) delete permissions["deny"];
  const next: Settings = { ...settings, permissions };
  if (Object.keys(permissions).length === 0 && (entry.created === "permissions" || entry.created === "file")) delete next.permissions;

  if (entry.created === "file" && Object.keys(next).length === 0) unlinkSync(path);
  else if (removed.length > 0) writeSettings(path, before, next);
  writeUndoRecord(options.home, { version: 1, files: rest });
  return { settingsPath: shown, removed };
}

/**
 * Whether a project's `.claude/settings.local.json` is kept out of git, read
 * from its `.gitignore` files only (never edited). Null when the folder isn't
 * a git repository. A rule given in a global ignore file isn't seen, so
 * `false` means "not that we can see".
 */
export function projectSettingsIgnored(projectDir: string): boolean | null {
  const dir = resolve(projectDir);
  if (!existsSync(join(dir, ".git"))) return null;
  const lines = (path: string) => (readText(path) ?? "").split(/\r?\n/).map((l) => l.trim());
  const top = new Set([
    ".claude/settings.local.json",
    "/.claude/settings.local.json",
    "settings.local.json",
    "**/settings.local.json",
    "*.local.json",
    ".claude",
    ".claude/",
    "/.claude",
    "/.claude/",
    ".claude/*",
    "/.claude/*"
  ]);
  const inner = new Set(["settings.local.json", "/settings.local.json", "*", "*.local.json"]);
  return lines(join(dir, ".gitignore")).some((l) => top.has(l)) || lines(join(dir, ".claude", ".gitignore")).some((l) => inner.has(l));
}

/* -------------------------------------------------------------------- gh */

/** Where `gh` keeps its sign-ins: GH_CONFIG_DIR, then XDG_CONFIG_HOME, then its default. */
function ghHostsPath(options: GithubDoorOptions): string {
  const env = options.env;
  if (env["GH_CONFIG_DIR"]) return join(env["GH_CONFIG_DIR"], "hosts.yml");
  if (env["XDG_CONFIG_HOME"]) return join(env["XDG_CONFIG_HOME"], "gh", "hosts.yml");
  if ((options.platform ?? process.platform) === "win32" && env["AppData"]) return join(env["AppData"], "GitHub CLI", "hosts.yml");
  return join(options.home, ".config", "gh", "hosts.yml");
}

function ghDoor(options: GithubDoorOptions, read: (path: string) => string | undefined): GithubDoor {
  const base = { id: "gh-login" as const, label: "GitHub's command-line tool (gh)" };
  /*
   * Whether the file names github.com as a host, and nothing more. `gh` itself
   * is never run: `gh auth status` prints part of the key, and this answer
   * reaches a browser.
   */
  const hosts = read(ghHostsPath(options));
  if (hosts !== undefined && /^(["']?)github\.com\1[ \t]*:/m.test(hosts)) {
    return {
      ...base,
      state: "open",
      detail: "gh is signed in to github.com on this computer, so anything that runs gh can change GitHub without asking hmcp.",
      fix: ["In a terminal, run `gh auth logout`.", "You can sign in again with `gh auth login` when you want to use gh yourself."]
    };
  }
  return { ...base, state: "closed", detail: "gh isn't signed in to github.com on this computer.", fix: [] };
}

/* -------------------------------------------------------- git's passwords */

/**
 * git's logins can't all be seen from here: a repository's own `.git/config`
 * can name a helper or carry a key in a remote's address, and there is no
 * list of every repository on the computer. So this door is "open" when a
 * GitHub login is found and "can't check" otherwise -- never "closed".
 */
function gitCredentialsDoor(options: GithubDoorOptions, read: (path: string) => string | undefined): GithubDoor {
  const base = { id: "git-credentials" as const, label: "Saved GitHub logins for git" };
  const xdg = options.env["XDG_CONFIG_HOME"] || join(options.home, ".config");
  const stores = [join(options.home, ".git-credentials"), join(xdg, "git", "credentials")];
  // Only whether a line is for github.com. The line itself holds the password and is never kept.
  const saved = stores.filter((path) => (read(path) ?? "").split(/\r?\n/).some(isGithubCredentialLine));
  if (saved.length > 0) {
    return {
      ...base,
      state: "open",
      detail: `A saved GitHub password or key is in ${saved.map((p) => basename(p)).join(" and ")}, so git push can reach GitHub without asking hmcp.`,
      fix: [
        `Open ${saved[0]} in a text editor and delete the line that mentions github.com.`,
        "git will ask you to sign in the next time you push from your own terminal."
      ]
    };
  }

  const configs = [
    join(options.home, ".gitconfig"),
    join(xdg, "git", "config"),
    ...(options.systemGitConfigs ?? defaultSystemGitConfigs(options.env, options.platform ?? process.platform))
  ];
  const texts = configs.map((path) => read(path));
  const keeper = texts.map(passwordKeeper).find((k) => k !== undefined);
  const includes = texts.some((t) => t !== undefined && /^\s*\[\s*include(if)?\b/im.test(t));
  const ssh = sshReachesGithub(options, read);

  const found: string[] = [];
  const fix: string[] = [];
  if (keeper) {
    found.push(`git is set to keep passwords in ${keeper}, which can't be checked from here without asking you.`);
    fix.push(
      "On a Mac: open Keychain Access, search for github.com, and delete the “internet password” entries for github.com.",
      "Anywhere: in a terminal, run  printf 'protocol=https\\nhost=github.com\\n\\n' | git credential reject"
    );
  }
  if (ssh) {
    found.push("git can push over SSH with your keys; hmcp can't see which repositories they reach.");
    fix.push("To stop pushes over SSH, remove this computer's key on github.com under Settings → SSH and GPG keys (https://github.com/settings/keys).");
  }
  if (includes) found.push("Your git settings file includes other settings files, which weren't followed.");
  if (found.length === 0) found.push("No saved GitHub login was found in your settings.");
  if (fix.length > 0) fix.push("git will ask you to sign in the next time you push from your own terminal.");
  return {
    ...base,
    state: "unknown",
    detail: `${found.join(" ")} A repository's own settings can hold a login too, and those can't all be checked from here.`,
    fix
  };
}

/**
 * Whether git could reach GitHub over SSH: a private key in `~/.ssh`, an ssh
 * config or known_hosts entry for github.com, or a running ssh agent. Only
 * names and yes/no; a key file is never opened.
 */
function sshReachesGithub(options: GithubDoorOptions, read: (path: string) => string | undefined): boolean {
  if (options.env["SSH_AUTH_SOCK"]) return true;
  const dir = join(options.home, ".ssh");
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    names = [];
  }
  if (names.some((n) => /^id_[^.]+$/.test(n))) return true;
  return [join(dir, "config"), join(dir, "known_hosts")].some((p) => /github\.com/i.test(read(p) ?? ""));
}

function isGithubCredentialLine(line: string): boolean {
  try {
    return new URL(line.trim()).hostname.toLowerCase() === "github.com";
  } catch {
    return false;
  }
}

/**
 * The password keeper a git config names, in words, or undefined. A helper
 * that saves to the file checked above, or one that asks `gh` (whose sign-in
 * is its own door), isn't another place. The helper's own text is never
 * repeated: it can be a script with a key written into it.
 */
function passwordKeeper(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  let inCredential = false;
  let found: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[\s*([^\]\s"]+)/.exec(line);
    if (section) {
      inCredential = section[1]!.toLowerCase() === "credential";
      continue;
    }
    if (!inCredential) continue;
    const helper = /^\s*helper\s*=\s*(.*?)\s*$/i.exec(line)?.[1]?.replace(/^"|"$/g, "");
    if (helper === undefined) continue;
    if (helper === "") {
      found = undefined;
      continue;
    }
    if (/^store(\s|$)/.test(helper) && !helper.includes("--file")) continue;
    if (/\bgh(\.exe)?\s+auth\s+git-credential\b/.test(helper)) continue;
    found = /osxkeychain/.test(helper) ? "the macOS keychain" : /^manager/.test(helper) ? "Git Credential Manager" : "a password helper";
  }
  return found;
}

/* -------------------------------------------------------------- variables */

function envDoor(options: GithubDoorOptions): GithubDoor {
  const base = { id: "env-token" as const, label: "GitHub keys in the environment" };
  const set = Object.keys(options.env)
    .filter((name) => looksLikeGithubKeyName(name) && (options.env[name] ?? "") !== "")
    .sort();
  /*
   * Claude Code's own settings can set variables for every command it runs
   * (`"env": {...}`), which a shell startup file never shows. Names only.
   */
  const inSettings: { path: string; names: string[] }[] = [];
  for (const path of claudeCodeSettingsFiles(options)) {
    const env = settingsEnv(path);
    const names = Object.keys(env)
      .filter((n) => looksLikeGithubKeyName(n) && typeof env[n] === "string" && env[n] !== "")
      .sort();
    if (names.length > 0) inSettings.push({ path, names });
  }

  const found: string[] = [];
  const fix: string[] = [];
  if (set.length > 0) {
    found.push(
      `${set.join(", ")} ${set.length === 1 ? "is" : "are"} set where the console was started. A terminal with the same setting lets any command use that key to change GitHub.`
    );
    fix.push(`Remove ${set.join(", ")} from your shell's startup file (such as ~/.zshrc or ~/.bash_profile).`);
  }
  for (const s of inSettings) {
    found.push(`Claude Code's settings ${s.path} set ${s.names.join(", ")} for every command it runs.`);
    fix.push(`Delete ${s.names.join(", ")} from the "env" part of ${s.path}.`);
  }
  if (found.length > 0) {
    return { ...base, state: "open", detail: found.join(" "), fix: [...fix, "Open a new terminal, then restart Claude Code and the console."] };
  }
  return {
    ...base,
    state: "closed",
    detail: `No GitHub key (such as ${TOKEN_VARIABLES.join(", ")}) is set where the console was started or in Claude Code's settings.`,
    fix: []
  };
}

/** Claude Code's settings files for this project and user, each once. */
function claudeCodeSettingsFiles(options: { home: string; cwd: string }): string[] {
  return [
    ...new Set([
      claudeCodeSettingsPath("user", options),
      join(resolve(options.cwd), ".claude", "settings.json"),
      claudeCodeSettingsPath("project", options)
    ])
  ];
}

/** A settings file's `env` block, or `{}` when it has none or can't be read. */
function settingsEnv(path: string): Record<string, unknown> {
  try {
    const env = (JSON.parse(readText(path) ?? "{}") as { env?: unknown }).env;
    return typeof env === "object" && env !== null && !Array.isArray(env) ? (env as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------- the apps' own servers */

/** Whether a client entry is a toolbox of ours, judged by what it runs. */
function isToolboxEntry(server: ClaudeServer): boolean {
  if (isRemote(server)) return false;
  return [server.command, ...server.args].some(
    (w) => w.includes("hmcp-gateway") || w.includes("hardened-mcp") || /gateway[\\/]dist[\\/]cli\.js$/.test(w)
  );
}

function appServersFromConfigs(options: GithubDoorOptions): { servers: AppServer[]; unreadable: string[] } {
  const scope = { home: options.home, cwd: options.cwd, ...(options.platform ? { platform: options.platform } : {}) };
  const servers: AppServer[] = [];
  const unreadable: string[] = [];
  // With the project folder at the home folder, a project file and an all-projects file are one file.
  const seen = new Set<string>();
  for (const target of scopeTargets(scope)) {
    try {
      const file = readClientConfig(target.scope, scope);
      for (const [name, server] of parseServers(file.servers).servers) {
        const key = `${target.path}\0${target.where}\0${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        servers.push({ client: target.client, name, server });
      }
    } catch {
      unreadable.push(target.client);
    }
  }
  return { servers, unreadable };
}

function otherServersDoor(options: GithubDoorOptions): GithubDoor {
  const base = { id: "other-servers" as const, label: "Other GitHub servers in your AI apps" };
  const { servers, unreadable } = (options.listAppServers ?? (() => appServersFromConfigs(options)))();
  const github = servers.filter((s) => !isToolboxEntry(s.server) && mentionsGithub(s.name, s.server));
  if (github.length > 0) {
    return {
      ...base,
      state: "open",
      detail: `${github.map((s) => `${s.client}: ${s.name}`).join("; ")}. ${github.length === 1 ? "It talks" : "They talk"} to GitHub directly, not through hmcp.`,
      fix: [
        "Connect that app with “Connect an app”, which moves its servers behind your toolbox.",
        "Or remove the entry from the app's settings."
      ]
    };
  }
  if (unreadable.length > 0) {
    return {
      ...base,
      state: "unknown",
      detail: `The settings of ${[...new Set(unreadable)].join(", ")} can't be read, so they weren't checked.`,
      fix: ["Fix the mistake in that app's settings file, then check again."]
    };
  }
  return { ...base, state: "closed", detail: "No AI app on this computer runs its own GitHub server.", fix: [] };
}

function mentionsGithub(name: string, server: ClaudeServer): boolean {
  const words = isRemote(server) ? [name, server.url] : [name, server.command, ...server.args];
  return words.some((w) => w.toLowerCase().includes("github"));
}

/* ------------------------------------------- the doors only a person can close */

const MANUAL: Record<ManualGithubDoorId, { label: string; detail: string; links: GithubDoorLink[] }> = {
  "github-app-access": {
    label: "Claude's access on GitHub",
    detail:
      "If you ever let Claude or Anthropic into your GitHub account, GitHub keeps that access on its side. It can't be checked from this computer.",
    links: [
      {
        label: "Open GitHub's authorized apps",
        url: "https://github.com/settings/applications",
        press: "Under “Authorized OAuth Apps” and “Authorized GitHub Apps”, find Claude or Anthropic and press “Revoke”."
      },
      {
        label: "Open GitHub's installed apps",
        url: "https://github.com/settings/installations",
        press: "Find Claude or Anthropic, press “Configure”, then at the bottom of that page press “Uninstall”."
      }
    ]
  },
  "claude-connector": {
    label: "Claude's own GitHub connector",
    detail: "Claude's own GitHub connection runs on Anthropic's servers and can't be checked from this computer.",
    links: [
      {
        label: "Open Claude's connectors",
        url: "https://claude.ai/settings/connectors",
        press: "Find GitHub and press “Disconnect” (it may be under the “…” menu beside it)."
      }
    ]
  }
};

function manualDoors(confirmed: ReadonlySet<string>): GithubDoor[] {
  return MANUAL_GITHUB_DOORS.map((id) => {
    const door = MANUAL[id];
    const done = confirmed.has(id);
    return {
      id,
      label: door.label,
      state: done ? ("closed" as const) : ("unknown" as const),
      detail: done ? "You said you've done this. It can't be checked from this computer." : door.detail,
      fix: door.links.map((l) => `${l.url}: ${l.press}`),
      links: door.links,
      why: MANUAL_DOOR_WHY,
      confirmed: done
    };
  });
}

/**
 * "I've done this", per door, kept beside hmcp's other files: door names and
 * when, nothing else. Readable by its owner only.
 */
const ConfirmationsSchema = z.object({ version: z.literal(1), confirmed: z.record(z.string(), z.string()) }).strict();

export function githubDoorConfirmationsPath(home: string): string {
  return join(resolve(home), ".hmcp", "github-doors-confirmed.json");
}

export function readGithubDoorConfirmations(home: string): Set<ManualGithubDoorId> {
  const text = readText(githubDoorConfirmationsPath(home));
  if (text === undefined) return new Set();
  try {
    const parsed = ConfirmationsSchema.parse(JSON.parse(text));
    return new Set(MANUAL_GITHUB_DOORS.filter((id) => parsed.confirmed[id] !== undefined));
  } catch {
    // A broken file reads as nothing confirmed: the safe answer is "can't check".
    return new Set();
  }
}

export function isManualGithubDoor(id: string): id is ManualGithubDoorId {
  return (MANUAL_GITHUB_DOORS as readonly string[]).includes(id);
}

export function confirmGithubDoor(options: { home: string; door: string; done: boolean }): Set<ManualGithubDoorId> {
  if (!isManualGithubDoor(options.door)) {
    throw new ClientConfigError(`"${options.door}" is checked from this computer, so it can't be marked as done by hand.`);
  }
  const current = readGithubDoorConfirmations(options.home);
  if (options.done) current.add(options.door);
  else current.delete(options.door);
  const path = githubDoorConfirmationsPath(options.home);
  if (current.size === 0) {
    if (existsSync(path)) unlinkSync(path);
  } else {
    const confirmed = Object.fromEntries([...current].map((id) => [id, new Date().toISOString()]));
    writePrivateText(path, `${JSON.stringify({ version: 1, confirmed }, null, 2)}\n`);
  }
  return current;
}

/* ------------------------------------------------ the toolbox's own server */

/** Whether a toolbox's server is GitHub's: by its name, address or what it runs. */
export function isGithubUpstream(upstream: Upstream): boolean {
  const words = upstream.transport === "http" ? [upstream.name, upstream.url] : [upstream.name, upstream.command, ...upstream.args];
  return words.some((w) => w.toLowerCase().includes("github"));
}

/** GitHub's hosted server: the address that can make changes, and the one that can only look. */
export const GITHUB_HOSTED_URL = "https://api.githubcopilot.com/mcp/";
export const GITHUB_HOSTED_READONLY_URL = "https://api.githubcopilot.com/mcp/readonly";

/**
 * Which of GitHub's two hosted addresses this is, or null for any other
 * address. Only these two are switched by the console: any other address is
 * the person's own, and changing it would be a guess.
 */
export function githubHostedAccess(upstream: Upstream): "readonly" | "changes" | null {
  if (upstream.transport !== "http") return null;
  let url: URL;
  try {
    url = new URL(upstream.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.host !== "api.githubcopilot.com" || url.search !== "" || url.hash !== "") return null;
  if (/^\/mcp\/readonly\/?$/i.test(url.pathname)) return "readonly";
  if (/^\/mcp\/?$/.test(url.pathname)) return githubReadonlyHeader(upstream) ? "readonly" : "changes";
  return null;
}

/**
 * GitHub's hosted server also goes read-only when asked with the
 * `X-MCP-Readonly` header, whatever the address. A key kept as a locked-key
 * reference isn't read: only a written value counts.
 */
export function githubReadonlyHeader(upstream: Upstream): boolean {
  if (upstream.transport !== "http") return false;
  return Object.entries(upstream.headers).some(
    ([name, value]) => name.toLowerCase() === "x-mcp-readonly" && typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim())
  );
}

/**
 * The GitHub pack's tools that change something, by their own names: what
 * the self-check looks for once changes are switched on.
 */
export function githubChangeTools(): string[] {
  const pack = loadPacks().find((p) => p.name === "github");
  return pack ? Object.entries(pack.tools).filter(([, r]) => r.effect !== "read").map(([name]) => name) : [];
}
