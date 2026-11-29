import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { sameJson, writeTextPreservingMode } from "./client-config.js";
import { clientCommand } from "./adopt-cli.js";
import { GUARD_DEFAULT_ENTRY, GUARD_TIMEOUT_MARGIN_SECONDS, guardWaitSeconds, openGuard } from "./guard.js";
import { VERSION } from "./version.js";

/**
 * Turning the Claude Code guard on and off: our hook entries in a Claude Code
 * settings file, and nothing else.
 *
 * A settings file holds a person's permissions, their environment, their own
 * hooks and whatever else Claude Code grows next. So this never rewrites what
 * it did not add: it reads the file, appends one matcher group to each of
 * `hooks.PreToolUse`, `hooks.PostToolUse` and `hooks.PostToolUseFailure`, and
 * writes everything else back as it was, keeping the file's mode. What it
 * added is recorded under `~/.hmcp/`, and uninstalling removes that: the
 * groups as recorded, or -- if someone has edited them since -- any hook that
 * runs this guard with the recorded config. A hook of someone else's stays.
 */

export type GuardScope = "user" | "project";

export class GuardInstallError extends Error {}

export interface GuardInstallOptions {
  readonly scope: GuardScope;
  /** The home folder. Passed in, never assumed, so a test cannot reach the real one. */
  readonly home: string;
  /** For `project`: the project folder whose `.claude/settings.local.json` is edited. */
  readonly projectDir?: string;
  /** The toolbox's gateway.yaml, or a policy.yaml. */
  readonly configPath: string;
  /** How long a held call waits for a person. Defaults to the policy's, or 120s. */
  readonly waitSeconds?: number;
  /** What the toolbox is called in Claude Code, when not `hmcp`. */
  readonly entryName?: string;
  /** Run this build on disk rather than the published version. Unset: as `adopt` decides. */
  readonly local?: boolean;
  /** This build's `cli.js`, for a local install. Unset: the one this code is running from. */
  readonly cliPath?: string;
  /** The version a published install pins. Unset: this package's own. */
  readonly version?: string;
  readonly dryRun?: boolean;
}

export interface GuardInstallResult {
  readonly settingsPath: string;
  /** False when exactly these hooks were already there. */
  readonly changed: boolean;
  readonly dryRun: boolean;
  /** The settings file as it is, or would be, afterwards. */
  readonly settings: Record<string, unknown>;
  readonly configPath: string;
  readonly waitSeconds: number;
  /** Whether the policy only observes, which the person should be told: nothing is blocked. */
  readonly observing: boolean;
  /**
   * Set for a project in git whose `.gitignore` does not cover the settings
   * file: the hook names a path on this computer and is one person's choice,
   * so it should not be committed for a team.
   */
  readonly gitignoreWarning: string | null;
}

export interface GuardUninstallResult {
  readonly settingsPath: string;
  /** How many of our hooks were taken out. */
  readonly removed: number;
  readonly dryRun: boolean;
}

export interface GuardStatus {
  readonly scope: GuardScope;
  readonly settingsPath: string;
  /** Our hooks are there, as installed or edited by hand. */
  readonly installed: boolean;
  /** Our command is there, but not the groups exactly as installed: someone has edited them. */
  readonly changedByHand: boolean;
  /** The config the installed hook checks calls against. */
  readonly configPath: string | null;
  readonly installedAt: string | null;
}

/**
 * Where the guard's hooks go for a scope.
 *
 * A project's are in `settings.local.json`, which Claude Code keeps for one
 * person's own settings, and not in `settings.json`, which a team commits: the
 * hook names a config path on this computer, and whether to be guarded is the
 * person's own choice.
 */
export function guardSettingsPath(scope: GuardScope, options: { home: string; projectDir?: string }): string {
  if (scope === "user") return join(resolve(options.home), ".claude", "settings.json");
  if (!options.projectDir || !isAbsolute(options.projectDir)) {
    throw new GuardInstallError("a project install needs the project folder, as an absolute path");
  }
  return join(resolve(options.projectDir), ".claude", "settings.local.json");
}

