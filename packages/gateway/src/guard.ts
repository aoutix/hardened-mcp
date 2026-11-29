import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  ApprovalBroker,
  ApprovalStore,
  AuditLog,
  EXPOSURE_RULE,
  NO_TENANT,
  classifyByName,
  decide,
  expandPath,
  exposureDeniedReason,
  parsePolicy,
  policyDigest,
  toolErrorText,
  type AuditEntry,
  type Decision,
  type Effect,
  type Policy,
  type Scope,
  type ScopedApprovals
} from "hmcp-core";
import { scanResult } from "hmcp-scanner";
import { clientCommand } from "./adopt-cli.js";
import { readClientConfig } from "./client-config.js";
import { loadGatewayConfig } from "./config.js";
import { resolveProcessTenant } from "./gateway.js";

/**
 * The Claude Code guard: the same policy the gateway enforces, applied to
 * every tool Claude Code itself runs.
 *
 * The gateway only sees calls to MCP servers it fronts. Claude Code also has
 * a terminal, file edits, web fetches, plugins and claude.ai connectors, none
 * of which go through it. Claude Code runs a `PreToolUse` hook before every
 * one of those, and this is what that hook asks: one call, one decision, from
 * the same `decide()`, the same approvals database and the same audit log.
 *
 * What it deliberately does *not* do is say "allow". A hook that allows skips
 * Claude Code's own permission prompts, and a guard that switched those off
 * would be loosening what the person already had. So a call policy permits
 * gets no opinion at all, and Claude Code's own rules still apply on top.
 */

/** The audit `component`, and half of the approvals scope, for everything the guard writes. */
export const GUARD_COMPONENT = "guard:claude-code";

/**
 * What a Claude Code tool is called in policy: `claude-code__Bash`,
 * `claude-code__mcp__github__create_issue`. A rule matches it like any other
 * tool (`match: "claude-code__Bash"`, `match: "claude-code__*"`).
 *
 * The hyphen is on purpose. An upstream name is lowercase letters, digits and
 * underscores only, so no tool the gateway serves can ever be called this.
 */
export const GUARD_TOOL_PREFIX = "claude-code__";

/** What the toolbox is called in Claude Code's config, unless `adopt --entry-name` said otherwise. */
export const GUARD_DEFAULT_ENTRY = "hmcp";

/**
 * How long a held call waits for a person before Claude Code is told to try
 * again. Longer than the gateway's, because a hook may take up to ten minutes
 * where an MCP client gives up after one.
 */
export const GUARD_DEFAULT_WAIT_SECONDS = 120;

/** Rule ids the guard writes that are not policy rules. */
export const GUARD_RELAY_RULE = "guard.own-toolbox";
export const GUARD_OUTCOME_RULE = "guard.outcome";
export const GUARD_ERROR_RULE = "guard.error";
/** A tool named like the toolbox's that is not one of its tools: checked, not exempt. */
export const GUARD_LOOKALIKE_RULE = "guard.lookalike-toolbox";
/** A Claude Code call that would change what the guard is, held for a person whatever policy says. */
export const GUARD_PROTECT_RULE = "guard.protect-self";

/**
 * Built-in tools whose effect is known by name. Everything else, including
 * every MCP tool, is classified by the same verb heuristic the gateway uses,
 * and a name that says nothing stays unclassified.
 *
 * Bash is a write, always. A command line can do anything, and a short list
 * of "read-only" prefixes (`ls`, `cat`, `git status`) is one `; rm -rf` away
 * from being wrong. A person who wants it to run unasked writes a rule.
 *
 * Agent (Task) is a read because it does nothing itself: every call the
 * subagent makes comes through this hook too.
 *
 * Claude Code's own session tools -- plan mode, asking the person a question,
 * its task list, reading a background job's output, loading a skill -- change
 * nothing outside the session, so they are reads. Left to the name heuristic
 * they were unclassified, and under `on_unclassified: deny` Claude Code could
 * not even leave plan mode. Stopping a background job it started is a read
 * too, for the same reason; `kill` in the name would otherwise make it a
 * delete. Scheduling work for later is a change.
 *
 * WebFetch is a read, and it can still carry data out in the address it
 * fetches. The guard does not stop that unless a rule names
 * `claude-code__WebFetch`; the README says so.
 */
const BUILT_IN: Readonly<Record<string, Effect>> = {
  Read: "read",
  Glob: "read",
  Grep: "read",
  LS: "read",
  NotebookRead: "read",
  WebSearch: "read",
  WebFetch: "read",
  TodoWrite: "read",
  ToolSearch: "read",
  BashOutput: "read",
  Agent: "read",
  Task: "read",
  AskUserQuestion: "read",
  EnterPlanMode: "read",
  ExitPlanMode: "read",
  Skill: "read",
  SlashCommand: "read",
  TaskOutput: "read",
  TaskCreate: "read",
  TaskUpdate: "read",
  TaskList: "read",
  TaskGet: "read",
  TaskStop: "read",
  KillShell: "read",
  KillBash: "read",
  LSP: "read",
  Monitor: "read",
  CronCreate: "write",
  CronDelete: "write",
  ScheduleWakeup: "write",
  Edit: "write",
  Write: "write",
  MultiEdit: "write",
  NotebookEdit: "write",
  Bash: "write"
};

/** The fields of a Claude Code hook event the guard reads. Typed structurally: Claude Code is not a dependency. */
export interface GuardHookEvent {
  readonly hook_event_name?: string;
  readonly session_id?: string;
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
  readonly tool_response?: unknown;
  /** Set on `PostToolUseFailure`: what went wrong. */
  readonly error?: unknown;
  readonly tool_use_id?: string;
  readonly agent_id?: string;
  readonly agent_type?: string;
  readonly cwd?: string;
}

/** Nothing to say (Claude Code decides as it would have), or a refusal with the words the model is shown. */
export type GuardVerdict = { readonly kind: "pass" } | { readonly kind: "deny"; readonly reason: string };

