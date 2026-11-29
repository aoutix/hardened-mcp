import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { TomlError } from "smol-toml";
import { canonicalJson } from "hmcp-core";
import { editTomlServers, parseToml, sameToml, TomlEditError, tomlEditProblem } from "./toml-edit.js";

/**
 * Claude Code's own MCP server configuration: finding it, reading it, and
 * putting it back.
 *
 * This is the one file in the gateway that touches a config another program
 * owns, and that ownership drives two departures from how every other schema
 * here is written.
 *
 * The schemas are loose rather than `.strict()`. The gateway's own config is
 * strict because the gateway defines it, and an unknown key there is a typo
 * worth refusing. This format belongs to Claude Code, which adds fields
 * between releases; a strict parse would make `adopt` refuse a config that is
 * perfectly good and merely newer than this build.
 *
 * And entries are validated one at a time rather than as a whole file, so a
 * single malformed entry costs itself and not every sibling. That is the same
 * reasoning as `dropUnknownKinds` in core's registry: a config shared between
 * versions must not let one bad row hide the rest.
 */

/** A server Claude Code starts as a child process. */
export const ClaudeStdioServerSchema = z.looseObject({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({})
});

/** A server Claude Code reaches over the network. */
export const ClaudeRemoteServerSchema = z.looseObject({
  type: z.enum(["http", "sse"]),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({})
});

export type ClaudeStdioServer = z.infer<typeof ClaudeStdioServerSchema>;
export type ClaudeRemoteServer = z.infer<typeof ClaudeRemoteServerSchema>;
export type ClaudeServer = ClaudeStdioServer | ClaudeRemoteServer;

export function isRemote(server: ClaudeServer): server is ClaudeRemoteServer {
  return server.type === "http" || server.type === "sse";
}

/**
 * The transport a remote entry with no `type` means. Cursor and Windsurf
 * write `{"url": ...}` (Windsurf: `serverUrl`) and decide by trying; the old
 * SSE servers conventionally end their path in `/sse`, and everything else is
 * streamable HTTP.
 */
function remoteTypeFor(url: string, httpOnly: boolean): "http" | "sse" {
  if (httpOnly) return "http";
  try {
    return /\/sse\/?$/.test(new URL(url).pathname) ? "sse" : "http";
  } catch {
    return "http";
  }
}

export class ClientConfigError extends Error {}

/**
 * Where one scope's servers live.
 *
 * The first three are Claude Code's. The rest are other clients, each with
 * its own file in its own place -- and, for VS Code, its own spelling of the
 * same object. They are scopes rather than a separate concept because
 * everything this command does to one of them is identical: read the servers,
 * write a gateway entry in their place, and be able to put them back.
 */
export type Scope =
  | "project"
  | "local"
  | "user"
  | "claude-desktop"
  | "cursor-project"
  | "cursor-user"
  | "vscode-project"
  | "vscode-user"
  | "windsurf"
  | "copilot-cli"
  | "antigravity"
  | "antigravity-project"
  | "devin"
  | "devin-project"
  | "junie"
  | "junie-project"
  | "roo-project"
  | "codex"
  | "codex-project";

export interface ScopeTarget {
  readonly scope: Scope;
  /** The JSON file holding them. */
  readonly path: string;
  /** Where inside that file, for an error message a human can act on. */
  readonly where: string;
  /**
   * The top-level key the servers sit under. VS Code says `servers`;
   * everything else says `mcpServers`, and writing the wrong one would add a
   * key the client never reads while its own servers went on running
   * unwrapped.
   */
  readonly key: string;
  /** Which program owns this file, for anything shown to a person. */
  readonly client: string;
  /**
   * Fields this app wants on an entry it starts as a program, beside
   * `command`/`args`/`env`. VS Code names the transport (`type: "stdio"`);
   * GitHub Copilot CLI says `type: "local"` and lists the tools it may use.
   * Absent for the apps that work it out from `command`.
   */
  readonly stdioFields?: Readonly<Record<string, unknown>>;
  /**
   * The app reaches remote servers over Streamable HTTP only (Antigravity
   * CLI), so a web address ending in `/sse` is read as HTTP there, not as
   * the older SSE transport. Pass it to `parseServers`.
   */
  readonly httpOnly?: boolean;
  /**
   * The file is TOML (Codex), not JSON. It is only ever read with a parser;
   * every change is a cut or an append on its own text (toml-edit.ts), so
   * the person's comments and layout survive.
   */
  readonly format?: "toml";
}

export interface ScopeOptions {
  readonly cwd?: string;
  readonly home?: string;
  /** Overridable so the per-platform paths can be tested on one machine. */
  readonly platform?: string;
  /** Codex's own folder. Default: `CODEX_HOME` when set, else `~/.codex`. */
  readonly codexHome?: string;
}

