import { resolve, dirname } from "node:path";
import { SECRET_VALUE_PATTERNS, isSecretRef, type SecretStore, type SecretValue } from "hmcp-core";
import { loadGatewayConfig, type Upstream } from "./config.js";
import {
  ClientConfigError,
  isRemote,
  parseServers,
  readBackup,
  readClientConfig,
  sameJson,
  scopeTargets,
  writeBackup,
  writeClientConfig,
  type ClaudeServer,
  type Scope,
  type ScopeTarget
} from "./client-config.js";
import { planAdoption, type AdoptionPlan } from "./adopt-plan.js";
import { headerSecretName } from "./adopt-cli.js";
import { readDesktopExtensions } from "./desktop-extensions.js";

/**
 * Bringing the servers an app already runs into a toolbox that was connected
 * to it from the console -- and taking them out of the app's own settings, so
 * they run only through the toolbox.
 *
 * Why not `adopt`: adopt writes gateway.yaml and policy.yaml from scratch, and
 * a toolbox connected from the console is one the person built there, with
 * their own servers and rules in it. So this reuses adopt's reading and
 * planning (the same translation from an app's entry to an upstream, the same
 * name rules, the same idea of which values are keys) and leaves writing the
 * toolbox to the console, which already knows how to add a server to an
 * existing gateway.yaml without disturbing anything else in it.
 *
 * The undo rides on the record `connectClient` already writes. That record
 * has a `replaced` map -- empty for a console connection -- which is exactly
 * what "Undo connection" (and `adopt --revert`) put back. Each server taken
 * out of the app goes into it first, so undoing the whole connection gives
 * the app back every server it had, and the file comes back byte for byte.
 */

export class ImportClientError extends ClientConfigError {}

export type ImportSource = "config" | "extension";

/** One server an app has, and whether (and as what) it can come into the toolbox. */
export interface ImportCandidate {
  /** The entry's name in the app's settings, or the extension's id. */
  readonly key: string;
  /** What a person knows it by: the entry name, or the extension's display name. */
  readonly name: string;
  readonly source: ImportSource;
  readonly transport: "stdio" | "http" | "sse";
  readonly importable: boolean;
  readonly reason?: string;
  /** The name it has, or would have, in the toolbox. */
  readonly upstreamName?: string;
  /** An upstream already in the toolbox that runs the same program or reaches the same address. */
  readonly inToolbox?: string;
  /** Setting names (env or header) whose values would go into the locked keys. Names only. */
  readonly keySettings: readonly string[];
  /** Its address needs the private-address protection switched off. */
  readonly needsLocalHttp: boolean;
  /** One upstream's plan, with values. Never for a browser. */
  readonly plan?: AdoptionPlan;
  /** The app's entry exactly as it is, so moving it out can check it did not change meanwhile. */
  readonly entry?: unknown;
  /** Extensions only: switched on in Claude. */
  readonly enabled?: boolean;
}

export interface ImportCandidatesOptions {
  readonly scope: Scope;
  /** The project folder for a project scope (and Claude Code's `local`). */
  readonly cwd: string;
  readonly home: string;
  readonly platform?: string;
  /**
   * The toolbox the app is connected to. Without one the list still says
   * what the app has and what could come in, but not under which name or
   * whether the toolbox has it already.
   */
  readonly gatewayConfigPath?: string;
  /** The toolbox's own entry in the app, never offered. Default "hmcp". */
  readonly entryName?: string;
  /**
   * The locked keys, read (never written) to tell whether the toolbox's copy
   * of a server uses the same key as the app's. Without it, a server whose
   * toolbox copy names a locked key is never taken as the same one.
   */
  readonly secrets?: SecretStore;
}

export interface ImportCandidatesResult {
  readonly target: ScopeTarget;
  readonly candidates: readonly ImportCandidate[];
  /** Entries that could not be read at all, with why. */
  readonly malformed: readonly { readonly name: string; readonly message: string }[];
}

const INTERPOLATION = /\$\{[^}]*\}/;
/** Scopes whose servers Claude Code (or the editor) starts in the project folder. */
const PROJECT_SCOPES = new Set<Scope>(["project", "local", "cursor-project", "vscode-project"]);

/**
 * Whether an app entry is a toolbox of ours: by name, by what it runs, and by
 * the gateway.yaml it is pointed at -- the same three ways adopt and connect
 * recognise one, since any of them can be defeated by a rename.
 */