export interface GuardContext {
  readonly policy: Policy;
  readonly audit: AuditLog;
  /** The approvals database. The guard scopes it itself, to `GUARD_COMPONENT` and the tenant. */
  readonly store: ApprovalStore;
  /** What the toolbox is called in Claude Code, so its own tools are not checked twice. */
  readonly entryNames?: readonly string[];
  /** How long a held call waits for a person, in seconds. */
  readonly waitSeconds?: number;
  readonly tenantValue?: string | undefined;
  readonly now?: () => number;
  /**
   * The toolbox whose own tools are exempt, when the guard was given a
   * gateway.yaml. Absent for a bare policy.yaml: then nothing is exempt,
   * because there is no toolbox to check an entry against.
   */
  readonly toolbox?: GuardToolbox | undefined;
  /** Where Claude Code's config is read from, to see what `mcp__hmcp__…` really is. */
  readonly home?: string | undefined;
  /**
   * The MCP servers an Agent SDK program passed to `query()`. When set, these
   * are what `mcp__<entry>__…` names refer to, instead of Claude Code's files.
   */
  readonly mcpServers?: Readonly<Record<string, unknown>> | undefined;
  /** Said in every refusal for a guard that cannot work, so nobody is locked out. */
  readonly wayOut?: string | undefined;
  /** The hook process's own folder. Default: `process.cwd()`; a test names one. */
  readonly hookCwd?: string | undefined;
  /** The project Claude Code was started for. Default: `CLAUDE_PROJECT_DIR`; a test names one. */
  readonly claudeProjectDir?: string | undefined;
  /** This build's `cli.js`, the one launch of the toolbox by node that is taken as ours. Default: beside this file. */
  readonly ownCliPath?: string | undefined;
  /**
   * The guard's own files -- its gateway.yaml and policy, its approvals
   * database and its audit log -- which a Claude Code tool may not change
   * without a person saying so.
   */
  readonly ownFiles?: readonly string[] | undefined;
}

/** What the guard knows about the toolbox it was pointed at. */
export interface GuardToolbox {
  /** Its gateway.yaml, absolute. */
  readonly configPath: string;
  /** Its upstream names, which are the first half of each tool name when it namespaces. */
  readonly upstreams: readonly string[];
  readonly namespace: boolean;
}

/** A Claude Code tool, as policy sees it. */
export interface GuardTool {
  readonly tool: string;
  readonly effect: Effect | undefined;
}

/** The name and effect policy judges a Claude Code tool by. */
export function guardTool(toolName: string): GuardTool {
  const tool = `${GUARD_TOOL_PREFIX}${toolName}`;
  const known = BUILT_IN[toolName];
  if (known) return { tool, effect: known };
  // `mcp__<server>__<tool>`: the verb is in the tool's own name, after the server's.
  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice("mcp__".length);
    const cut = rest.indexOf("__");
    const own = cut === -1 ? rest : rest.slice(cut + 2);
    return { tool, effect: own ? classifyByName(own, { namespaced: false }) : undefined };
  }
  return { tool, effect: classifyByName(toolName, { namespaced: false }) };
}