/** The hook events the guard is installed for, and the record key each one's group is kept under. */
const EVENTS = [
  ["PreToolUse", "pre"],
  ["PostToolUse", "post"],
  ["PostToolUseFailure", "failure"]
] as const;

/** The undo record: one entry per settings file, holding exactly the groups we added. */
const GroupSchema = z.record(z.string(), z.unknown());
const InstallRecordSchema = z
  .object({
    version: z.literal(1),
    installs: z.array(
      z
        .object({
          settings_path: z.string(),
          scope: z.enum(["user", "project"]),
          config_path: z.string(),
          installed_at: z.string(),
          /** Whether the settings file existed before, so uninstalling can leave no empty file behind. */
          created_file: z.boolean(),
          /** Whether there was a "hooks" object before, so uninstalling does not leave an empty one. */
          created_hooks: z.boolean(),
          pre: GroupSchema,
          post: GroupSchema,
          failure: GroupSchema.optional()
        })
        .loose()
    )
  })
  .loose();
type InstallRecord = z.infer<typeof InstallRecordSchema>;
type InstallEntry = InstallRecord["installs"][number];

export function guardRecordPath(home: string): string {
  return join(resolve(home), ".hmcp", "claude-code-guard.json");
}

function readRecord(home: string): InstallRecord {
  const path = guardRecordPath(home);
  if (!existsSync(path)) return { version: 1, installs: [] };
  const parsed = InstallRecordSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) {
    throw new GuardInstallError(`${path} is not a record this version understands, so nothing was changed.`);
  }
  return parsed.data;
}

function writeRecord(home: string, record: InstallRecord): void {
  const dir = join(resolve(home), ".hmcp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = guardRecordPath(home);
  writeTextPreservingMode(path, `${JSON.stringify(record, null, 2)}\n`);
  chmodSync(path, 0o600);
}

type Settings = Record<string, unknown>;

/** The settings file, `{}` when there is none. Refuses, with nothing changed, a file it cannot safely edit. */
function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new GuardInstallError(
      `${path} is not valid JSON (${(err as Error).message}), so the guard's hooks cannot be added to it. ` +
        `Nothing was changed. Fix that file and try again.`
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GuardInstallError(`${path} does not hold a JSON object. Nothing was changed.`);
  }
  const hooks = (parsed as Settings)["hooks"];
  if (hooks !== undefined && (typeof hooks !== "object" || hooks === null || Array.isArray(hooks))) {
    throw new GuardInstallError(`"hooks" in ${path} is not an object. Nothing was changed.`);
  }
  for (const [event] of EVENTS) {
    const list = (hooks as Settings | undefined)?.[event];
    if (list !== undefined && !Array.isArray(list)) {
      throw new GuardInstallError(`"hooks.${event}" in ${path} is not a list. Nothing was changed.`);
    }
  }
  return parsed as Settings;
}

