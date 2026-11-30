import { ApiError } from "../../api";
import type { ConnectScope } from "../../api/connect";
import type { UpstreamProblem } from "../../api/onboarding";
import type { InjectionMode, Upstream } from "../../api/runtime";
import { readableServerId } from "../../lib/server-name";

/*
 * Plain words for what the connect engine and the gateway routes say.
 *
 * The engine is shared with the command line, so some of its messages still
 * tell the reader to "re-run with --copy-env" or "run adopt again". A person
 * using the console has no terminal and no flags: each known message is
 * mapped to the switch in this wizard that does the same thing, and anything
 * unknown has its flag mentions stripped as a last resort.
 */

/** The switch in the wizard that each command-line flag corresponds to. */
const FLAG_WORDS: Record<string, string> = {
  "--copy-env": "“Copy keys into the toolbox's settings file” under More options",
  "--allow-local-http": "“Allow servers on this computer” under More options",
  "--strict-egress": "“Strict allowed addresses” under More options",
  "--name": "“Rename servers” under More options",
  "--out-dir": "“Folder for the toolbox's files” under More options",
  "--client-allow": "“Don't ask me twice”"
};

/** Removes command-line wording from a backend message. */
export function plain(text: string): string {
  /*
   * Paths and file names are set aside first and put back last, so no word
   * swap below reaches inside one: ".hmcp-adopt-backup.json" must stay the
   * name of the file on disk, not become ".hmcp-connect-backup.json".
   */
  const kept: string[] = [];
  const PATHISH = /(?:[A-Za-z]:\\|~|\.{1,2})?[/\\][^\s,;"'()]+|(?<![\w])\.[\w.-]+\.(?:json|ya?ml|sqlite|jsonl)\b/g;
  let out = text.replace(PATHISH, (m) => {
    // A sentence's full stop is not part of the path.
    const trail = /[.:]+$/.exec(m)?.[0] ?? "";
    kept.push(m.slice(0, m.length - trail.length));
    return `\u0002${kept.length - 1}\u0002${trail}`;
  });
  out = out.replace(/re-?run (?:adopt )?with (--[a-z-]+)(?: [^\s,.;]+)?/gi, (_m, flag: string) => `turn on ${FLAG_WORDS[flag] ?? "the matching option"}`);
  out = out.replace(/pass (?:a different )?(--[a-z-]+)(?: [^\s,.;]+)?/gi, (_m, flag: string) => `use ${FLAG_WORDS[flag] ?? "the matching option"}`);
  out = out.replace(/(--[a-z][a-z-]*)(?:\s+<[^>]+>|=\S+)?/g, (_m, flag: string) => FLAG_WORDS[flag] ?? "the matching option");
  out = out.replace(/(?<![\w/.-])`?(?:npx )?hmcp-(?:gateway|web)(?: [a-z][a-z-]*)?`?/g, "the console");
  out = out.replace(/\b(?:and )?run adopt again\b/gi, "and check again");
  out = out.replace(/\bexport it\b/gi, "set it where the console runs");
  out = out.replace(/\bthis shell\b/gi, "the console's environment");
  // Not inside a path: "/home/me/.hmcp/gateway.yaml already exists" keeps its path.
  out = out.replace(/\ba (?=(?:gateway|policy)\.yaml\b)/g, "");
  out = out.replace(/(?<![\w/\\.-])gateway\.yaml\b/g, "the toolbox's settings file");
  out = out.replace(/(?<![\w/\\.-])policy\.yaml\b/g, "the protection settings file");
  /*
   * The console says server for upstream, toolbox for gateway and customer for
   * tenant. Only the bare word changes. Anything that reads as code is left as
   * it is: a dotted id (`gateway.upstream.add`, `tenant.required`), a query or
   * key (`?tenant=<id>`, `tenant:acme`, `gateway:7777`), a quoted or
   * backticked name ("tenant", `gateway`) and a relative path (gateway/x). A
   * colon followed by a space ends a clause, so "a tenant: name one" changes.
   */
  // \u0002 marks a path set aside above: a word touching one is part of that path.
  out = out.replace(/(?<![\w/\\.`?&$"'\u0002-])(upstream|gateway|tenant)(s?)(?![\w/\\\u0002-]|\.\w|=|`|:\S)/gi, (m, word: string, s: string) => {
    const w = word.toLowerCase();
    const plainWord = w === "upstream" ? `server${s}` : w === "gateway" ? (s ? "toolboxes" : "toolbox") : `customer${s}`;
    return m[0] === m[0]!.toUpperCase() ? plainWord[0]!.toUpperCase() + plainWord.slice(1) : plainWord;
  });
  out = out.replace(/\bSSRF protections\b/g, "network protections");
  out = out.replace(/\begress guard\b/g, "allowed addresses");
  out = out.replace(/\bwas not written by adopt\b/g, "was not made by the console");
  out = out.replace(/\badopt(?:ed|ing)?\b/gi, (m) => (/ed$/i.test(m) ? "connected" : /ing$/i.test(m) ? "connecting" : "connect"));
  out = out.replace(/\u0002(\d+)\u0002/g, (_m, i: string) => kept[Number(i)] ?? "");
  return out.replace(/\s{2,}/g, " ").trim();
}

/** Why a server was left out, and what to do about it, for the "Check" step. */
export function plainSkip(reason: string, remedy: string): { reason: string; remedy: string } {
  if (/the gateway itself/.test(reason)) {
    return { reason: "This entry is your toolbox itself.", remedy: "Nothing to do." };
  }
  if (/speaks SSE/.test(reason)) {
    return {
      reason: "It uses an older connection type (SSE) that your toolbox cannot sit in front of.",
      remedy: "Ask the server's maker for its newer web address, or keep it connected to the app directly."
    };
  }
  if (/will not parse/.test(reason)) {
    return { reason: "Its web address could not be read.", remedy: "Fix the address in the app's settings, then check again." };
  }
  if (/header interpolates .*refuses/.test(reason)) {
    return {
      reason: "One of its headers is filled in from a variable, which the toolbox's settings file cannot do.",
      remedy: `Turn on ${FLAG_WORDS["--copy-env"]}, or add this server yourself with the value written out.`
    };
  }
  if (/not set in this shell/.test(reason)) {
    return {
      reason: "It needs a value from a variable that is not set where the console runs.",
      remedy: "Set the variable where you start the console, then check again."
    };
  }
  if (/listens on/.test(reason)) {
    return {
      reason: "It runs on this computer or your local network, which your toolbox's allowed addresses don't include.",
      remedy: `Turn on ${FLAG_WORDS["--allow-local-http"]}. That adds to the allowed addresses for every web server this toolbox reaches.`
    };
  }
  if (/different value than/.test(reason)) {
    const key = /sets (\S+) to/.exec(reason)?.[1];
    return {
      reason: `It sets ${key ?? "a variable"} to a different value than another server, and one toolbox can pass only one value under each name.`,
      remedy: `Turn on ${FLAG_WORDS["--copy-env"]}, which gives each server its own values.`
    };
  }
  if (/--name/.test(remedy)) {
    return {
      reason: `Its name cannot be used: ${plain(reason)}.`,
      remedy: `Give it a new name of lower-case letters, digits and underscores with ${FLAG_WORDS["--name"]}.`
    };
  }
  return { reason: sentence(plain(reason)), remedy: sentence(plain(remedy)) };
}

/** First letter up, a full stop at the end. */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const up = t[0]!.toUpperCase() + t.slice(1);
  return /[.?!]$/.test(up) ? up : `${up}.`;
}

/** The short app name, for "Restart Cursor" and button labels. */
export function appName(scope: ConnectScope): string {
  return appLabel(scope);
}

/** Whether a scope is Claude Code, the only app that reads the "don't ask twice" rule. */
export const isClaudeCode = (scope: ConnectScope) => scope === "project" || scope === "local" || scope === "user";

/** Who decided a tool's verdict in a connect plan, in plain words. */
export function decidedByLabel(decidedBy: string): string {
  if (decidedBy === "on_injection") return "Hidden instructions found";
  if (decidedBy === "defaults.on_unclassified") return "Not labelled yet";
  if (decidedBy === "defaults.mode") return "How careful the toolbox is";
  return "Ready-made rule";
}

/** How the gateway treats a tool description that carries hidden instructions. */
export const INJECTION: Record<InjectionMode | "accept", { label: string; explain: string }> = {
  strip: {
    label: "Remove the hidden text",
    explain: "The description is replaced with a safe one and the tool stays usable."
  },
  deny: { label: "Hide the tool", explain: "The tool is not offered to your AI app at all." },
  annotate: {
    label: "Keep it, with a warning",
    explain: "The text stays, with a warning in front telling the AI to treat it as information, not instructions."
  },
  accept: {
    label: "Keep it as written",
    explain: "For a description you checked and trust. The finding is still recorded in the activity log."
  }
};

/**
 * A short, plain message for a failed request. A 409 from a digest check reads
 * as the shared stale-data wording; everything else is the backend's message
 * with command-line wording removed.
 */
export function errorText(err: unknown): string {
  if (err instanceof ApiError && err.status === 409 && /digest|changed since|expectedDigest/i.test(err.message)) {
    return "This changed since you opened it. Reload and try again.";
  }
  return sentence(plain((err as Error)?.message ?? String(err)));
}

/** Whether a 409 is the stale-digest kind, which wants a reload rather than a retry. */
export function isStale(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409;
}

/** The loosening reasons a 422 carried, for ConfirmLoosen's list. */
export function loosensOf(err: unknown): string[] {
  const d = (err as ApiError)?.detail as { loosens?: string[] } | undefined;
  return (d?.loosens ?? []).map((l) =>
    sentence(plain(l))
      .replace(/"(strip|deny|annotate|accept)"/g, (_m, k: keyof typeof INJECTION) => `“${INJECTION[k].label.toLowerCase()}”`)
      // "filesystem__write_file" is how the AI app sees it; Test it listed the tool as "write_file".
      .replace(/"[a-z0-9_]+?__([^"\s]+)"/g, "“$1”")
      .replace(/\bthe gateway\b/gi, (m) => (m[0] === "T" ? "The toolbox" : "the toolbox"))
  );
}