/** How Claude Code writes a server's name into its tool names: anything but letters, digits, `_` and `-` becomes `_`. */
function normalizedServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** This build's own `cli.js`, which sits beside this file in `dist`: the program a local hook runs. */
function ownCliPath(): string {
  return fileURLToPath(new URL("./cli.js", import.meta.url));
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** `[("serve",)? "-c"|"--config", <absolute path that is this gateway.yaml>]`, and nothing after it. */
function servesThisConfig(rest: readonly string[], toolbox: GuardToolbox): boolean {
  const tail = rest[0] === "serve" ? rest.slice(1) : rest;
  if (tail.length !== 2) return false;
  const [flag, path] = tail as [string, string];
  if (flag !== "-c" && flag !== "--config") return false;
  // A relative path means whatever folder Claude Code was started in. Never ours.
  if (!isAbsolute(path)) return false;
  const want = realOrNull(toolbox.configPath);
  return want !== null && realOrNull(path) === want;
}

/**
 * Whether a server entry is exactly the toolbox, launched one of the two ways
 * `adopt` and the console write it, and no other:
 *
 *   - `npx -y hmcp-gateway@<version> [serve] -c <this gateway.yaml>`, with
 *     `npx` by name or by absolute path, and an exact pinned version;
 *   - `<absolute node> <this build's cli.js> [serve] -c <this gateway.yaml>`,
 *     the very file the guard's own hook runs.
 *
 * Anything that merely mentions the gateway -- a package whose name contains
 * it, a script named after it, a `cli.js` a repository ships, a relative
 * config path -- is not it.
 */
function isOurToolboxEntry(entry: unknown, toolbox: GuardToolbox, ownCli: string): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const { command, args, url, type } = entry as { command?: unknown; args?: unknown; url?: unknown; type?: unknown };
  if (url !== undefined || (type !== undefined && type !== "stdio")) return false;
  if (typeof command !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string")) return false;
  const words = args as string[];

  if (command === "npx" || (isAbsolute(command) && /^npx(\.cmd)?$/.test(basename(command)))) {
    const pinned = /^hmcp-gateway@(.+)$/.exec(words[1] ?? "");
    return words[0] === "-y" && pinned !== null && SEMVER.test(pinned[1]!) && servesThisConfig(words.slice(2), toolbox);
  }
  if (isAbsolute(command) && /^node(\.exe)?$/i.test(basename(command))) {
    const cli = words[0];
    const want = realOrNull(ownCli);
    return (
      cli !== undefined && isAbsolute(cli) && want !== null && realOrNull(cli) === want && servesThisConfig(words.slice(1), toolbox)
    );
  }
  return false;
}

/** Every folder from `cwd` up to the root, nearest first: where a `.mcp.json` or a per-project entry may live. */
function ancestors(cwd: string): string[] {
  const out: string[] = [];
  for (let at = resolve(cwd); ; at = dirname(at)) {
    out.push(at);
    if (dirname(at) === at) return out;
  }
}

/**
 * Every folder a project defining servers for this session could be in.
 *
 * Not only where Claude Code is now (`event.cwd`): it can `cd` out of the
 * project, into a folder added with `--add-dir`, and a project's `.mcp.json`
 * would then no longer be above it. So also the project Claude Code was
 * started for (`CLAUDE_PROJECT_DIR`, which it sets for hooks) and the hook
 * process's own folder, each with every folder above it, and each both as
 * written and through its links -- `~/.claude.json` keys a project by
 * whichever spelling Claude Code used.
 */
function projectFolders(event: GuardHookEvent, ctx: GuardContext): string[] {
  const roots = [
    event.cwd,
    ctx.claudeProjectDir !== undefined ? ctx.claudeProjectDir : process.env["CLAUDE_PROJECT_DIR"],
    ctx.hookCwd ?? process.cwd()
  ].filter((r): r is string => typeof r === "string" && r !== "");
  const out = new Set<string>();
  for (const root of roots) {
    for (const dir of ancestors(root)) out.add(dir);
    for (const dir of ancestors(realish(root))) out.add(dir);
  }
  return [...out];
}

type OwnToolbox ={ readonly kind: "own" } | { readonly kind: "lookalike"; readonly why: string } | { readonly kind: "other" };

/**
 * Whether a tool is one the toolbox itself serves, and so already decided by
 * the gateway.
 *
 * A name is not enough: any server can be called `hmcp`, and a project's
 * `.mcp.json` is written by whoever wrote the project. So the exemption needs
 * three things, and anything less is a "lookalike" whose calls are checked
 * like any other tool's:
 *
 *   - the name has the toolbox's exact shape, `mcp__<entry>__<upstream>__<tool>`
 *     for one of this gateway's own upstreams (or `mcp__<entry>__<tool>`, with
 *     no further `__`, when it does not namespace);
 *   - the `<entry>` server is in the user's own config (`~/.claude.json`
 *     `mcpServers`, where `adopt` and the console put it) and is exactly the
 *     toolbox (`isOurToolboxEntry`);
 *   - no project defines `<entry>` at all -- not a `.mcp.json` in this folder
 *     or any folder above it, nor `projects[<folder>]` in `~/.claude.json` --
 *     whatever it says, because a project's files are whoever wrote the
 *     project's to write, and a copy of the real entry is still theirs;
 *   - no other server's name could produce the same prefix.
 *
 * Config that cannot be read exempts nothing.
 */
function ownToolbox(name: string, event: GuardHookEvent, ctx: GuardContext): OwnToolbox {
  const entry = (ctx.entryNames ?? [GUARD_DEFAULT_ENTRY]).find((e) => name.startsWith(`mcp__${e}__`));
  if (entry === undefined) return { kind: "other" };
  const lookalike = (why: string): OwnToolbox => ({ kind: "lookalike", why });
  const toolbox = ctx.toolbox;
  if (!toolbox) return lookalike("the guard was given a policy, not a toolbox, so it has no toolbox's tools to recognise");

  const rest = name.slice(`mcp__${entry}__`.length);
  const shaped = toolbox.namespace
    ? toolbox.upstreams.some((u) => rest.startsWith(`${u}__`) && rest.length > u.length + 2)
    : rest.length > 0 && !rest.includes("__");
  if (!shaped) return lookalike(`"${name}" is not the name of one of this toolbox's tools`);

  // [where the servers were read from, the servers, whether this place may hold the toolbox]
  const sources: [string, Record<string, unknown>, boolean][] = [];
  try {
    if (ctx.mcpServers) {
      // An Agent SDK program's own `query({ mcpServers })`: the program's to define, like the user's config.
      sources.push(["the Agent SDK's mcpServers", { ...ctx.mcpServers }, true]);
    } else {
      const home = ctx.home ?? homedir();
      const user = readClientConfig("user", { home, cwd: event.cwd ?? ctx.hookCwd ?? process.cwd() });
      sources.push([`${user.target.path} (mcpServers)`, user.servers, true]);
      const projects = (user.raw["projects"] ?? {}) as Record<string, { mcpServers?: unknown } | undefined>;
      for (const dir of projectFolders(event, ctx)) {
        const local = projects[dir]?.mcpServers;
        if (local !== undefined) {
          if (typeof local !== "object" || local === null) throw new Error(`projects[${dir}].mcpServers is not an object`);
          sources.push([`${user.target.path} (projects[${dir}])`, local as Record<string, unknown>, false]);
        }
        const project = readClientConfig("project", { home, cwd: dir });
        if (project.exists) sources.push([project.target.path, project.servers, false]);
      }
    }
  } catch (err) {
    return lookalike(`Claude Code's config could not be read (${(err as Error).message}), so the toolbox could not be confirmed`);
  }

  const ownCli = ctx.ownCliPath ?? ownCliPath();
  let found = false;
  for (const [where, servers, mayHoldToolbox] of sources) {
    for (const [serverName, def] of Object.entries(servers)) {
      if (serverName === entry) {
        if (!mayHoldToolbox) {
          return lookalike(`a project defines a "${entry}" server (${where}), so no "${entry}" tool is taken as the toolbox's own`);
        }
        if (!isOurToolboxEntry(def, toolbox, ownCli)) {
          return lookalike(`the "${entry}" server in ${where} is not exactly this toolbox, so its tools are checked like any other`);
        }
        found = true;
      } else if (normalizedServerName(serverName).startsWith(`${entry}__`) || normalizedServerName(serverName) === entry) {
        return lookalike(`the server "${serverName}" in ${where} makes tool names that look like this toolbox's`);
      }
    }
  }
  return found ? { kind: "own" } : lookalike(`no "${entry}" server in Claude Code's config runs this toolbox`);
}

/** One line, capped: the session id is Claude Code's, and it ends up in prose in the console. */
function flat(text: string | undefined, max = 128): string | undefined {
  if (text === undefined) return undefined;
  // eslint-disable-next-line no-control-regex
  const one = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (one.length === 0) return undefined;
  return one.length > max ? one.slice(0, max) : one;
}

/** Who a record says made the call: Claude Code, or one of its subagents. */
function actorOf(event: GuardHookEvent): string {
  const sub = flat(event.agent_type ?? (event.agent_id ? "subagent" : undefined), 64);
  return sub ? `claude-code:${sub}` : "claude-code";
}

function toolNameOf(event: GuardHookEvent): string {
  const name = event.tool_name;
  if (typeof name !== "string" || name.length === 0 || name.length > 256) {
    throw new Error("the hook event did not name the tool being called");
  }
  return name;
}

function argsOf(event: GuardHookEvent): Record<string, unknown> {
  const input = event.tool_input ?? {};
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("the hook event's tool_input is not an object");
  }
  return input as Record<string, unknown>;
}