function isToolboxEntry(name: string, server: ClaudeServer, entryName: string, gatewayConfig: string | undefined, target: ScopeTarget): boolean {
  if (name === entryName) return true;
  if (isRemote(server)) return false;
  const words = [server.command, ...server.args];
  if (words.some((w) => w.includes("hmcp-gateway") || w.replace(/\\/g, "/").endsWith("gateway/dist/cli.js"))) return true;
  const at = server.args.indexOf("-c");
  const value = at >= 0 ? server.args[at + 1] : undefined;
  return value !== undefined && gatewayConfig !== undefined && resolve(dirname(target.path), value) === gatewayConfig;
}

/** Where a `${VAR}` sits in an entry, for the reason; undefined when nowhere. */
function interpolated(server: ClaudeServer): string | undefined {
  if (isRemote(server)) {
    if (INTERPOLATION.test(server.url)) return "its web address";
    const header = Object.entries(server.headers).find(([, v]) => INTERPOLATION.test(v))?.[0];
    return header !== undefined ? `its ${header} header` : undefined;
  }
  if (INTERPOLATION.test(server.command) || server.args.some((a) => INTERPOLATION.test(a))) return "its command line";
  const env = Object.entries(server.env).find(([, v]) => INTERPOLATION.test(v))?.[0];
  return env !== undefined ? `its ${env} setting` : undefined;
}

/** Whether an app entry runs `serve -c <this gateway.yaml>`. */
function pointsAt(server: ClaudeServer, gatewayConfig: string, target: ScopeTarget): boolean {
  if (isRemote(server)) return false;
  const at = server.args.indexOf("-c");
  const value = at >= 0 ? server.args[at + 1] : undefined;
  return value !== undefined && resolve(dirname(target.path), value) === gatewayConfig;
}

/**
 * Whether this very place in the app's settings runs this toolbox: an entry
 * under the toolbox's name that points at its gateway.yaml.
 *
 * The connection's undo record alone is not enough. Claude Code keeps one
 * record for `local` across every project (it sits beside `~/.claude.json`,
 * and says nothing about which project), and a person can delete the entry
 * by hand; either way the record says "connected" for servers the toolbox
 * never runs. So the app's own file is asked.
 */
export function runsToolbox(options: ClientScopeOptions, entryName: string, gatewayConfigPath: string): boolean {
  const scopeOptions = { cwd: options.cwd, home: options.home, ...(options.platform !== undefined ? { platform: options.platform } : {}) };
  const target = scopeTargets(scopeOptions).find((t) => t.scope === options.scope);
  if (!target) return false;
  try {
    const entry = parseServers(readClientConfig(options.scope, scopeOptions).servers).servers.get(entryName);
    return entry !== undefined && pointsAt(entry, resolve(gatewayConfigPath), target);
  } catch {
    return false;
  }
}

/** A setting's value as the app sees it, or undefined when it can't be read here (a key that isn't in the locked keys). */
function resolvedValue(value: SecretValue, secrets: SecretStore | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (!isSecretRef(value) || !secrets) return undefined;
  let entry;
  try {
    entry = secrets.get(value.secret);
  } catch {
    return undefined;
  }
  return entry?.kind === "value" ? `${value.prefix ?? ""}${entry.value}` : undefined;
}

/** The same names, each with the same value, every one of them readable. */
function sameSettings(app: Readonly<Record<string, string>>, toolbox: Readonly<Record<string, SecretValue>>, secrets: SecretStore | undefined): boolean {
  const names = Object.keys(app).sort();
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(toolbox).sort())) return false;
  return names.every((name) => resolvedValue(toolbox[name]!, secrets) === app[name]);
}

/**
 * The upstream already in the toolbox that is this same server: the same
 * program, arguments, folder and settings (keys included), or the same
 * address and headers.
 *
 * The same command is not enough. A person's own GitHub server and the
 * toolbox's work one both run `npx github-mcp`; taking the app's copy out on
 * the strength of that would quietly move the person onto the other account.
 * Whenever anything can't be compared -- a key that can't be read, a setting
 * passed through from the gateway's environment, a sign-in -- it is not the
 * same, and comes in as a server of its own.
 */