/* ------------------------------------------------- servers' live state */

/** A server's live state in plain words, with the tone its dot is drawn in. */
export const LIVE_STATE: Record<
  "connecting" | "connected" | "failed" | "needs-sign-in" | "stopped" | "unknown",
  { label: string; tone: "ok" | "warn" | "bad" | "neutral" }
> = {
  connected: { label: "Working", tone: "ok" },
  connecting: { label: "Starting", tone: "warn" },
  failed: { label: "Not working", tone: "bad" },
  "needs-sign-in": { label: "Sign in again", tone: "warn" },
  stopped: { label: "Stopped", tone: "neutral" },
  unknown: { label: "Not running yet", tone: "neutral" }
};

/** A server name as a person reads it: "brave_search" -> "Brave search" (the shared rule in lib/server-name.ts). */
export function shown(name: string): string {
  return readableServerId(name);
}

/**
 * One line of health for a gateway: "3 of 4 servers working", plus which one
 * to fix first. Null when nothing runs the gateway, so there is nothing to say.
 */
export function healthLine(
  ups: { name: string; state: string }[],
  running: boolean
): { text: string; fix: string | null; tone: "ok" | "warn" | "bad" } | null {
  if (!running || ups.length === 0) return null;
  const working = ups.filter((u) => u.state === "connected").length;
  const broken = ups.filter((u) => u.state === "failed" || u.state === "needs-sign-in");
  const first = broken.find((u) => u.state === "failed") ?? broken[0];
  const text =
    working === ups.length
      ? ups.length === 1
        ? "Its server is working"
        : `All ${ups.length} servers working`
      : `${working} of ${ups.length} ${ups.length === 1 ? "server" : "servers"} working`;
  return { text, fix: first ? shown(first.name) : null, tone: broken.length ? "bad" : working === ups.length ? "ok" : "warn" };
}