/**
 * A path as the filesystem will see it, whether or not it exists yet: the
 * nearest folder that does exist is resolved through its links, and the rest
 * is put back on. So `/var/…` and `/private/var/…`, or a link into `~/.hmcp`,
 * compare equal to what they point at.
 */
function realish(path: string): string {
  const missing: string[] = [];
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) {
    missing.unshift(basename(at));
    at = dirname(at);
  }
  return join(realOrNull(at) ?? at, ...missing);
}

function isUnder(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The tools that write a file, and where each says which file. */
const FILE_WRITERS: Readonly<Record<string, readonly string[]>> = {
  Edit: ["file_path"],
  Write: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path", "file_path"]
};

/**
 * Why this call would change the guard itself, or null.
 *
 * The guard is a hook in Claude Code's settings, pointed at a config and
 * writing to a database and a log. A model that can edit any of those, or run
 * a command that does, can switch the guard off -- with a call policy may well
 * allow, since editing files is what Claude Code is for. So these calls are
 * held for a person before policy is asked, in observe mode too, the way the
 * kill switch is applied in both modes:
 *
 *   - Claude Code's settings (`.claude/settings.json`, `settings.local.json`,
 *     `managed-settings.json`) wherever they are, and `~/.claude.json`;
 *   - the guard's gateway.yaml and policy, its approvals database and audit
 *     log, and everything under `~/.hmcp`;
 *   - a terminal command that names any of those, or runs `guard uninstall`.
 *
 * The command check is a mention, not a parse: a command line can reach a
 * file a hundred ways, and the honest promise is only that the plain ones ask.
 */
function protectSelf(name: string, args: Record<string, unknown>, event: GuardHookEvent, ctx: GuardContext): string | null {
  const home = ctx.home ?? homedir();
  const cwd = event.cwd ?? process.cwd();
  const hmcpDir = realish(join(home, ".hmcp"));
  const own = (ctx.ownFiles ?? []).map(realish);

  const fields = FILE_WRITERS[name];
  if (fields) {
    for (const field of fields) {
      const raw = args[field];
      if (typeof raw !== "string" || raw === "") continue;
      const path = realish(resolve(cwd, raw.startsWith("~/") ? join(home, raw.slice(2)) : raw));
      const file = basename(path);
      const what =
        basename(dirname(path)) === ".claude" && /^settings(\.local)?\.json$/.test(file)
          ? "Claude Code's settings"
          : file === "managed-settings.json"
            ? "Claude Code's managed settings"
            : file === ".claude.json"
              ? "Claude Code's config"
              : isUnder(path, hmcpDir)
                ? "hardened-mcp's own files"
                : own.some((f) => path === f || path.startsWith(`${f}-`))
                  ? "the guard's own config, database or log"
                  : null;
      if (what) return `this would change ${what} (${path}), which can switch the guard off, so a person has to approve it`;
    }
    return null;
  }

  if (name === "Bash") {
    const command = typeof args["command"] === "string" ? args["command"] : "";
    if (/\bguard\s+uninstall\b/.test(command)) return "this command would switch the guard off, so a person has to approve it";
    /*
     * Claude Code's own folder, named as a whole path segment: `~/.claude`,
     * `$HOME/.claude/…`, `cd .claude`. Not `.clauderc`, and not a word that
     * merely ends in it.
     */
    const claudeDir = /(?:^|[\s/'"`=:;(|&<>])\.claude(?=$|[\s/'"`;|&)<>])/;
    if (claudeDir.test(command)) {
      return "this command names Claude Code's .claude folder, which holds the guard's hooks, so a person has to approve it";
    }
    const mentions = [".claude/settings", `.claude${sep}settings`, ".claude.json", "managed-settings"];
    for (const file of ctx.ownFiles ?? []) {
      mentions.push(file, realish(file));
      if (isUnder(file, home)) mentions.push(`~/${relative(home, file)}`);
      // Named bare, from its own folder.
      if (realish(cwd) === realish(dirname(file))) mentions.push(basename(file));
    }
    const hit = mentions.find((m) => m !== "" && command.includes(m));
    if (hit) return `this command names ${hit}, which can switch the guard off, so a person has to approve it`;

    /*
     * The person's own hmcp folder, and only that: `~/.hmcp`, `$HOME/.hmcp`,
     * or its absolute path, ending there or at a `/`. A project's
     * `packages/web/.hmcp/backups` or a `~/.hmcprc` is somebody else's file.
     */
    const ends = "(?=$|[\\s/'\"`;|&)<>])";
    const hmcp = [
      "~/\\.hmcp",
      "\\$HOME/\\.hmcp",
      "\\$\\{HOME\\}/\\.hmcp",
      escapeRegExp(join(home, ".hmcp")),
      escapeRegExp(realish(join(home, ".hmcp")))
    ];
    if (new RegExp(`(?:${hmcp.join("|")})${ends}`).test(command)) {
      return "this command names hardened-mcp's own folder (~/.hmcp), which can switch the guard off, so a person has to approve it";
    }
  }
  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * What the model is told when the guard itself could not decide.
 *
 * A guard that cannot work refuses every call, including the terminal and the
 * file edits someone would use to fix it from inside Claude Code. So the
 * refusal always carries the way out, for the person to do by hand.
 */
export function guardFailureReason(err: unknown, wayOut?: string): string {
  return (
    `hardened-mcp could not check this call (${(err as Error)?.message ?? String(err)}), so it was blocked ` +
    `rather than let through unchecked. Tell the person their toolbox's Claude Code guard needs a look. ` +
    (wayOut ?? guardWayOut({}))
  );
}

/**
 * How to switch the guard off from outside Claude Code, in words for a person.
 *
 * The command is the one that runs this guard (a published version, or this
 * build on disk), so it works whichever the hook was installed with.
 */
export function guardWayOut(where: { scope?: string | undefined; projectDir?: string | undefined; home?: string | undefined }): string {
  const launch = clientCommand({});
  const cli = [launch.command, ...launch.args].join(" ");
  const home = where.home ?? homedir();
  if (where.scope === "user" || (where.scope === "project" && where.projectDir)) {
    const settings =
      where.scope === "user"
        ? join(home, ".claude", "settings.json")
        : join(where.projectDir!, ".claude", "settings.local.json");
    const flags = where.scope === "user" ? "--scope user" : `--scope project --project-dir ${where.projectDir}`;
    return (
      `To turn the guard off, run \`${cli} guard uninstall ${flags}\` in a terminal, or delete the hmcp-gateway ` +
      `guard entries under "hooks" in ${settings}.`
    );
  }
  return (
    `To turn the guard off, run \`${cli} guard uninstall\` in a terminal (with \`--scope project --project-dir <folder>\` ` +
    `for a project), or delete the hmcp-gateway guard entries under "hooks" in your Claude Code settings.`
  );
}

/**
 * Decides one `PreToolUse` event.
 *
 * Mirrors `enforceCall` in core, step for step, with one difference: the call
 * is not run here. A permitted call is recorded as `relayed` and handed back
 * to Claude Code, and the `PostToolUse` hook records what became of it.
 *
 * Fails closed: anything that throws is a refusal, never a pass.
 */
export async function guardDecision(
  event: GuardHookEvent,
  ctx: GuardContext,
  /** Aborted when whoever runs the hook gives up on it (the Agent SDK's timeout): the wait stops, and it is a refusal. */
  signal?: AbortSignal
): Promise<GuardVerdict> {
  const started = Date.now();
  let toolForRecord = "(unknown)";
  try {
    const { policy, audit } = ctx;
    const name = toolNameOf(event);
    const args = argsOf(event);
    const actor = actorOf(event);
    const session = flat(event.session_id) ?? "unknown";
    const { args_hash, args_redacted } = audit.prepareArgs(args);
    const tenant = ctx.tenantValue ?? NO_TENANT;
    const base = { args_hash, args_redacted, tenant: ctx.tenantValue ?? null, actor, session };

    /*
     * The toolbox's own tools have already been decided by the gateway, and
     * checking them here as well would ask a person twice about one call.
     * Recorded, so the log still says the guard saw it. A name that only
     * looks like the toolbox's is checked below, and noted beside the
     * decision (see `record`).
     */
    const own = ownToolbox(name, event, ctx);
    if (own.kind === "own") {
      toolForRecord = `${GUARD_TOOL_PREFIX}${name}`;
      audit.append({
        ...base,
        tool: toolForRecord,
        effect: null,
        decision: "allow",
        rule_id: GUARD_RELAY_RULE,
        reason: "one of the toolbox's own tools: the toolbox decides it, so the guard lets it through unchecked",
        outcome: "relayed",
        duration_ms: Date.now() - started
      });
      return { kind: "pass" };
    }

    const mapped = guardTool(name);
    toolForRecord = mapped.tool;
    const scope: Scope = { component: GUARD_COMPONENT, tenant };
    const scoped = ctx.store.scoped(scope);
    const switchedOff = scoped.toolExposure(mapped.tool);

    let decision: Decision = decide({
      tool: mapped.tool,
      effect: mapped.effect,
      args,
      policy,
      tenant: policy.tenant ? { expected: ctx.tenantValue } : undefined,
      ...(switchedOff ? { disabled: true, disabledReason: exposureDeniedReason(switchedOff) } : {})
    });

    /*
     * A call that would change the guard itself waits for a person, whatever
     * policy said -- unless policy refuses it outright, which is stricter. In
     * observe mode a refusal is not applied, so there the hold is.
     */
    const protect = protectSelf(name, args, event, ctx);
    const refusedAnyway =
      decision.kind === "deny" && (decision.ruleId === EXPOSURE_RULE || policy.enforcement !== "observe");
    if (protect && !refusedAnyway) {
      decision = { kind: "approve", effect: decision.effect ?? mapped.effect ?? "write", ruleId: GUARD_PROTECT_RULE, reason: protect };
    }

    /*
     * One record per decision. For a name that only looks like the toolbox's,
     * a note goes beside it saying why it was not exempt: recorded as relayed
     * with the decision that was made, so it is not a second refusal in the
     * log -- or, for an allowed call, a refusal at all.
     */
    const record = (entry: Omit<AuditEntry, "tool" | "effect">) => {
      if (own.kind === "lookalike") {
        audit.append({
          ...base,
          tool: mapped.tool,
          effect: decision.effect,
          decision: entry.decision,
          rule_id: GUARD_LOOKALIKE_RULE,
          reason: `not exempt as the toolbox's own tool: ${own.why}`,
          outcome: "relayed",
          duration_ms: Date.now() - started
        });
      }
      return audit.append({ ...base, tool: mapped.tool, effect: decision.effect, duration_ms: Date.now() - started, ...entry });
    };

    /*
     * Observe mode, exactly as the gateway reads it: recorded, not applied --
     * except the kill switch, and the hold on a call that would switch the
     * guard off.
     */
    const observing =
      policy.enforcement === "observe" && decision.ruleId !== EXPOSURE_RULE && decision.ruleId !== GUARD_PROTECT_RULE;

    if (!observing && decision.kind === "deny") {
      record({ decision: "deny", rule_id: decision.ruleId, reason: decision.reason, outcome: "denied" });
      return {
        kind: "deny",
        reason:
          `Refused by policy (${decision.ruleId}): ${decision.agentReason ?? decision.reason}. ` +
          `The person's protection settings in hardened-mcp block this, so it cannot be approved; trying again ` +
          `will not help. Tell them it was blocked.`
      };
    }

    let approvalId: string | null = null;
    let grantId: string | null = null;
    if (!observing && decision.kind === "approve") {
      /*
       * The approvals machinery the gateway uses, unchanged: the request is
       * bound to the tool and its exact arguments, parked once in the
       * database the console reads, and released only for that binding.
       * There is no host to prompt from a hook, so it is always the
       * out-of-band ("cli") path -- unless approvals are switched off, which
       * stays a refusal.
       */
      /*
       * The broker parks the request and returns at once (`wait_seconds: 0`);
       * the waiting happens here, so it can stop the moment the hook's caller
       * gives up. The broker's own wait could not be interrupted, and a wait
       * that outlived the hook would go on to spend an approval given after
       * the call had already been refused -- leaving the retry it was meant
       * for to ask again.
       */
      const now = ctx.now ?? Date.now;
      const broker = new ApprovalBroker({
        config: { ...policy.approvals, mode: policy.approvals.mode === "deny" ? "deny" : "cli", wait_seconds: 0 },
        store: scoped,
        redactKeys: policy.audit.redact,
        now
      });
      const request = {
        tool: mapped.tool,
        effect: decision.effect,
        args,
        reason: decision.reason,
        actor,
        session,
        target: `Claude Code → ${name}`,
        ruleId: decision.ruleId,
        policyDigest: policyDigest(policy),
        ...(decision.violations ? { violations: decision.violations } : {}),
        ...(decision.heldArgs ? { heldArgs: decision.heldArgs } : {})
      };
      let outcome = await broker.request(request);
      if (!outcome.granted && outcome.parked && outcome.approvalId) {
        const deadline = now() + (ctx.waitSeconds ?? GUARD_DEFAULT_WAIT_SECONDS) * 1000;
        const decided = await waitForDecision(scoped, outcome.approvalId, deadline, now, signal);
        // Asked again, so the broker spends the approval (or reports the "no") exactly as it would on a retry.
        if (decided && !signal?.aborted) outcome = await broker.request(request);
      }
      if (!outcome.granted) {
        record({
          decision: "approve",
          rule_id: decision.ruleId,
          reason: decision.violations?.length ? `${outcome.reason} — ${decision.reason}` : outcome.reason,
          outcome: outcome.refusedByPerson ? "denied" : "pending-approval",
          approval_id: outcome.approvalId
        });
        return {
          kind: "deny",
          reason: [
            outcome.refusedByPerson
              ? `Refused by the person: ${outcome.reason}`
              : `Approval required (${decision.ruleId}): ${outcome.reason}`,
            outcome.instructions
          ]
            .filter(Boolean)
            .join("\n\n")
        };
      }
      approvalId = outcome.approvalId;
      grantId = outcome.via === "standing" ? (outcome.grantId ?? null) : null;
    }

    /*
     * Permitted. As in `enforceCall`: if policy says a call must not run
     * unrecorded, check the record can be written before handing it on.
     * Throwing here is a refusal, by the catch below.
     */
    if (policy.audit.enabled && policy.audit.on_failure === "refuse") audit.assertWritable();

    record({
      ...(observing ? { observe: true } : {}),
      decision: decision.kind,
      rule_id: grantId ? "standing_grant.use" : decision.ruleId,
      reason: grantId ? `released by standing grant ${grantId} without asking a human: ${decision.reason}` : decision.reason,
      outcome: "relayed",
      approval_id: approvalId,
      grant_id: grantId
    });
    return { kind: "pass" };
  } catch (err) {
    try {
      ctx.audit.append({
        tool: toolForRecord,
        decision: "deny",
        rule_id: GUARD_ERROR_RULE,
        reason: ctx.audit.prepareText(`the guard could not decide this call: ${(err as Error)?.message ?? String(err)}`),
        outcome: "error",
        actor: actorOf(event),
        session: flat(event.session_id) ?? "unknown",
        duration_ms: Date.now() - started
      });
    } catch {
      /* the refusal below stands whether or not it could be written down */
    }
    return { kind: "deny", reason: guardFailureReason(err, ctx.wayOut) };
  }
}

const WAIT_POLL_MS = 250;

/**
 * Polls one parked request until a person decides it, the deadline passes, or
 * `signal` aborts. Returns whether it was decided; never consumes anything.
 */
async function waitForDecision(
  scoped: ScopedApprovals,
  id: string,
  deadline: number,
  now: () => number,
  signal: AbortSignal | undefined
): Promise<boolean> {
  for (;;) {
    if (signal?.aborted) return false;
    const state = scoped.get(id)?.state;
    if (state === "granted" || state === "used" || state === "denied") return true;
    if (state !== "pending") return false;
    const left = deadline - now();
    if (left <= 0) return false;
    await new Promise<void>((done) => {
      const timer = setTimeout(finish, Math.min(WAIT_POLL_MS, left));
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        done();
      }
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
}

/**
 * Records what became of a call Claude Code ran (`PostToolUse`).
 *
 * The result itself is not kept: it is whatever a file or a command printed.
 * It is scanned, the way the gateway scans an upstream's results, and only
 * what was found is written down. Never throws: the call has already happened,
 * and there is nothing left to refuse.
 */
export function guardOutcome(event: GuardHookEvent, ctx: Pick<GuardContext, "policy" | "audit" | "tenantValue">): void {
  try {
    const name = toolNameOf(event);
    const args = argsOf(event);
    const { args_hash, args_redacted } = ctx.audit.prepareArgs(args);
    const mapped = guardTool(name);
    const response = event.tool_response;
    const failed =
      event.hook_event_name === "PostToolUseFailure" ||
      (typeof response === "object" &&
        response !== null &&
        ((response as { is_error?: unknown }).is_error === true || (response as { success?: unknown }).success === false)) ||
      toolErrorText(response) !== null;

    const results = ctx.policy.results;
    const scan = results.on_injection === "allow" && results.on_secret === "allow" ? null : scanResult(response);
    const found =
      scan && !scan.clean
        ? [
            ...(scan.injection.length > 0 ? [`instructions (${[...new Set(scan.injection.map((h) => h.patternId))].join(", ")})`] : []),
            ...(scan.secrets.length > 0 ? [`secrets (${scan.secrets.map((s) => s.id).join(", ")})`] : [])
          ].join(" and ")
        : null;

    ctx.audit.append({
      tool: mapped.tool,
      effect: mapped.effect ?? null,
      decision: "allow",
      rule_id: GUARD_OUTCOME_RULE,
      reason:
        `Claude Code reported that ${name} ${failed ? "failed" : "finished"}` +
        (found ? `; what it returned contains ${found}, recorded and passed on` : ""),
      outcome: failed ? "error" : "completed",
      // `PostToolUseFailure` says what went wrong in `error`; redacted, and cut short like an upstream's.
      ...(typeof event.error === "string" && event.error
        ? { error: ctx.audit.prepareText(event.error.length > 500 ? `${event.error.slice(0, 500)}…` : event.error, args) }
        : {}),
      args_hash,
      args_redacted,
      tenant: ctx.tenantValue ?? null,
      actor: actorOf(event),
      session: flat(event.session_id) ?? "unknown"
    });
  } catch (err) {
    process.stderr.write(`[hmcp guard] could not record the outcome: ${(err as Error)?.message ?? String(err)}\n`);
  }
}

/** A hook's answer, in the shape Claude Code and the Agent SDK both read. */
export interface GuardHookOutput {
  readonly hookSpecificOutput?: {
    readonly hookEventName: "PreToolUse";
    readonly permissionDecision: "deny";
    readonly permissionDecisionReason: string;
  };
}

/** The hook's answer, in Claude Code's shape. `{}` is no opinion. */
export function hookOutput(verdict: GuardVerdict): GuardHookOutput {
  if (verdict.kind === "pass") return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: verdict.reason
    }
  };
}

export interface OpenedGuard {
  readonly policy: Policy;
  readonly base: string;
  readonly context: (options?: {
    waitSeconds?: number;
    entryNames?: readonly string[];
    session?: string;
    home?: string;
    mcpServers?: Readonly<Record<string, unknown>>;
    wayOut?: string;
    ownCliPath?: string;
    hookCwd?: string;
    claudeProjectDir?: string;
  }) => GuardContext;
  readonly close: () => void;
}

/**
 * Opens the policy, the approvals database and the audit log a guard uses.
 *
 * `configPath` is a toolbox's gateway.yaml or a policy.yaml on its own. Every
 * relative path inside it means "beside this file", as it does for the
 * gateway (see `openGateway`), so the guard and the toolbox share one log
 * and one database and the console shows both.
 */
export function openGuard(configPath: string): OpenedGuard {
  const full = expandPath(configPath);
  const base = dirname(full);
  const raw = parseYaml(readFileSync(full, "utf8")) as unknown;
  const isGateway = typeof raw === "object" && raw !== null && "upstreams" in raw;
  const gateway = isGateway ? loadGatewayConfig(full, { typed: true }) : undefined;
  const policy = gateway ? gateway.policy : parsePolicy(raw, full);
  const toolbox: GuardToolbox | undefined = gateway
    ? { configPath: full, upstreams: gateway.config.upstreams.map((u) => u.name), namespace: gateway.config.namespace }
    : undefined;
  const tenantValue = resolveProcessTenant(policy);
  const store = new ApprovalStore(policy.approvals.store_path, base);
  // What a Claude Code tool may not change unasked (see `protectSelf`).
  const ownFiles = [
    full,
    ...(gateway && typeof gateway.config.policy === "string" ? [expandPath(gateway.config.policy, base)] : []),
    store.path,
    expandPath(policy.audit.path, base)
  ];
  return {
    policy,
    base,
    context: (options = {}) => ({
      policy,
      store,
      tenantValue,
      toolbox,
      ownFiles,
      ...(options.ownCliPath !== undefined ? { ownCliPath: options.ownCliPath } : {}),
      ...(options.hookCwd !== undefined ? { hookCwd: options.hookCwd } : {}),
      ...(options.claudeProjectDir !== undefined ? { claudeProjectDir: options.claudeProjectDir } : {}),
      ...(options.home !== undefined ? { home: options.home } : {}),
      ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
      ...(options.wayOut !== undefined ? { wayOut: options.wayOut } : {}),
      audit: new AuditLog({
        config: policy.audit,
        component: GUARD_COMPONENT,
        actor: "claude-code",
        ...(options.session ? { session: options.session } : {}),
        cwd: base
      }),
      ...(options.waitSeconds !== undefined ? { waitSeconds: options.waitSeconds } : {}),
      ...(options.entryNames ? { entryNames: options.entryNames } : {})
    }),
    close: () => store.close()
  };
}

/** What `policy.approvals.wait_seconds` says, or the guard's own default when it says nothing. */
export function guardWaitSeconds(policy: Policy): number {
  return policy.approvals.wait_seconds > 0 ? policy.approvals.wait_seconds : GUARD_DEFAULT_WAIT_SECONDS;
}

/* ------------------------------------------------------------------ the hook command */

export interface GuardHookRun {
  /** What Claude Code is to read on stdout: a decision as JSON, or nothing for no opinion. */
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/**
 * One run of `hmcp-gateway guard`: the hook event in, Claude Code's answer out.
 *
 * Before a call (`pre`), every way this can go wrong -- no config, a config
 * that does not load, input that is not a hook event -- is answered with a
 * refusal, exit 0, so Claude Code reads it as one. After a call (`post`)
 * nothing is left to refuse, so a failure is only reported on stderr.
 */
export async function runGuardHook(options: {
  readonly config?: string | undefined;
  readonly event?: string | undefined;
  readonly waitSeconds?: string | number | undefined;
  readonly entryNames?: readonly string[] | undefined;
  /** Which settings file installed this hook (`--scope`), so a refusal can say how to take it out. */
  readonly scope?: string | undefined;
  readonly projectDir?: string | undefined;
  /** Where Claude Code's config lives. The CLI passes the real home folder; a test passes its own. */
  readonly home?: string | undefined;
  readonly input: string;
}): Promise<GuardHookRun> {
  const post = options.event === "post";
  const wayOut = guardWayOut({ scope: options.scope, projectDir: options.projectDir, home: options.home });
  const refuse = (err: unknown): GuardHookRun => ({
    stdout: `${JSON.stringify(hookOutput({ kind: "deny", reason: guardFailureReason(err, wayOut) }))}\n`,
    stderr: `[hmcp guard] ${(err as Error)?.message ?? String(err)}\n`,
    exitCode: 0
  });

  let opened: OpenedGuard | undefined;
  try {
    if (options.event !== undefined && options.event !== "pre" && options.event !== "post") {
      throw new Error(`--event must be pre or post, not ${JSON.stringify(options.event)}`);
    }
    if (!options.config) throw new Error("no --config was given, so there is no policy to check against");
    let event: GuardHookEvent;
    try {
      event = JSON.parse(options.input) as GuardHookEvent;
    } catch {
      throw new Error("what Claude Code sent was not JSON");
    }
    if (typeof event !== "object" || event === null || Array.isArray(event)) {
      throw new Error("what Claude Code sent was not a hook event");
    }
    const expected = post ? ["PostToolUse", "PostToolUseFailure"] : ["PreToolUse"];
    if (event.hook_event_name !== undefined && !expected.includes(event.hook_event_name)) {
      throw new Error(`this hook is for ${expected[0]}, and was run for ${String(event.hook_event_name)}`);
    }
    const wait = options.waitSeconds === undefined ? undefined : Number(options.waitSeconds);
    if (wait !== undefined && (!Number.isInteger(wait) || wait < 0)) {
      throw new Error(`--wait must be a whole number of seconds, not ${JSON.stringify(options.waitSeconds)}`);
    }

    opened = openGuard(options.config);
    const ctx = opened.context({
      waitSeconds: wait ?? guardWaitSeconds(opened.policy),
      wayOut,
      ...(options.home !== undefined ? { home: options.home } : {}),
      ...(options.entryNames && options.entryNames.length > 0 ? { entryNames: options.entryNames } : {})
    });
    if (post) {
      guardOutcome(event, ctx);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    const verdict = await guardDecision(event, ctx);
    return { stdout: verdict.kind === "pass" ? "" : `${JSON.stringify(hookOutput(verdict))}\n`, stderr: "", exitCode: 0 };
  } catch (err) {
    if (post) return { stdout: "", stderr: `[hmcp guard] ${(err as Error)?.message ?? String(err)}\n`, exitCode: 0 };
    return refuse(err);
  } finally {
    try {
      opened?.close();
    } catch {
      /* closing a database is not a reason to change the answer */
    }
  }
}

/* ------------------------------------------------------------------ Agent SDK */

/** A hook callback in the Claude Agent SDK's shape, typed structurally. */
export type GuardHookCallback = (
  input: GuardHookEvent,
  toolUseId: string | undefined,
  options: { signal?: AbortSignal }
) => Promise<GuardHookOutput>;

/** One SDK matcher. `timeout` is in seconds; `onFailure: "block"` makes a hook that throws stop the call. */
export interface GuardHookMatcher {
  readonly hooks: GuardHookCallback[];
  readonly timeout: number;
  readonly onFailure: "block";
}

export interface GuardHooks {
  readonly PreToolUse: GuardHookMatcher[];
  readonly PostToolUse: GuardHookMatcher[];
  readonly PostToolUseFailure: GuardHookMatcher[];
}

/** How much longer than the wait a hook is given, so the guard answers before the SDK gives up on it. */
export const GUARD_TIMEOUT_MARGIN_SECONDS = 30;

/**
 * The guard as Agent SDK hooks, for an agent a company runs itself:
 *
 *   query({ prompt, options: { hooks: hmcpGuardHooks({ config: "gateway.yaml" }) } })
 *
 * The same `guardDecision` the Claude Code hook runs, in-process. The SDK runs
 * hooks even under `bypassPermissions`, which is what makes this the one place
 * every tool call passes through.
 *
 * Each matcher carries its own `timeout`, always longer than the wait, so the
 * guard is the one that answers a held call -- and `onFailure: "block"`, so a
 * callback that throws stops the call rather than letting it through. If the
 * SDK gives up anyway and aborts the signal, the wait stops at once and the
 * answer is a refusal; an approval given after that is left for the retry.
 *
 * `mcpServers` is what the program passes to `query()`: the guard reads it to
 * tell the toolbox's own tools from a server that only shares its name. Without
 * it, Claude Code's config files are read instead.
 */
export function hmcpGuardHooks(options: {
  readonly config: string;
  readonly waitSeconds?: number;
  readonly entryNames?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  /** Where Claude Code's config is read from, when `mcpServers` is not given. Default: the home folder. */
  readonly home?: string;
}): GuardHooks {
  const opened = openGuard(options.config);
  const waitSeconds = options.waitSeconds ?? guardWaitSeconds(opened.policy);
  const ctx = opened.context({
    waitSeconds,
    ...(options.entryNames ? { entryNames: options.entryNames } : {}),
    ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    ...(options.home !== undefined ? { home: options.home } : {})
  });
  const pre: GuardHookCallback = async (input, _id, { signal } = {}) => {
    const verdict = await guardDecision(input, ctx, signal);
    // Given up on while waiting: whatever the wait ended with, the call does not run.
    if (signal?.aborted && verdict.kind === "pass") {
      return hookOutput({ kind: "deny", reason: "the approval wait was cut short, so this call was not run. Try it again." });
    }
    return hookOutput(verdict);
  };
  const post: GuardHookCallback = async (input) => {
    guardOutcome(input, ctx);
    return {};
  };
  const matcher = (hook: GuardHookCallback): GuardHookMatcher => ({
    hooks: [hook],
    timeout: waitSeconds + GUARD_TIMEOUT_MARGIN_SECONDS,
    onFailure: "block"
  });
  return { PreToolUse: [matcher(pre)], PostToolUse: [matcher(post)], PostToolUseFailure: [matcher(post)] };
}