function sameAs(server: ClaudeServer, upstreams: readonly Upstream[], cwd: string | undefined, secrets: SecretStore | undefined): string | undefined {
  if (isRemote(server)) {
    return upstreams.find(
      (u) =>
        u.transport === "http" &&
        u.url === server.url &&
        !u.oauth &&
        !u.credential_passthrough.enabled &&
        sameSettings(server.headers, u.headers, secrets)
    )?.name;
  }
  return upstreams.find(
    (u) =>
      u.transport === "stdio" &&
      u.command === server.command &&
      JSON.stringify(u.args) === JSON.stringify(server.args) &&
      (u.cwd === undefined ? cwd === undefined : cwd !== undefined && resolve(u.cwd) === resolve(cwd)) &&
      u.pass_env.length === 0 &&
      sameSettings(server.env, u.env, secrets)
  )?.name;
}

/** Words that, as part of a setting's, flag's or header's name, say it carries a key. */
const KEY_WORDS = new Set([
  "key", "apikey", "token", "secret", "password", "passwd", "pwd", "pat",
  "auth", "authorization", "bearer", "cookie", "sig", "signature", "credential", "credentials"
]);
/** A flag named for where a key is kept, not the key: `--token-file /etc/x`. */
const POINTER_WORDS = new Set(["file", "path", "dir", "env", "name"]);
/** Values that switch a key-named flag off rather than carry a key: `--auth none`. */
const OFF_VALUES = new Set(["none", "false", "off", "no", "disabled"]);

/** A name's words: `tavilyApiKey` and `--stripe-api-key` both read as words, `api` and `key`. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function keyishName(name: string): boolean {
  return nameWords(name).some((w) => KEY_WORDS.has(w));
}

/** Whether a flag, given this value, is handing over a key. `--no-auth` and `--auth none` are not. */
function flagHoldsKey(flag: string, value: string): boolean {
  if (!/^--?[A-Za-z]/.test(flag) || /^--?no-/i.test(flag)) return false;
  const words = nameWords(flag);
  if (words.length === 0 || POINTER_WORDS.has(words[words.length - 1]!) || !words.some((w) => KEY_WORDS.has(w))) return false;
  return !OFF_VALUES.has(value.trim().toLowerCase());
}

/** A `--header` value, `Name: value`, whose name says it carries a key: `Authorization`, `X-API-Key`, `Cookie`. */
function headerHoldsKey(value: string): boolean {
  const name = /^\s*([A-Za-z0-9_-]+)\s*[:=]/.exec(value)?.[1];
  return name !== undefined && keyishName(name);
}

/** Bits per character: a key is close to random, a word or a slug is not. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

/**
 * A web address path part that is a key in all but name: long, letters and
 * digits mixed, and close to random -- the way some services put the key in
 * the address itself (`/mcp/<key>/sse`).
 */
function opaqueSegment(segment: string): boolean {
  return segment.length >= 24 && /^[A-Za-z0-9_-]+$/.test(segment) && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment) && entropy(segment) >= 4;
}

/** A `config=` parameter that carries settings (JSON, or base64 of it), which is where such a service keeps the key. */
function configData(value: string): boolean {
  const v = value.trim();
  return v.startsWith("{") || (v.length >= 16 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(v));
}

/**
 * The pieces of one word that are, or carry, a key: a known key shape, a
 * password in a web address, a key-named or settings-carrying query
 * parameter, or a key-shaped part of an address's path. Empty when there are
 * none; otherwise the whole word first, then each piece, so a message
 * quoting either can have it taken out.
 *
 * A content digest (`img@sha256:<hex>`) and a commit (`repo#<sha>`,
 * `pkg@<sha>`) are long hex too, and are not keys: they are set aside before
 * the shapes are looked for.
 */
function keyParts(word: string): string[] {
  const text = word.replace(/\bsha(?:256|384|512):[0-9a-f]{32,}/gi, "").replace(/[@#][0-9a-f]{40,64}\b/gi, "");
  const pieces: string[] = [];
  for (const p of SECRET_VALUE_PATTERNS) {
    const m = p.regex.exec(text);
    if (m) pieces.push(m[0]);
  }
  const userinfo = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:([^/\s@]+)@/i.exec(text);
  if (userinfo) pieces.push(userinfo[1]!);
  const url = /[a-z][a-z0-9+.-]*:\/\/\S+/i.exec(text)?.[0];
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      if (parsed.password) pieces.push(decodeURIComponent(parsed.password));
      for (const [name, value] of parsed.searchParams) {
        if (value && (keyishName(name) || (name.toLowerCase() === "config" && configData(value)))) pieces.push(value);
      }
      for (const segment of parsed.pathname.split("/")) if (opaqueSegment(segment)) pieces.push(segment);
    } catch {
      /* not an address after all */
    }
  }
  return pieces.length > 0 ? [word, ...pieces] : [];
}