/** Calls to one server that failed lately, from the log. */
export interface RecentFailure {
  server: string;
  count: number;
  error: string | null;
}

/**
 * The health line with the log's recent failures folded in. A server can be
 * connected and fail every call (a wrong key is the usual reason), so the live
 * state alone says "All 3 servers working" while Home says "3 calls failed".
 * Home and Connections both use this, so they say the same thing (UT3).
 */
export function healthWithFailures(
  ups: { name: string; state: string }[],
  running: boolean,
  failures: readonly RecentFailure[]
): { text: string; fix: string | null; tone: "ok" | "warn" | "bad"; failing: RecentFailure | null } | null {
  const base = healthLine(ups, running);
  const worst = failures[0];
  if (worst && (!base || base.tone === "ok")) {
    return {
      text: `${shown(worst.server)}: ${worst.count === 1 ? "1 call" : `${worst.count} calls`} failed in the last hour`,
      fix: shown(worst.server),
      tone: "bad",
      failing: worst
    };
  }
  return base ? { ...base, failing: null } : null;
}

/** Whether a call's error reads as the service turning the key down. */
export function looksLikeKeyRefused(error: string): boolean {
  return /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[^.]{0,30}\b(key|token|credential)s?\b|\b(key|token)\b[^.]{0,30}\b(invalid|expired|revoked|not valid)\b|SUBSCRIPTION_TOKEN_INVALID|bad credentials/i.test(error);
}