/**
 * Claude Desktop's configuration file.
 *
 * Three different places, and the file is the application's own: it is only
 * ever read, written back whole, and backed up first.
 */
function claudeDesktopPath(home: string, platform: string): string {
  const file = "claude_desktop_config.json";
  if (platform === "win32") return join(home, "AppData", "Roaming", "Claude", file);
  if (platform === "darwin") return join(home, "Library", "Application Support", "Claude", file);
  return join(home, ".config", "Claude", file);
}

/**
 * VS Code's user-wide `mcp.json`, in the profile folder beside its
 * `settings.json` -- which moves per platform the same way Claude Desktop's
 * file does. (Insiders keeps its own under `Code - Insiders`; stable is the
 * one most people have.)
 */
function vscodeUserPath(home: string, platform: string): string {
  if (platform === "win32") return join(home, "AppData", "Roaming", "Code", "User", "mcp.json");
  if (platform === "darwin") return join(home, "Library", "Application Support", "Code", "User", "mcp.json");
  return join(home, ".config", "Code", "User", "mcp.json");
}

/**
 * Devin Desktop's (formerly Windsurf's) all-projects file: under `.config`
 * on macOS and Linux, under the roaming AppData folder on Windows.
 */
function devinUserPath(home: string, platform: string): string {
  if (platform === "win32") return join(home, "AppData", "Roaming", "devin", "mcp_config.json");
  return join(home, ".config", "devin", "mcp_config.json");
}

/**
 * The three places Claude Code keeps MCP servers, in the order it resolves
 * them.
 *
 * `local` is per-project state inside the user-wide file, which is why its
 * entry is keyed by an absolute project path rather than living next to the
 * project.
 */