/**
 * Every part of a command line (or an address) that is a key, for refusing
 * the server and for taking those parts out of anything shown about it: the
 * shapes `keyParts` finds, the value given to a key-named flag
 * (`--github-token <key>`, `--stripe-api-key=<key>`), and a `--header` / `-H`
 * value naming a credential header.
 */
export function keyWords(words: readonly string[]): string[] {
  const out: string[] = [];
  words.forEach((word, i) => {
    out.push(...keyParts(word));
    const eq = /^(--?[^=\s]+)=(.+)$/s.exec(word);
    const prev = i > 0 ? words[i - 1]! : "";
    if (eq && (flagHoldsKey(eq[1]!, eq[2]!) || (/^(--header|-H)$/.test(eq[1]!) && headerHoldsKey(eq[2]!)))) out.push(eq[2]!);
    else if (!word.startsWith("-") && (flagHoldsKey(prev, word) || (/^(--header|-H)$/.test(prev) && headerHoldsKey(word)))) out.push(word);
  });
  return [...new Set(out)];
}

/**
 * Whether a server's command line or address carries a key. The toolbox can
 * lock a key that is a setting or a header -- gateway.yaml then only names it
 * -- but one inside a command line or an address would be written into
 * gateway.yaml as it is, and shown wherever the server is.
 */
function keyInCommandOrAddress(server: ClaudeServer): boolean {
  return keyWords(isRemote(server) ? [server.url] : [server.command, ...server.args]).length > 0;
}

/**
 * Settings that are plainly not secrets, and so are written into the
 * server's own settings as they are. Everything else an imported server
 * sets goes into the locked keys: a password is often called something no
 * pattern recognises (`DB_PASS`, `CONN`), and a value that looks harmless
 * (`redis://:pw@cache`) can still be one. A folder setting stays plain only
 * when its value is a plain path.
 */
export function plainSetting(name: string, value: string): boolean {
  if (/^(PATH|NODE_ENV|LOG_LEVEL|DEBUG|TZ|LANG)$/.test(name) || /^LC_[A-Z_]+$/.test(name)) return true;
  return /_(DIR|PATH)$/.test(name) && !value.includes("://") && !value.includes("@");
}

/** The env and header names whose values a plan would lock. */
function keySettingsOf(plan: AdoptionPlan): string[] {
  const planned = plan.upstreams[0];
  if (!planned) return [];
  if (planned.upstream.transport === "http") return [...(planned.lockHeaders ?? [])];
  return planned.upstream.pass_env.filter((name) => !plainSetting(name, plan.gatewayEnv[name] ?? ""));
}

/**
 * Every server the app has (and, for Claude Desktop, every extension), each
 * with whether it can come into the toolbox and the name it would have there.
 *
 * Reads only. Names are worked out over the whole list in a fixed order --
 * the app's entries by name, then extensions by id -- so the name shown in a
 * list is the name a later import of any part of that list uses.
 */