/**
 * A failing call's error in one plain sentence. The raw text (often a whole
 * JSON reply, UT2) belongs under "Technical details".
 */
export function failureSentence(server: string, error: string): string {
  if (looksLikeKeyRefused(error)) return `${shown(server)} said the key isn't valid.`;
  if (/ENOENT|no such file|not found/i.test(error)) return `${shown(server)} couldn't find something it was asked for.`;
  if (/timed? ?out|ETIMEDOUT/i.test(error)) return `${shown(server)} took too long to answer.`;
  if (/ECONNREFUSED|ENOTFOUND|network|fetch failed/i.test(error)) return `${shown(server)} couldn't reach its service.`;
  return `${shown(server)} answered with an error.`;
}

/** The locked key a server uses, if it uses exactly one. */
export function keyOf(upstream: Upstream): string | null {
  const values = Object.values(upstream.transport === "http" ? (upstream.headers ?? {}) : (upstream.env ?? {}));
  const names = [...new Set(values.flatMap((v) => (typeof v === "object" && v && "secret" in v ? [v.secret] : [])))];
  return names.length === 1 ? names[0]! : null;
}

/**
 * The problem to show for a server that is connected but whose calls fail, so
 * its row in Settings offers the fix Home pointed at: "Replace the key" when
 * the service turned the key down (UT2 NEW-3).
 */
export function problemFromFailures(upstream: Upstream, failure: RecentFailure): UpstreamProblem {
  const error = failure.error ?? "";
  const secret = keyOf(upstream);
  if (looksLikeKeyRefused(error) && secret) return { code: "auth-rejected", message: error, detail: { secret } };
  return { code: "unknown", message: error || "Its recent calls failed." };
}

/** The app's short name for any connect scope, including ones added after this was written. */
export function appLabel(scope: string): string {
  if (scope === "project" || scope === "local" || scope === "user") return "Claude Code";
  if (scope === "claude-desktop") return "Claude Desktop";
  if (scope.startsWith("cursor")) return "Cursor";
  if (scope.startsWith("vscode")) return "VS Code";
  if (scope.startsWith("windsurf")) return "Windsurf";
  if (scope === "copilot-cli") return "GitHub Copilot CLI";
  if (scope.startsWith("antigravity")) return "Antigravity CLI";
  if (scope.startsWith("devin")) return "Devin Desktop";
  if (scope.startsWith("junie")) return "Junie";
  if (scope.startsWith("roo")) return "Roo Code";
  if (scope === "codex") return "Codex and the ChatGPT desktop app";
  if (scope.startsWith("codex")) return "Codex";
  return "your AI app";
}

/**
 * Whether an app can be connected to a toolbox in one click. Workstream F
 * adds `canAttach` (and `installed`); older consoles send neither, and then an
 * app whose settings file exists and reads cleanly is attachable.
 */
export function canAttach(c: { exists: boolean; error: string | null; canAttach?: boolean; installed?: boolean }): boolean {
  if (c.error) return false;
  if (c.canAttach !== undefined) return c.canAttach;
  return c.installed ?? c.exists;
}

/** The value names that look like keys, for "Move keys to your locked keys". */
/** `PAT` only as a word of its own, so `MEMORY_FILE_PATH` is not taken for a key. */
const KEYISH = /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|(^|[_-])PAT($|[_-]))/i;