export function scopeTargets(options: ScopeOptions = {}): ScopeTarget[] {
  const cwd = resolve(options.cwd ?? process.cwd());
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const claudeJson = join(home, ".claude.json");
  const code = "Claude Code";
  return [
    { scope: "project", path: join(cwd, ".mcp.json"), where: "mcpServers", key: "mcpServers", client: code },
    {
      scope: "local",
      path: claudeJson,
      where: `projects[${cwd}].mcpServers`,
      key: "mcpServers",
      client: code
    },
    { scope: "user", path: claudeJson, where: "mcpServers", key: "mcpServers", client: code },
    {
      scope: "claude-desktop",
      path: claudeDesktopPath(home, platform),
      where: "mcpServers",
      key: "mcpServers",
      client: "Claude Desktop"
    },
    {
      scope: "cursor-project",
      path: join(cwd, ".cursor", "mcp.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Cursor (this project)"
    },
    {
      scope: "cursor-user",
      path: join(home, ".cursor", "mcp.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Cursor (all projects)"
    },
    {
      scope: "vscode-project",
      path: join(cwd, ".vscode", "mcp.json"),
      where: "servers",
      key: "servers",
      client: "VS Code (this project)",
      stdioFields: { type: "stdio" }
    },
    {
      scope: "vscode-user",
      path: vscodeUserPath(home, platform),
      where: "servers",
      key: "servers",
      client: "VS Code (all projects)",
      stdioFields: { type: "stdio" }
    },
    {
      // The same place on every platform (under %USERPROFILE% on Windows),
      // and the same shape as Claude Desktop's file. Windsurf is now Devin
      // Desktop, which has its own file (below); this one is the older place.
      scope: "windsurf",
      path: join(home, ".codeium", "windsurf", "mcp_config.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Windsurf (now Devin Desktop; older settings file)"
    },
    {
      /*
       * GitHub Copilot CLI: one file on every platform. A program it starts
       * says `type: "local"`, and `tools: ["*"]` lets it use every tool the
       * gateway offers -- the gateway's own policy is what decides. The
       * research notes (2026-11-28) list this file as Copilot's portable
       * config that VS Code's Copilot reads too; not yet checked against a
       * real VS Code install.
       */
      scope: "copilot-cli",
      path: join(home, ".copilot", "mcp-config.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "GitHub Copilot CLI",
      stdioFields: { type: "local", tools: ["*"] }
    },
    {
      // Antigravity CLI took over from the consumer Gemini CLI, and kept its folder.
      scope: "antigravity",
      path: join(home, ".gemini", "config", "mcp_config.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Antigravity CLI (formerly Gemini CLI) (all projects)",
      httpOnly: true
    },
    {
      scope: "antigravity-project",
      path: join(cwd, ".agents", "mcp_config.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Antigravity CLI (formerly Gemini CLI) (this project)",
      httpOnly: true
    },
    {
      /*
       * Devin Desktop, formerly Windsurf. Its remote entries are documented
       * as `serverUrl`, which parseServers reads; that still needs checking
       * against a real install.
       */
      scope: "devin",
      path: devinUserPath(home, platform),
      where: "mcpServers",
      key: "mcpServers",
      client: "Devin Desktop (all projects)"
    },
    {
      scope: "devin-project",
      path: join(cwd, ".devin", "mcp_config.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Devin Desktop (this project)"
    },
    {
      scope: "junie",
      path: join(home, ".junie", "mcp", "mcp.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Junie (all projects)"
    },
    {
      scope: "junie-project",
      path: join(cwd, ".junie", "mcp", "mcp.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Junie (this project)"
    },
    {
      // Roo Code's all-projects file is inside VS Code's extension storage, so only the project one.
      scope: "roo-project",
      path: join(cwd, ".roo", "mcp.json"),
      where: "mcpServers",
      key: "mcpServers",
      client: "Roo Code (this project)"
    },
    {
      /*
       * Codex, whose config the ChatGPT desktop app shares. TOML: servers
       * are `[mcp_servers.<name>]` tables. Codex keeps its folder where
       * CODEX_HOME says, else ~/.codex. It speaks stdio and Streamable HTTP.
       */
      scope: "codex",
      path: join(codexHome(options, home), "config.toml"),
      where: "mcp_servers",
      key: "mcp_servers",
      client: "Codex and the ChatGPT desktop app",
      httpOnly: true,
      format: "toml"
    },
    {
      // A project's own Codex settings, which Codex reads only for a project you have trusted.
      scope: "codex-project",
      path: join(cwd, ".codex", "config.toml"),
      where: "mcp_servers",
      key: "mcp_servers",
      client: "Codex (this project)",
      httpOnly: true,
      format: "toml"
    }
  ];
}

/** Codex's folder: as passed, else `CODEX_HOME` (an empty one counts as unset), else `~/.codex`. */
function codexHome(options: ScopeOptions, home: string): string {
  const fromEnv = process.env["CODEX_HOME"];
  const chosen = options.codexHome ?? (fromEnv ? fromEnv : undefined);
  return chosen ? resolve(chosen) : join(home, ".codex");
}

/**
 * When CODEX_HOME has moved Codex's folder away from `~/.codex`, words that
 * say so: Codex follows it, but the ChatGPT desktop app may not. Null for
 * every other scope, and for the usual folder.
 */
export function codexHomeNote(target: { readonly scope: string; readonly path: string }, home: string = homedir()): string | null {
  if (target.scope !== "codex") return null;
  if (resolve(target.path) === resolve(join(home, ".codex", "config.toml"))) return null;
  return `using CODEX_HOME: ${dirname(target.path)} — the ChatGPT desktop app may read ~/.codex instead`;
}

function targetFor(scope: Scope, options: ScopeOptions): ScopeTarget {
  const target = scopeTargets(options).find((t) => t.scope === scope);
  if (!target) throw new ClientConfigError(`unknown scope "${scope}"`);
  return target;
}

export interface ClientConfigFile {
  readonly target: ScopeTarget;
  /** The file's bytes as read, so a backup and an undo can be exact. Null when there is no file. */
  readonly text: string | null;
  /** The file had comments or trailing commas (VS Code allows both), so it is rewritten with care. */
  readonly jsonc: boolean;
  /** The whole file, so everything this command does not own survives a write. */
  readonly raw: Record<string, unknown>;
  /** The `mcpServers` object for this scope, values still unvalidated. */
  readonly servers: Record<string, unknown>;
  readonly exists: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads one scope.
 *
 * A missing file is an empty scope rather than an error, matching
 * `readRegistry`: not having adopted anything yet is a state, not a fault.
 */
export function readClientConfig(scope: Scope, options: ScopeOptions = {}): ClientConfigFile {
  const target = targetFor(scope, options);
  if (!existsSync(target.path)) {
    return { target, text: null, jsonc: false, raw: {}, servers: {}, exists: false };
  }

  const text = readFileSync(target.path, "utf8");
  if (target.format === "toml") {
    let raw: Record<string, unknown>;
    try {
      raw = parseToml(text);
    } catch (err) {
      // The parser's own message quotes the lines around the mistake, which can hold a key: only where it is.
      const at = err instanceof TomlError ? ` (line ${err.line}, column ${err.column})` : "";
      throw new ClientConfigError(
        `${target.client}'s settings file can't be read: it has a mistake in it${at}, so nothing was changed. ` +
          `Open ${target.path} in a text editor, fix it, and try again.`
      );
    }
    return { target, text, jsonc: false, raw, servers: serversIn(raw, target), exists: true };
  }
  let parsed: unknown;
  let jsonc = false;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = JSON.parse(stripJsonc(text));
      jsonc = true;
    } catch (err) {
      throw new ClientConfigError(
        `${target.client}'s settings file can't be read: it has a mistake in it, so nothing was changed. ` +
          `Open ${target.path} in a text editor, fix it, and try again. (${(err as Error).message})`
      );
    }
  }
  const raw = asRecord(parsed);
  if (!raw) {
    throw new ClientConfigError(
      `${target.client}'s settings file (${target.path}) doesn't hold the settings this expects, so nothing was changed.`
    );
  }

  return { target, text, jsonc, raw, servers: serversIn(raw, target), exists: true };
}

/**
 * JSON with comments, as VS Code reads its `mcp.json`: `//` and block
 * comments and trailing commas removed, everything inside strings left alone.
 * Every removed character becomes a space (newlines kept), so positions and
 * line numbers in an error still point at the person's own file.
 */
export function stripJsonc(text: string): string {
  const out = text.split("");
  let i = 0;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
    } else {
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before } or ].
  const joined = out.join("");
  const result = joined.split("");
  let inString = false;
  for (let k = 0; k < joined.length; k++) {
    const c = joined[k]!;
    if (inString) {
      if (c === "\\") k++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ",") {
      let j = k + 1;
      while (j < joined.length && /\s/.test(joined[j]!)) j++;
      if (joined[j] === "}" || joined[j] === "]") result[k] = " ";
    }
  }
  return result.join("");
}

/**
 * Where the value of a top-level key sits in JSONC text: `[start, end)`, or
 * undefined when the key is not at the top level. Strings and comments are
 * stepped over, so a key's name inside a comment or a value is not found.
 */
function topLevelValueSpan(text: string, key: string): [number, number] | undefined {
  const clean = stripJsonc(text);
  let depth = 0;
  let i = 0;
  let expectKey = false;
  while (i < clean.length) {
    const c = clean[i]!;
    if (c === '"') {
      const start = i;
      i++;
      while (i < clean.length && clean[i] !== '"') i += clean[i] === "\\" ? 2 : 1;
      i++;
      if (depth === 1 && expectKey) {
        const name = JSON.parse(clean.slice(start, i)) as string;
        let j = i;
        while (/\s/.test(clean[j] ?? "")) j++;
        if (clean[j] === ":") {
          j++;
          while (/\s/.test(clean[j] ?? "")) j++;
          if (name === key) return [j, valueEnd(clean, j)];
          i = valueEnd(clean, j);
          expectKey = false;
          continue;
        }
      }
      continue;
    }
    if (c === "{" || c === "[") {
      depth++;
      if (depth === 1) expectKey = true;
    } else if (c === "}" || c === "]") depth--;
    else if (c === "," && depth === 1) expectKey = true;
    i++;
  }
  return undefined;
}

/** Where the JSON value starting at `from` ends, in comment-free text. */
function valueEnd(clean: string, from: number): number {
  let i = from;
  let depth = 0;
  while (i < clean.length) {
    const c = clean[i]!;
    if (c === '"') {
      i++;
      while (i < clean.length && clean[i] !== '"') i += clean[i] === "\\" ? 2 : 1;
      i++;
      if (depth === 0) return i;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) return i;
    } else if (depth === 0 && (c === "," || /\s/.test(c))) return i;
    i++;
  }
  return i;
}

/** The indent a file uses (two spaces, four, a tab), so a rewrite looks like the file it replaces. */
export function detectIndent(text: string | null): string | number {
  if (!text) return 2;
  const lead = /\n([ \t]+)\S/.exec(text)?.[1];
  if (!lead) return 2;
  return lead.startsWith("\t") ? "\t" : lead.length;
}

/**
 * Whether the file reads the same as `value`: same keys and values, whatever
 * the spacing. Used to decide that an undo may put the original bytes back.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** The `mcpServers` object this scope reads, or an empty one. */
function serversIn(raw: Record<string, unknown>, target: ScopeTarget): Record<string, unknown> {
  if (target.scope !== "local") return asRecord(raw[target.key]) ?? {};
  const projects = asRecord(raw["projects"]) ?? {};
  const key = projectKey(target);
  return asRecord(asRecord(projects[key])?.["mcpServers"]) ?? {};
}

/** `projects[<abs cwd>]`, recovered from the target's own `where`. */
function projectKey(target: ScopeTarget): string {
  const match = /^projects\[(.*)\]\.mcpServers$/.exec(target.where);
  if (!match) throw new ClientConfigError(`cannot read a project key out of "${target.where}"`);
  return match[1]!;
}

export interface ParsedServers {
  readonly servers: ReadonlyMap<string, ClaudeServer>;
  /** Entries that did not validate, each with the reason, never silently dropped. */
  readonly malformed: readonly { readonly name: string; readonly message: string }[];
}

/**
 * Validates each entry on its own.
 *
 * An entry carrying `type: "http"` or `"sse"` is held to the remote shape
 * rather than being offered to both: a remote entry missing its `url` should
 * report that, not the stdio schema's complaint about a missing `command`.
 *
 * `httpOnly` is the scope's own flag (Antigravity CLI): a typeless web
 * address is then Streamable HTTP whatever its path ends in.
 */
export function parseServers(raw: Record<string, unknown>, options: { readonly httpOnly?: boolean | undefined } = {}): ParsedServers {
  const servers = new Map<string, ClaudeServer>();
  const malformed: { name: string; message: string }[] = [];

  for (const name of Object.keys(raw).sort()) {
    const entry = asRecord(raw[name]);
    if (!entry) {
      malformed.push({ name, message: "the entry is not a JSON object" });
      continue;
    }
    let type = entry["type"];
    let candidate: Record<string, unknown> = entry;
    /*
     * Cursor's and Windsurf's remote shape: a `url` (Windsurf, Devin and
     * Antigravity: `serverUrl`) and no `type`, no `command`. Read as the
     * remote server it is rather than as a stdio server missing its command.
     */
    const url = typeof entry["url"] === "string" ? entry["url"] : typeof entry["serverUrl"] === "string" ? entry["serverUrl"] : undefined;
    if (type === undefined && entry["command"] === undefined && url !== undefined) {
      type = remoteTypeFor(url, options.httpOnly === true);
      candidate = { ...entry, type, url };
    }
    // Codex's name for the same headers.
    if (entry["headers"] === undefined && asRecord(entry["http_headers"])) candidate = { ...candidate, headers: entry["http_headers"] };
    const schema =
      type === "http" || type === "sse" || type === "streamable-http"
        ? ClaudeRemoteServerSchema
        : type === undefined || type === "stdio" || type === "local"
          ? ClaudeStdioServerSchema
          : undefined;
    // Other apps' names for the same two transports: "streamable-http" is
    // HTTP, and GitHub Copilot CLI's "local" is a program it starts.
    if (type === "streamable-http") candidate = { ...candidate, type: "http" };
    if (type === "local") candidate = { ...candidate, type: "stdio" };
    if (!schema) {
      malformed.push({
        name,
        message: `it says it connects in a way this doesn't know (${JSON.stringify(type)}), so it was left as it is.`
      });
      continue;
    }
    const result = schema.safeParse(candidate);
    if (!result.success) {
      malformed.push({ name, message: plainEntryProblem(result.error.issues, schema === ClaudeRemoteServerSchema) });
      continue;
    }
    servers.set(name, result.data as ClaudeServer);
  }

  return { servers, malformed };
}

/**
 * Why an entry could not be read, in words a person can act on. The schema's
 * own issue paths ("command: Invalid input: expected string") are kept in
 * brackets for whoever wants them.
 */
function plainEntryProblem(issues: readonly z.core.$ZodIssue[], remote: boolean): string {
  const fields = [...new Set(issues.map((i) => String(i.path[0] ?? "")))];
  const technical = issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  let lead: string;
  if (!remote && fields.includes("command")) lead = "it has neither a program to start nor a web address";
  else if (remote && fields.includes("url")) lead = "it has no web address";
  else if (fields.includes("args")) lead = "the list of what to pass the program isn't a list of words";
  else if (fields.includes("env")) lead = "one of its settings (env) isn't plain text";
  else if (fields.includes("headers")) lead = "one of its headers isn't plain text";
  else lead = "part of it isn't in the shape this expects";
  return `Its entry in the app's settings couldn't be read: ${lead}. It was left as it is. (${technical})`;
}

/**
 * Which scope `adopt` should act on when nobody said.
 *
 * More than one populated scope refuses rather than merging. Which project
 * sees which server is a semantic Claude Code owns, and collapsing three
 * scopes into one gateway would change it -- a user-scope server would start
 * being visible only in the project that happened to run `adopt`.
 */
export function resolveScope(explicit: Scope | undefined, options: ScopeOptions = {}): ScopeTarget {
  if (explicit) return targetFor(explicit, options);

  const populated = scopeTargets(options)
    .map((target) => ({ target, count: Object.keys(readClientConfig(target.scope, options).servers).length }))
    .filter((s) => s.count > 0);

  if (populated.length === 1) return populated[0]!.target;
  if (populated.length === 0) {
    throw new ClientConfigError(
      "found no MCP servers to adopt. Looked in:\n" +
        scopeTargets(options)
          .map((t) => `  ${t.scope.padEnd(15)} ${t.client}: ${t.path} (${t.where})`)
          .join("\n")
    );
  }
  /*
   * More than one place has servers, which is now the ordinary case: someone
   * with both Claude Code and Cursor has two. Which client sees which server
   * is the client's business, and adopting all of them would put one
   * gateway's entry into configs the person may not have meant to touch.
   */
  throw new ClientConfigError(
    "more than one place has MCP servers, and which client sees which server is that client's to " +
      "decide, not this command's. Pass --scope to say which one to adopt:\n" +
      populated
        .map((s) => `  --scope ${s.target.scope.padEnd(15)} ${s.count} server(s) in ${s.target.path} (${s.target.client})`)
        .join("\n")
  );
}

/** The whole file as it will be with `servers` in this scope. */
function withServers(file: ClientConfigFile, servers: Record<string, unknown>): Record<string, unknown> {
  const raw = structuredClone(file.raw);
  if (file.target.scope === "local") {
    const projects = asRecord(raw["projects"]) ?? {};
    const key = projectKey(file.target);
    const project = asRecord(projects[key]) ?? {};
    raw["projects"] = { ...projects, [key]: { ...project, mcpServers: servers } };
  } else {
    raw[file.target.key] = servers;
  }
  return raw;
}

/**
 * Writes `servers` back into the scope, leaving the rest of the file alone.
 *
 * The file keeps its own indent and its trailing newline (or lack of one).
 * A file with comments (VS Code's JSONC) has only the server list's value
 * replaced in its text, so every comment outside that list survives.
 */
export function writeClientConfig(file: ClientConfigFile, servers: Record<string, unknown>): void {
  if (file.target.format === "toml") {
    let text: string;
    try {
      text = editTomlServers(file.text ?? "", servers);
    } catch (err) {
      if (err instanceof TomlEditError) throw new ClientConfigError(tomlRefusal(file.target, err.message));
      throw err;
    }
    writeTextPreservingMode(file.target.path, text);
    return;
  }
  const raw = withServers(file, servers);
  const indent = detectIndent(file.text);
  const newline = file.text === null || file.text.endsWith("\n") ? "\n" : "";
  if (file.jsonc && file.text !== null && file.target.scope !== "local") {
    writeTextPreservingMode(file.target.path, spliceTopLevel(file.text, file.target.key, servers, indent));
    return;
  }
  writeTextPreservingMode(file.target.path, `${JSON.stringify(raw, null, indent)}${newline}`);
}

/** A TOML file this cannot change safely, said as what to do. Names a form, never a value. */
function tomlRefusal(target: ScopeTarget, problem: string): string {
  return (
    `${target.client}'s settings file (${target.path}) can't be changed safely: ${problem}. Nothing was changed. ` +
    `Write each server as its own [mcp_servers.<name>] table, or add the toolbox to it by hand.`
  );
}

/**
 * Why this file cannot be changed safely, before anything is written, or
 * null. Only Codex's TOML has forms that are refused; reading and listing
 * such a file still work.
 */
export function clientEditProblem(file: ClientConfigFile): string | null {
  if (file.target.format !== "toml" || file.text === null) return null;
  const problem = tomlEditProblem(file.text);
  return problem ? tomlRefusal(file.target, problem) : null;
}

/** `text` with the top-level `key`'s value replaced by `value`, or the key added at the end. */
function spliceTopLevel(text: string, key: string, value: unknown, indent: string | number): string {
  const unit = typeof indent === "number" ? " ".repeat(indent) : indent;
  const body = JSON.stringify(value, null, indent).replace(/\n/g, `\n${unit}`);
  const span = topLevelValueSpan(text, key);
  if (span) return text.slice(0, span[0]) + body + text.slice(span[1]);
  const clean = stripJsonc(text);
  const close = clean.lastIndexOf("}");
  const before = clean.slice(0, close).trimEnd();
  const comma = before.endsWith("{") ? "" : ",";
  // Insert right after the last real character, so a trailing comment stays where it was.
  const at = before.length;
  return `${text.slice(0, at)}${comma}\n${unit}${JSON.stringify(key)}: ${body}\n${text.slice(close)}`;
}

export interface RestoreResult {
  /** "bytes": the original file came back exactly; "removed": the file did not exist before and is gone again. */
  readonly how: "bytes" | "removed" | "rewritten";
  /** A copy of the old file still on disk, which holds its old values. Null when none is left. */
  readonly backupLeft: string | null;
}

/**
 * Undo's write: puts `servers` back, and when that leaves the file exactly as
 * it was before (same keys and values), writes the original bytes from the
 * whole-file copy and removes the copy, so a file under version control shows
 * no diff. A file that did not exist before and is now an empty skeleton is
 * removed. Anything else -- the person changed the file since -- is written
 * with the file's own indent, and the copy stays.
 */
export function restoreClientConfig(file: ClientConfigFile, servers: Record<string, unknown>): RestoreResult {
  const raw = withServers(file, servers);
  const copy = wholeFileBackupPath(file.target);
  if (existsSync(copy)) {
    const original = readFileSync(copy, "utf8");
    let parsed: unknown;
    try {
      parsed = file.target.format === "toml" ? parseToml(original) : JSON.parse(original);
    } catch {
      try {
        parsed = file.target.format === "toml" ? undefined : JSON.parse(stripJsonc(original));
      } catch {
        parsed = undefined;
      }
    }
    const same = file.target.format === "toml" ? sameToml(parsed, raw) : parsed !== undefined && sameJson(parsed, raw);
    if (same) {
      writeTextPreservingMode(file.target.path, original);
      unlinkSync(copy);
      return { how: "bytes", backupLeft: null };
    }
    writeClientConfig(file, servers);
    return { how: "rewritten", backupLeft: copy };
  }
  if (isEmptySkeleton(raw, file.target)) {
    if (existsSync(file.target.path)) unlinkSync(file.target.path);
    return { how: "removed", backupLeft: null };
  }
  writeClientConfig(file, servers);
  return { how: "rewritten", backupLeft: null };
}

/** `{"mcpServers": {}}`, or `{"projects": {"<dir>": {"mcpServers": {}}}}`: all a connect left behind. */
function isEmptySkeleton(raw: Record<string, unknown>, target: ScopeTarget): boolean {
  if (target.scope === "local") {
    const projects = asRecord(raw["projects"]);
    if (!projects || Object.keys(raw).length !== 1 || Object.keys(projects).length !== 1) return false;
    const project = asRecord(projects[projectKey(target)]);
    return !!project && Object.keys(project).length === 1 && Object.keys(asRecord(project["mcpServers"]) ?? { x: 1 }).length === 0;
  }
  return Object.keys(raw).length === 1 && Object.keys(asRecord(raw[target.key]) ?? { x: 1 }).length === 0;
}

/**
 * Atomic write through a temporary file, as `writeRegistry` does: a crash
 * mid-write must not leave a half-written config that then fails to parse and
 * takes every one of the user's MCP servers with it.
 *
 * The existing mode is preserved rather than assumed. `~/.claude.json` is
 * `0600` on a normal install and holds an OAuth account; widening it while
 * adding a server would be a quiet regression. A file we are creating gets
 * `0600` outright. (Backups are written by `writePrivateText`, always 0600.)
 */
export function writeTextPreservingMode(path: string, text: string): void {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, text, { encoding: "utf8", mode });
  renameSync(tmp, path);
}

/**
 * How many folders down from the project each project file sits:
 * `.mcp.json` is in the project itself, `.cursor/mcp.json` one folder down,
 * Junie's `.junie/mcp/mcp.json` two.
 */
const PROJECT_FILE_DEPTH: Partial<Record<Scope, number>> = {
  project: 0,
  "cursor-project": 1,
  "vscode-project": 1,
  "antigravity-project": 1,
  "devin-project": 1,
  "roo-project": 1,
  "codex-project": 1,
  "junie-project": 2
};

/**
 * Where a project's backups go: under the project's own `.hmcp/`, which is
 * kept out of git, rather than loose in the project folder beside the file
 * people commit (UT5 round 3). Null for a file outside any project.
 */
function projectBackupDir(target: ScopeTarget): string | null {
  const depth = PROJECT_FILE_DEPTH[target.scope];
  if (depth === undefined) return null;
  let project = dirname(target.path);
  for (let i = 0; i < depth; i++) project = dirname(project);
  return join(project, ".hmcp", "backups");
}

/**
 * `.mcp.json`, `.vscode-mcp.json`, `.junie-mcp-mcp.json`: the file's place in
 * the project, as one name -- its path below the project joined with `-`.
 */
function projectBackupStem(target: ScopeTarget): string {
  const parts = [basename(target.path)];
  let dir = dirname(target.path);
  for (let i = 0; i < (PROJECT_FILE_DEPTH[target.scope] ?? 0); i++) {
    parts.unshift(basename(dir));
    dir = dirname(dir);
  }
  return parts.join("-");
}

/**
 * Makes sure git skips the backups folder even if the person removed the
 * `.hmcp/.gitignore` to share the toolbox's settings: the backups hold the
 * app's original entries, keys and all.
 */
function keepBackupsOutOfGit(dir: string): void {
  privateBackupDir(dir);
  const ignore = join(dir, ".gitignore");
  if (existsSync(ignore)) return;
  try {
    writeFileSync(
      ignore,
      "# Written by hardened-mcp. Backups of your AI app's settings, as they were before the toolbox was connected.\n" +
        "# They can hold keys, so they are kept out of git. Undo puts them back and removes them.\n" +
        "*\n",
      { encoding: "utf8" }
    );
  } catch {
    /* best effort */
  }
}

/**
 * A project's backups folder, readable by its owner only (R2 round 4, R4-2).
 * The folders above it are made with the usual mode: `.hmcp` holds the
 * toolbox's settings too, and is not this function's to narrow. A folder an
 * earlier build made at 0755 is narrowed here.
 */
function privateBackupDir(dir: string): void {
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort: Windows has no such modes */
  }
}

/**
 * A backup's write: atomic, and readable by its owner only, whatever mode the
 * file it copies has. A backup holds the app's original entries, keys and
 * all; a project's `.mcp.json` is often 0644 because it is meant to be
 * shared, and its copy must not be (R4-2). Undo writes the original bytes
 * back into the app's own file, which keeps that file's mode, so the backup's
 * mode never reaches it.
 */
export function writePrivateText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, path);
}

/** After undo: the project's backups folder goes once nothing but its own `.gitignore` is left in it. */
export function tidyProjectBackups(target: ScopeTarget): void {
  const dir = projectBackupDir(target);
  if (!dir || !existsSync(dir)) return;
  try {
    const left = readdirSync(dir);
    if (left.every((name) => name === ".gitignore")) rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/** A verbatim copy of the file before adoption touched it. One made by an earlier build, beside the file, is still used. */
export function wholeFileBackupPath(target: ScopeTarget): string {
  const legacy = `${target.path}.hmcp-backup`;
  const dir = projectBackupDir(target);
  if (!dir) return legacy;
  const current = join(dir, `${projectBackupStem(target)}.hmcp-backup`);
  return existsSync(legacy) && !existsSync(current) ? legacy : current;
}

/**
 * The structured record `--revert` reads. Claude Code's file sits in the home
 * folder itself, and its record went beside it, loose in the home folder
 * (UT5); it is kept under that folder's `.hmcp` now. A project's record goes
 * under the project's `.hmcp/backups` (UT5 round 3). A record left by an
 * earlier build where it used to go is still read and removed.
 */
export function backupPath(target: ScopeTarget): string {
  const found = existingBackupPath(target);
  return found ?? newBackupPath(target);
}

function newBackupPath(target: ScopeTarget): string {
  if (target.scope === "user" || target.scope === "local") return join(dirname(target.path), ".hmcp", `${basename(target.path)}.adopt-backup.json`);
  const dir = projectBackupDir(target);
  if (dir) return join(dir, `${projectBackupStem(target)}.adopt-backup.json`);
  return legacyBackupPath(target);
}

function legacyBackupPath(target: ScopeTarget): string {
  return join(dirname(target.path), ".hmcp-adopt-backup.json");
}

/** Where this target's record is now, if it has one. */
export function existingBackupPath(target: ScopeTarget): string | undefined {
  for (const path of [newBackupPath(target), legacyBackupPath(target)]) if (existsSync(path)) return path;
  return undefined;
}

export const AdoptBackupSchema = z
  .object({
    version: z.literal(1),
    created_at: z.string(),
    /*
     * Every scope this build knows, and a backup written by a build that knew
     * one more is still readable: a reverting user is often on a different
     * version from the one that adopted.
     */
    scope: z.string().min(1),
    config_path: z.string(),
    gateway_entry_name: z.string(),
    /** The original entries, verbatim, keyed by the name they had. */
    replaced: z.record(z.string(), z.unknown()),
    generated: z.array(z.string()),
    registry_id: z.string().optional(),
    /**
     * The allow rule adopt added to the client's own settings, when it added
     * one. Absent when the rule was declined or was already there, so revert
     * only ever removes what adopt put in.
     */
    client_allow: z.object({ path: z.string(), rule: z.string() }).strict().optional()
  })
  .strict();
export type AdoptBackup = z.infer<typeof AdoptBackupSchema>;

export function readBackup(target: ScopeTarget): AdoptBackup | undefined {
  const path = backupPath(target);
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ClientConfigError(`${path} is not valid JSON: ${(err as Error).message}`);
  }
  const result = AdoptBackupSchema.safeParse(parsed);
  if (!result.success) {
    throw new ClientConfigError(
      `${path} is not a backup this build understands:\n` +
        result.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")
    );
  }
  return result.data;
}

export function writeBackup(target: ScopeTarget, backup: AdoptBackup): void {
  AdoptBackupSchema.parse(backup);
  const path = backupPath(target);
  mkdirSync(dirname(path), { recursive: true });
  const dir = projectBackupDir(target);
  if (dir && dirname(path) === dir) keepBackupsOutOfGit(dir);
  writePrivateText(path, `${JSON.stringify(backup, null, 2)}\n`);
}

/**
 * Copies the file byte for byte, for the human who would rather just move it
 * back, and for undo to put back exactly. A second connection to the same
 * file (its adoption record is already there) keeps the first copy: that one
 * is the file as it was before any of this.
 */
export function writeWholeFileBackup(file: ClientConfigFile): void {
  if (!file.exists || file.text === null) return;
  const copy = wholeFileBackupPath(file.target);
  if (existsSync(copy) && existsSync(backupPath(file.target))) return;
  const dir = projectBackupDir(file.target);
  if (dir && dirname(copy) === dir) keepBackupsOutOfGit(dir);
  writePrivateText(copy, file.text);
}