export function importCandidates(options: ImportCandidatesOptions): ImportCandidatesResult {
  const platform = options.platform ?? process.platform;
  const scopeOptions = { cwd: options.cwd, home: options.home, platform };
  const target = scopeTargets(scopeOptions).find((t) => t.scope === options.scope);
  if (!target) throw new ImportClientError(`"${options.scope}" is not an app this version knows`);
  const gatewayConfig = options.gatewayConfigPath !== undefined ? resolve(options.gatewayConfigPath) : undefined;
  const entryName = options.entryName ?? "hmcp";
  const existing = gatewayConfig !== undefined ? loadGatewayConfig(gatewayConfig).config.upstreams : [];
  const taken = new Set(existing.map((u) => u.name));

  const file = readClientConfig(options.scope, scopeOptions);
  const { servers, malformed } = parseServers(file.servers);
  const candidates: ImportCandidate[] = [];

  const plan = (original: string, server: ClaudeServer, cwd: string | undefined): Pick<ImportCandidate, "importable" | "reason" | "upstreamName" | "plan" | "keySettings" | "needsLocalHttp"> => {
    const none = { keySettings: [], needsLocalHttp: false };
    if (isRemote(server) && server.type === "sse") {
      return {
        ...none,
        importable: false,
        reason: "It uses an older connection type (SSE) that your toolbox can't sit in front of. Keep it in the app, or ask its maker for its newer web address."
      };
    }
    if (isRemote(server)) {
      try {
        new URL(server.url);
      } catch {
        return { ...none, importable: false, reason: "Its web address can't be read. Fix it in the app's settings, then check again." };
      }
    }
    if (keyInCommandOrAddress(server)) {
      return {
        ...none,
        importable: false,
        reason:
          "Its command or address contains a key, which the toolbox can't lock. Keep it in the app, or add it from the " +
          "console with the key typed in."
      };
    }
    const where = interpolated(server);
    if (where !== undefined) {
      return {
        ...none,
        importable: false,
        reason:
          `${where[0]!.toUpperCase()}${where.slice(1)} is filled in from a variable (\${...}) that the app takes from its own ` +
          `environment, which the toolbox can't see. Keep it in the app, or add it from the console with the value typed in.`
      };
    }
    /*
     * Planned on its own rather than with its neighbours: adopt refuses two
     * servers that set the same variable to different values, because its
     * toolbox entry can carry only one. Here each server's values go into its
     * own upstream (or the locked keys), so there is nothing to share.
     */
    const single = planAdoption(new Map([[original, server]]), {
      gatewayEntryName: entryName,
      ...(gatewayConfig !== undefined ? { gatewayConfigPath: gatewayConfig } : {}),
      allowLocalHttp: true,
      reservedNames: [...taken]
    });
    const planned = single.upstreams[0];
    if (!planned) {
      const skip = single.skipped[0];
      return { ...none, importable: false, reason: skip ? `${skip.reason}; ${skip.remedy}` : "It can't be brought in." };
    }
    taken.add(planned.upstream.name);
    const withCwd =
      cwd !== undefined && planned.upstream.transport === "stdio" && !planned.upstream.cwd
        ? { ...single, upstreams: [{ ...planned, upstream: { ...planned.upstream, cwd } }] }
        : single;
    return {
      importable: true,
      upstreamName: planned.upstream.name,
      plan: withCwd,
      keySettings: keySettingsOf(withCwd),
      needsLocalHttp: single.egressNeedsLocalHttp
    };
  };

  const projectCwd = PROJECT_SCOPES.has(options.scope) ? resolve(options.cwd) : undefined;
  for (const [name, server] of [...servers.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (isToolboxEntry(name, server, entryName, gatewayConfig, target)) continue;
    const base = { key: name, name, source: "config" as const, transport: server.type ?? "stdio", entry: file.servers[name] };
    const already = sameAs(server, existing, projectCwd, options.secrets);
    if (already !== undefined) {
      candidates.push({ ...base, importable: true, upstreamName: already, inToolbox: already, keySettings: [], needsLocalHttp: false });
      continue;
    }
    candidates.push({ ...base, ...plan(name, server, projectCwd) });
  }

  if (options.scope === "claude-desktop") {
    for (const ext of readDesktopExtensions({ home: options.home, platform })) {
      const base = { key: ext.id, name: ext.displayName, source: "extension" as const, transport: "stdio" as const, enabled: ext.enabled };
      if (!ext.importable || !ext.server) {
        candidates.push({ ...base, importable: false, ...(ext.reason ? { reason: ext.reason } : {}), keySettings: [], needsLocalHttp: false });
        continue;
      }
      const already = sameAs(ext.server, existing, ext.dir, options.secrets);
      if (already !== undefined) {
        candidates.push({ ...base, importable: true, upstreamName: already, inToolbox: already, keySettings: [], needsLocalHttp: false });
        continue;
      }
      candidates.push({ ...base, ...plan(ext.name, ext.server, ext.dir) });
    }
  }

  return { target, candidates, malformed };
}

export interface ImportLock {
  /** The locked key's name. */
  readonly name: string;
  readonly value: string;
  readonly label: string;
}

/**
 * Where one server's values go once it runs from the toolbox rather than from
 * the app.
 *
 * Adopt moves a stdio server's settings onto the toolbox's own entry in the
 * app and passes them on by name. That entry here is the console's, shared by
 * every server in the toolbox, so each value goes with its server instead:
 * every setting becomes a locked key that gateway.yaml only names, except the
 * few that are plainly not secrets (`plainSetting`: a log level, a folder),
 * which are written into that server's own settings as they were. A web
 * server's credential headers are locked as adopt locks them.
 *
 * Pure: it reads `store` to reuse a key already holding the same value, and
 * writes nothing. `taken` (name to value) is shared by every server in one
 * import, so two never pick one name for different values; a name two of
 * them pick for the same value is listed by both, and created once.
 */
export function planImportSecrets(
  plan: AdoptionPlan,
  store: SecretStore,
  taken: Map<string, string> = new Map()
): { plan: AdoptionPlan; locks: ImportLock[] } {
  const locks: ImportLock[] = [];
  const free = (name: string, value: string): boolean => {
    const saved = store.get(name);
    const batch = taken.get(name);
    return (saved === undefined || (saved.kind === "value" && saved.value === value)) && (batch === undefined || batch === value);
  };
  const nameFor = (upstream: string, setting: string, value: string): string => {
    const first = headerSecretName(store, upstream, setting, value);
    let name = first;
    for (let n = 2; !free(name, value); n++) name = `${first}-${n}`;
    taken.set(name, value);
    return name;
  };
  const upstreams = plan.upstreams.map((planned) => {
    const upstream = planned.upstream;
    if (upstream.transport === "stdio") {
      const env = { ...upstream.env };
      for (const key of upstream.pass_env) {
        const value = plan.gatewayEnv[key];
        if (value === undefined) continue;
        if (!plainSetting(key, value)) {
          const name = nameFor(upstream.name, key, value);
          locks.push({ name, value, label: `${key} for ${planned.originalName}` });
          env[key] = { secret: name };
        } else {
          env[key] = value;
        }
      }
      return { ...planned, upstream: { ...upstream, env, pass_env: [] } };
    }
    const headers = { ...upstream.headers };
    for (const header of planned.lockHeaders ?? []) {
      const value = headers[header];
      if (typeof value !== "string") continue;
      const prefix = /^(Bearer|Basic|Token) /i.exec(value)?.[0];
      const secret = prefix ? value.slice(prefix.length) : value;
      const name = nameFor(upstream.name, header, secret);
      locks.push({ name, value: secret, label: `${header} for ${planned.originalName}` });
      headers[header] = prefix ? { secret: name, prefix } : { secret: name };
    }
    return { ...planned, upstream: { ...upstream, headers } };
  });
  return { plan: { ...plan, upstreams, gatewayEnv: {}, secretsOnDisk: false }, locks };
}

export interface ClientScopeOptions {
  readonly scope: Scope;
  readonly cwd: string;
  readonly home: string;
  readonly platform?: string;
}

function targetAndRecord(options: ClientScopeOptions) {
  const scopeOptions = { cwd: options.cwd, home: options.home, ...(options.platform !== undefined ? { platform: options.platform } : {}) };
  const target = scopeTargets(scopeOptions).find((t) => t.scope === options.scope);
  if (!target) throw new ImportClientError(`"${options.scope}" is not an app this version knows`);
  const backup = readBackup(target);
  /*
   * Claude Code's `user` and `local` share one record, so the record must be
   * this scope's own: moving a server out of one under the other's record
   * would put it back into the wrong place on undo.
   */
  if (!backup || backup.scope !== options.scope) {
    throw new ImportClientError(`${target.client} isn't connected to a toolbox from the console, so there is nothing to bring its servers into. Connect the app first.`);
  }
  return { target, backup, scopeOptions };
}

/**
 * The record, and the app's file holding the toolbox's own entry. Claude
 * Code's `local` record is shared by every project, so a project without the
 * entry is not connected whatever the record says -- and neither is one whose
 * entry was deleted by hand.
 */
function connectedTargetAndRecord(options: ClientScopeOptions) {
  const found = targetAndRecord(options);
  const file = readClientConfig(options.scope, found.scopeOptions);
  if (!Object.hasOwn(file.servers, found.backup.gateway_entry_name)) {
    throw new ImportClientError(
      `${found.target.client} here doesn't run the toolbox (its "${found.backup.gateway_entry_name}" entry isn't in ${found.target.path} ` +
        `under ${found.target.where}), so there is nothing to bring its servers into. Connect the app first.`
    );
  }
  return { ...found, file };
}

/**
 * Takes these entries out of the app's settings, keeping each in the
 * connection's undo record first.
 *
 * `expected` is each entry as it was when it was checked: one that changed
 * since (the person edited it, or the app rewrote it) is not taken out on the
 * strength of a check of something else. The record is written before the
 * app's file, so there is no moment when a server is in neither; if the app's
 * file can't be written, the record goes back as it was.
 */
export function moveOutOfClient(options: ClientScopeOptions, expected: Readonly<Record<string, unknown>>): { configPath: string; moved: string[] } {
  const { target, backup, file } = connectedTargetAndRecord(options);
  const names = Object.keys(expected);
  for (const name of names) {
    if (name === backup.gateway_entry_name) throw new ImportClientError(`"${name}" is the toolbox's own entry in ${target.client}.`);
    if (!Object.hasOwn(file.servers, name) || !sameJson(file.servers[name], expected[name])) {
      throw new ImportClientError(`"${name}" changed in ${target.client}'s settings since it was checked, so nothing was moved. Check again.`);
    }
    // The same entry kept already (the app wrote its old list back since) is not a second server.
    if (Object.hasOwn(backup.replaced, name) && !sameJson(backup.replaced[name], file.servers[name])) {
      throw new ImportClientError(
        `The undo record for ${target.client} already keeps a server called "${name}", so this one can't be kept there too. ` +
          `Rename one of them in ${target.path}, then try again.`
      );
    }
  }
  const moved = Object.fromEntries(names.map((name) => [name, file.servers[name]]));
  const rest = Object.fromEntries(Object.entries(file.servers).filter(([name]) => !names.includes(name)));
  writeBackup(target, { ...backup, replaced: { ...backup.replaced, ...moved } });
  try {
    writeClientConfig(file, rest);
  } catch (err) {
    writeBackup(target, backup);
    throw err;
  }
  return { configPath: target.path, moved: names };
}

/**
 * Puts entries taken out by `moveOutOfClient` back into the app's settings,
 * from the undo record, and takes them out of the record.
 *
 * A name in use in the app again is refused, as Undo connection refuses it:
 * whatever is there now was put there on purpose -- unless it is the very
 * entry being put back, which needs nothing. Names the record no longer holds
 * (the whole connection was undone meanwhile) are reported, not guessed.
 *
 * `where` is the place in the app's settings the servers were taken from, as
 * the import recorded it: Claude Code's `local` record is shared by every
 * project, and a server is never put back into a different one.
 */
export function putBackInClient(
  options: ClientScopeOptions,
  names: readonly string[],
  from: { readonly where?: string } = {}
): { configPath: string; restored: string[]; missing: string[] } {
  const { target, backup } = targetAndRecord(options);
  if (from.where !== undefined && from.where !== target.where) {
    throw new ImportClientError(
      `These servers were taken from a different place in ${target.client}'s settings (${from.where}), so they were not put back here (${target.where}).`
    );
  }
  const file = readClientConfig(options.scope, { cwd: options.cwd, home: options.home, ...(options.platform !== undefined ? { platform: options.platform } : {}) });
  const clashes = names.filter(
    (name) => Object.hasOwn(file.servers, name) && !(Object.hasOwn(backup.replaced, name) && sameJson(file.servers[name], backup.replaced[name]))
  );
  if (clashes.length > 0) {
    throw new ImportClientError(
      `${target.client} has a server under ${clashes.map((n) => `"${n}"`).join(", ")} again, so nothing was put back: ` +
        `putting it back would replace what is there now. Rename or remove ${clashes.length === 1 ? "it" : "them"} in ${target.path}, then try again.`
    );
  }
  const restored = names.filter((name) => Object.hasOwn(backup.replaced, name));
  const missing = names.filter((name) => !Object.hasOwn(backup.replaced, name));
  if (restored.length === 0) return { configPath: target.path, restored, missing };
  const entries = Object.fromEntries(restored.map((name) => [name, backup.replaced[name]]));
  const kept = Object.fromEntries(Object.entries(backup.replaced).filter(([name]) => !restored.includes(name)));
  writeBackup(target, { ...backup, replaced: kept });
  try {
    writeClientConfig(file, { ...file.servers, ...entries });
  } catch (err) {
    writeBackup(target, backup);
    throw err;
  }
  return { configPath: target.path, restored, missing };
}