/** Quoted for the shell Claude Code runs a hook command in. */
function shellQuote(text: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The part of every hook command of ours that names its config: how a hand-edited one is still recognised. */
function commandMarker(configPath: string): string {
  return ` guard --config ${shellQuote(configPath)}`;
}

/** `a.b.c` > `x.y.z`, comparing the numbers; anything after them (a pre-release tag) is ignored. */
function versionAbove(version: string, than: string): boolean {
  const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map((p) => Number.parseInt(p, 10) || 0);
  const [a, b] = [parts(version), parts(than)];
  for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  return false;
}

/** The first published version with the guard command in it is the one after this. */
const LAST_VERSION_WITHOUT_GUARD = "0.1.0";

/**
 * The matcher groups this install adds, or a refusal for a command that would
 * lock the person out.
 *
 * What runs is chosen the way `adopt` chooses it (`clientCommand`): the
 * published version this command came from, or, from a source checkout, this
 * build on disk. Two choices are refused, because with `onFailure: block` a
 * hook that cannot run is every call refused:
 *
 *   - a published version that has no guard command in it (0.1.0 does not);
 *   - anything under a `.claude/worktrees/` folder, which Claude Code deletes
 *     when the worktree is cleaned up -- taking the hook's program, or its
 *     config, with it.
 */
function ourGroups(options: GuardInstallOptions, configPath: string, waitSeconds: number): Record<string, Settings> {
  const version = options.version ?? VERSION;
  // Local or not as `adopt` would decide it, first: a pinned version on its own would always mean "not local".
  const local = options.local ?? clientCommand({}).local;
  const launch = clientCommand({ local, pinVersion: version });
  if (launch.local && options.cliPath) launch.args = [options.cliPath];
  if (!launch.local && !versionAbove(version, LAST_VERSION_WITHOUT_GUARD)) {
    throw new GuardInstallError(
      `the published hmcp-gateway ${version} has no guard command, so a hook running it would refuse every tool ` +
        `Claude Code uses. Install from a version newer than ${LAST_VERSION_WITHOUT_GUARD}, or from a copy on disk ` +
        `(--local). Nothing was changed.`
    );
  }
  const worktree = `${sep}.claude${sep}worktrees${sep}`;
  const inWorktree = [launch.command, ...launch.args, configPath].find((p) => p.includes(worktree) || p.includes("/.claude/worktrees/"));
  if (inWorktree) {
    throw new GuardInstallError(
      `${inWorktree} is inside a .claude/worktrees folder, which Claude Code deletes when it cleans the worktree up. ` +
        `A hook pointing there would then refuse every tool Claude Code uses. Install from a checkout or a ` +
        `published version that stays put, with a config outside that folder. Nothing was changed.`
    );
  }

  const where =
    options.scope === "user"
      ? " --scope user"
      : ` --scope project --project-dir ${shellQuote(resolve(options.projectDir!))}`;
  const entryName = options.entryName ?? GUARD_DEFAULT_ENTRY;
  const base =
    [launch.command, ...launch.args].map(shellQuote).join(" ") +
    commandMarker(configPath) +
    (entryName === GUARD_DEFAULT_ENTRY ? "" : ` --entry-name ${shellQuote(entryName)}`) +
    where;
  /*
   * `onFailure: block` so a guard that crashes or runs out of time stops the
   * call, the way the guard itself does for any error it can catch. The
   * timeout leaves the wait room to finish and report.
   */
  const hook = (command: string) => ({
    type: "command",
    command,
    timeout: waitSeconds + GUARD_TIMEOUT_MARGIN_SECONDS,
    onFailure: "block"
  });
  return {
    pre: { matcher: "*", hooks: [hook(`${base} --wait ${waitSeconds}`)] },
    post: { matcher: "*", hooks: [hook(`${base} --event post`)] },
    failure: { matcher: "*", hooks: [hook(`${base} --event post`)] }
  };
}

function listOf(settings: Settings, event: string): unknown[] {
  return ((settings["hooks"] as Settings | undefined)?.[event] as unknown[] | undefined) ?? [];
}

function recordedGroup(entry: InstallEntry, key: "pre" | "post" | "failure"): Settings | undefined {
  return entry[key];
}

/** Whether one hook in a group runs this guard with this config: ours, however it has been edited. */
function isOurHook(hook: unknown, configPath: string): boolean {
  const command = (hook as { command?: unknown } | null)?.command;
  return typeof command === "string" && command.includes(commandMarker(configPath));
}

/**
 * The settings with our hooks taken out, and how many were.
 *
 * A group exactly as recorded goes whole. Otherwise, inside any group, a hook
 * running this guard with the recorded config goes, the rest of the group
 * stays, and a group left with no hooks goes. Empty containers we made go too.
 */
function withoutOurs(settings: Settings, entry: InstallEntry): { settings: Settings; removed: number } {
  const hooks = { ...((settings["hooks"] as Settings | undefined) ?? {}) };
  let removed = 0;
  for (const [event, key] of EVENTS) {
    const list = listOf(settings, event);
    const recorded = recordedGroup(entry, key);
    const kept: unknown[] = [];
    let changed = false;
    for (const group of list) {
      if (recorded && sameJson(group, recorded)) {
        removed += Array.isArray((group as Settings)["hooks"]) ? ((group as Settings)["hooks"] as unknown[]).length : 1;
        changed = true;
        continue;
      }
      const inner = (group as Settings | null)?.["hooks"];
      if (Array.isArray(inner) && inner.some((h) => isOurHook(h, entry.config_path))) {
        const rest = inner.filter((h) => !isOurHook(h, entry.config_path));
        removed += inner.length - rest.length;
        changed = true;
        if (rest.length > 0) kept.push({ ...(group as Settings), hooks: rest });
        continue;
      }
      kept.push(group);
    }
    if (!changed) continue;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  const out = { ...settings };
  if (settings["hooks"] !== undefined) {
    if (Object.keys(hooks).length === 0 && entry.created_hooks && removed > 0) delete out["hooks"];
    else out["hooks"] = hooks;
  }
  return { settings: out, removed };
}

function writeSettings(path: string, settings: Settings): void {
  writeTextPreservingMode(path, `${JSON.stringify(settings, null, 2)}\n`);
}

/** Lines of a `.gitignore` that keep `.claude/settings.local.json` out of git. Only this file is read. */
const IGNORES_LOCAL_SETTINGS = new Set([
  ".claude",
  ".claude/",
  ".claude/*",
  ".claude/**",
  ".claude/settings.local.json",
  ".claude/*.local.json",
  "settings.local.json",
  "*.local.json",
  "**/settings.local.json",
  "**/.claude",
  "**/.claude/",
  "**/.claude/settings.local.json"
]);

/** A plain warning when a git project's own `.gitignore` does not cover the settings file, else null. */
function gitignoreWarning(projectDir: string): string | null {
  if (!existsSync(join(projectDir, ".git"))) return null;
  let lines: string[] = [];
  try {
    lines = readFileSync(join(projectDir, ".gitignore"), "utf8").split(/\r?\n/);
  } catch {
    /* no .gitignore: nothing covers it */
  }
  const covered = lines
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith("!"))
    .some((l) => IGNORES_LOCAL_SETTINGS.has(l.replace(/^\//, "")));
  return covered
    ? null
    : `${join(projectDir, ".gitignore")} does not list .claude/settings.local.json. That file now names a path on ` +
        `this computer; make sure it is not committed (add ".claude/settings.local.json" to .gitignore).`;
}

/**
 * Adds the guard's hooks. Run again with the same choices, it changes nothing;
 * with different ones (another config, another wait), it replaces the hooks
 * it added before rather than stacking a second set.
 */
export function installGuard(options: GuardInstallOptions): GuardInstallResult {
  const settingsPath = guardSettingsPath(options.scope, options);
  const configPath = resolve(options.configPath);

  // A hook pointing at a config that does not load would refuse every call Claude Code makes.
  let opened;
  try {
    opened = openGuard(configPath);
  } catch (err) {
    throw new GuardInstallError(`${configPath} could not be loaded (${(err as Error).message}). Nothing was changed.`);
  }
  const { policy } = opened;
  opened.close();
  const waitSeconds = options.waitSeconds ?? guardWaitSeconds(policy);
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 540) {
    throw new GuardInstallError("the wait must be a whole number of seconds between 0 and 540. Nothing was changed.");
  }
  const existed = existsSync(settingsPath);
  const original = readSettings(settingsPath);
  const groups = ourGroups(options, configPath, waitSeconds);
  const record = readRecord(options.home);
  const previous = record.installs.find((i) => i.settings_path === settingsPath);
  const settings = previous ? withoutOurs(original, previous).settings : original;

  const hooks = { ...((settings["hooks"] as Settings | undefined) ?? {}) };
  for (const [event, key] of EVENTS) hooks[event] = [...listOf(settings, event), groups[key]];
  const next = { ...settings, hooks };

  const changed = !existed || !sameJson(original, next);
  const result = {
    settingsPath,
    changed,
    dryRun: options.dryRun === true,
    settings: next,
    configPath,
    waitSeconds,
    observing: policy.enforcement === "observe",
    gitignoreWarning: options.scope === "project" ? gitignoreWarning(resolve(options.projectDir!)) : null
  };
  if (options.dryRun || !changed) return result;

  // The record first: a hook written with no record of it is one uninstall could never take out.
  writeRecord(options.home, {
    ...record,
    installs: [
      ...record.installs.filter((i) => i.settings_path !== settingsPath),
      {
        settings_path: settingsPath,
        scope: options.scope,
        config_path: configPath,
        installed_at: new Date().toISOString(),
        created_file: previous ? previous.created_file : !existed,
        created_hooks: previous ? previous.created_hooks : original["hooks"] === undefined,
        pre: groups["pre"]!,
        post: groups["post"]!,
        failure: groups["failure"]!
      }
    ]
  });
  writeSettings(settingsPath, next);
  return result;
}

/**
 * Takes out the hooks `installGuard` recorded for this settings file.
 *
 * The record is kept when nothing could be found to remove -- the file was
 * edited, or replaced -- so a later uninstall, after the hooks are back, can
 * still find what is ours.
 */
export function uninstallGuard(options: {
  readonly scope: GuardScope;
  readonly home: string;
  readonly projectDir?: string;
  readonly dryRun?: boolean;
}): GuardUninstallResult {
  const settingsPath = guardSettingsPath(options.scope, options);
  const record = readRecord(options.home);
  const entry = record.installs.find((i) => i.settings_path === settingsPath);
  if (!entry) return { settingsPath, removed: 0, dryRun: options.dryRun === true };

  const current = readSettings(settingsPath);
  const { settings, removed } = withoutOurs(current, entry);
  if (options.dryRun || removed === 0) return { settingsPath, removed, dryRun: options.dryRun === true };

  if (entry.created_file && Object.keys(settings).length === 0) unlinkSync(settingsPath);
  else writeSettings(settingsPath, settings);
  writeRecord(options.home, { ...record, installs: record.installs.filter((i) => i !== entry) });
  return { settingsPath, removed, dryRun: false };
}

/** Whether the guard is on for a scope: our hooks, as installed or edited since, in that settings file. */
export function guardStatus(options: { readonly scope: GuardScope; readonly home: string; readonly projectDir?: string }): GuardStatus {
  const settingsPath = guardSettingsPath(options.scope, options);
  const entry = readRecord(options.home).installs.find((i) => i.settings_path === settingsPath);
  let exact = false;
  let ours = false;
  if (entry && existsSync(settingsPath)) {
    try {
      const settings = readSettings(settingsPath);
      exact = EVENTS.every(([event, key]) => {
        const recorded = recordedGroup(entry, key);
        return recorded === undefined || listOf(settings, event).some((g) => sameJson(g, recorded));
      });
      ours = EVENTS.some(([event]) =>
        listOf(settings, event).some((g) => {
          const inner = (g as Settings | null)?.["hooks"];
          return Array.isArray(inner) && inner.some((h) => isOurHook(h, entry.config_path));
        })
      );
    } catch {
      exact = ours = false;
    }
  }
  const installed = exact || ours;
  return {
    scope: options.scope,
    settingsPath,
    installed,
    changedByHand: installed && !exact,
    configPath: installed && entry ? entry.config_path : null,
    installedAt: installed && entry ? entry.installed_at : null
  };
}