/** Whether a setting's name says it holds a key or password. */
export const isKeyName = (name: string): boolean => KEYISH.test(name);

/** Whether a server keeps a key written out in the gateway file rather than in the locked keys. */
export function hasLiteralKeys(u: { env?: Record<string, unknown>; headers?: Record<string, unknown> }): boolean {
  const lit = (r: Record<string, unknown> | undefined) => Object.entries(r ?? {}).some(([k, v]) => typeof v === "string" && v !== "" && KEYISH.test(k));
  return lit(u.env) || lit(u.headers);
}

/* ------------------------------------------------- locked-key references */

/*
 * A `{ secret, prefix? }` reference travels through the pairs editor as a
 * string, so the form keeps one shape. The marker starts with a control
 * character nobody types, and turns back into the reference on save.
 */
const LOCKED = "\u0001locked:";

export function lockedMarker(ref: { secret: string; prefix?: string }): string {
  return LOCKED + JSON.stringify(ref.prefix ? { secret: ref.secret, prefix: ref.prefix } : { secret: ref.secret });
}

/** The reference a marker stands for, or null for an ordinary value. */
export function parseLocked(v: string): { secret: string; prefix?: string } | null {
  if (!v.startsWith(LOCKED)) return null;
  try {
    const r = JSON.parse(v.slice(LOCKED.length)) as { secret?: unknown; prefix?: unknown };
    return typeof r.secret === "string" ? { secret: r.secret, ...(typeof r.prefix === "string" ? { prefix: r.prefix } : {}) } : null;
  } catch {
    return null;
  }
}

/** Where to get an AI app, for "No AI app was found". Official download pages only. */
export const APP_DOWNLOADS: readonly { label: string; url: string }[] = [
  { label: "Claude Desktop", url: "https://claude.ai/download" },
  { label: "Cursor", url: "https://cursor.com/downloads" },
  { label: "VS Code", url: "https://code.visualstudio.com/download" }
];

/** "Claude Code — this project (webapp)": which project, said where it matters (UT2). */
export function labelWithFolder(c: { label: string; path: string; projectScoped: boolean } & { scope?: string }, projectDir?: string | null): string {
  if (!c.projectScoped) return c.label;
  // Claude Code's "only you" entry sits in the home folder's .claude.json, so the folder is the project's own.
  const parts = (c.scope === "local" ? (projectDir ? `${projectDir}/x` : "") : c.path).split(/[\\/]/).filter(Boolean);
  parts.pop(); // the settings file
  // Junie's is two folders down, in .junie/mcp.
  if (parts.length > 1 && parts[parts.length - 1] === "mcp" && parts[parts.length - 2] === ".junie") parts.pop();
  if (parts.length > 0 && parts[parts.length - 1]!.startsWith(".")) parts.pop(); // .cursor, .vscode, .junie
  const folder = parts[parts.length - 1];
  return folder ? `${c.label} (${folder})` : c.label;
}


/* ------------------------------------------------- bringing servers in */

/** The part of an app's server the words below need. */
export interface AppServerWords {
  name: string;
  source: "config" | "extension";
  importable: boolean;
  inToolbox?: string;
  extensionId?: string;
  enabled?: boolean;
}

/** One key per server, unique across the app's settings and its extensions. */
export const serverKey = (s: AppServerWords): string => (s.source === "extension" ? `extension:${s.extensionId ?? s.name}` : `config:${s.name}`);

/** Ticked to begin with: what can come in and isn't in the toolbox already. */
export function importTicked(servers: readonly AppServerWords[]): string[] {
  return servers.filter((s) => s.importable && !s.inToolbox).map(serverKey);
}

/** The servers an app still runs by itself: every entry in its settings, and each extension that is switched on. */
export function runningDirectly<T extends AppServerWords>(servers: readonly T[]): T[] {
  return servers.filter((s) => s.source === "config" || s.enabled !== false);
}

/** The button: "Bring 2 servers into your toolbox". */
export function bringLabel(n: number): string {
  if (n === 0) return "Choose a server to bring in";
  return n === 1 ? "Bring 1 server into your toolbox" : `Bring ${n} servers into your toolbox`;
}

/** claude.ai's own connectors: shown as a fixed note, because nothing on this computer lists them. */
export const CLOUD_CONNECTORS_NOTE =
  "Connectors added on claude.ai live in your Claude account, not on this computer, so they can't be listed here.";

/** Said before bringing servers in: an app that is open can write its old list back. */
export function quitFirst(app: string): string {
  return `Quit ${app} completely before you bring servers in, so it doesn't write its old list back over the change. Open it again afterwards.`;
}

/** Where a Claude Desktop extension is switched off, since the console never changes it. */
export function switchOffSteps(name: string): string {
  return `In Claude Desktop, open Settings, then Extensions, and switch off ${name}. Until then Claude runs its own copy too.`;
}

/**
 * How an app is connected, as the console reports it: from here and still
 * running the toolbox; the older way (adopt); from here, but with the
 * toolbox's entry gone from the app's settings; or to a toolbox no longer in
 * this console's list. Only the first can have servers brought in.
 */
export type ConnectionKind = "console" | "adopt" | "entry-missing" | "toolbox-missing";

/** An app's connection kind; an older console sends none, and then only a connection without a toolbox here is the older way. */
export function connectionOf(c: { connection?: ConnectionKind | null; attachedTo?: unknown }): ConnectionKind {
  return c.connection ?? (c.attachedTo ? "console" : "adopt");
}

/**
 * A connected app's card: whether it still runs servers of its own, rather
 * than claiming they all go through the toolbox -- and, when "Bring in
 * servers" can't take them, what to do instead, in the words the console
 * uses when asked to bring them in.
 */
export function connectedLine(servers: readonly AppServerWords[] | undefined, kind: ConnectionKind = "console"): string {
  if (servers === undefined) return "It is connected to a toolbox.";
  const n = runningDirectly(servers).length;
  if (n === 0) return "It reaches its servers through your toolbox.";
  const lead = `It reaches your toolbox, but ${n === 1 ? "1 server of its own still runs" : `${n} servers of its own still run`} directly, without the toolbox's protection.`;
  const them = n === 1 ? "it" : "them";
  switch (kind) {
    case "console":
      return `${lead} You can bring ${them} in.`;
    case "adopt":
      return `${lead} It was connected the older way: to bring ${them} in here, undo this connection and connect the app again from this page.`;
    case "entry-missing":
      return `${lead} Its toolbox entry is missing from the app's settings: undo this connection, then connect the app again from this page.`;
    case "toolbox-missing":
      return `${lead} The toolbox it was connected to is no longer in this console; add it back under Connections.`;
  }
}

/**
 * A connected app's card when the console sent no server list (an older
 * console): `serverCount` counts the toolbox's own entry too, so the rest are
 * the app's own, still reached directly.
 */
export function connectedFallbackLine(serverCount: number): string {
  const n = serverCount - 1;
  if (n <= 0) return "Connected to a toolbox.";
  return `Connected to a toolbox. ${n === 1 ? "1 other server in its settings still runs" : `${n} other servers in its settings still run`} directly.`;
}

/** The result of bringing servers in: in the toolbox now, and the app reaches them through it once restarted. */
export function importedTitle(app: string, n: number): string {
  if (n === 0) return "Nothing was brought in";
  return `Added to your toolbox. Restart ${app} so it reaches ${n === 1 ? "this server" : "these servers"} through the toolbox.`;
}

/** Claude Desktop extensions still switched on: Claude runs its own copy until they are switched off there. */
export function stillOnNote(names: readonly string[]): string {
  const one = names.length === 1;
  return `${names.join(" and ")} ${one ? "is" : "are"} still switched on in Claude, so Claude keeps running ${one ? "it" : "them"} directly until you switch ${one ? "it" : "them"} off.`;
}

/** An app not connected yet that has servers: what connecting does, and what comes next. */
export function attachLine(n: number): string {
  if (n === 0) return "Adds your toolbox to it.";
  return (
    `Adds your toolbox beside the ${n} ${n === 1 ? "server" : "servers"} it already has. ` +
    `${n === 1 ? "That one keeps" : "Those keep"} working as before, without the toolbox's protection, until you bring ${n === 1 ? "it" : "them"} in next.`
  );
}
