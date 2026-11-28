/**
 * Reading setup instructions pasted from a server's README.
 *
 * People copy whatever the README shows: a Claude Desktop `mcpServers` block,
 * a VS Code `servers` block with `inputs`, one entry, a `claude mcp add` line,
 * a bare `npx …` command, or just an address. All of them become the same
 * draft the catalog gives, so the next screen is the same form and Test it.
 *
 * The rule that matters: a key never travels into the launch template. A
 * placeholder (`<YOUR_TOKEN>`, `${input:x}`) or a setting whose name says it
 * is a key becomes a secret field; a real key pasted in by mistake is lifted
 * into `values`, from where it goes to the locked-keys file, and the template
 * only ever refers to it.
 */
import type { CatalogField, DraftServer, FieldValues, GuideStep, LaunchTemplate, ParsedDraft, ParsedSnippet, Runtime, TemplateValue } from "./contracts.js";
import { isIpLiteral } from "hmcp-core";
import { addressHoldsKey, addressKind, localAddressWarning, safeName } from "./draft.js";
import { dockerArgsProblem, dockerRunOptions } from "./registry-map.js";
import { loadCatalog } from "./catalog.js";

/** Setting names that hold a key. */
const SECRET_NAME = /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|(^|_)PAT($|_))/i;

/** Values that are a real key whatever they are called. */
const SECRET_VALUE = [
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^sk-[A-Za-z0-9_-]{16,}$/,
  /^sk_(live|test)_[A-Za-z0-9]{16,}$/,
  /^rk_(live|test)_[A-Za-z0-9]{16,}$/,
  /^xox[abposr]-[A-Za-z0-9-]{10,}$/,
  /^hf_[A-Za-z0-9]{20,}$/,
  /^glpat-[A-Za-z0-9_-]{16,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^ntn_[A-Za-z0-9]{20,}$/,
  /^lin_api_[A-Za-z0-9]{20,}$/,
  /^sntrys_[A-Za-z0-9_]{20,}$/,
  /^AIza[0-9A-Za-z_-]{30,}$/
];

/** A connection string with a password in it: postgresql://user:pw@host/db. */
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;

const looksLikeKey = (v: string): boolean => SECRET_VALUE.some((re) => re.test(v.trim()));

/** Text that stands for something the person has to fill in. */
function isPlaceholder(v: string): boolean {
  const t = v.trim();
  return (
    t === "" ||
    /^<[^>]+>$/.test(t) ||
    /<[A-Za-z_ -]+>/.test(t) ||
    /^\$\{[^}]+\}$/.test(t) ||
    /^\$[A-Z_][A-Z0-9_]*$/.test(t) ||
    /\{\{[^}]+\}\}/.test(t) ||
    /\bYOUR[_ -]?[A-Z0-9_ -]*/i.test(t) ||
    /\*{3,}/.test(t) ||
    /@example\.(com|org|net)\b/i.test(t) ||
    /(^|[/\\])path[/\\]to([/\\]|$)/i.test(t) ||
    /^(x{3,}|\.{3})$/i.test(t) ||
    /_here$/i.test(t) ||
    /^(token|api[_-]?key|secret|password)$/i.test(t) ||
    /:\/\/(user(name)?|you):(pass(word)?|secret)@/i.test(t)
  );
}

/** Why an address can't be kept as written: a key in it would be saved as plain text. Null when it's fine. */
export function addressKeyProblem(url: string): "userinfo" | "query" | "path" | null {
  const named = addressHoldsKey(url);
  if (named) return named;
  try {
    for (const [, v] of new URL(url).searchParams) if (looksLikeKey(v)) return "query";
  } catch {
    /* not an address */
  }
  return null;
}

/** A folder in an example ("/path/to/dir", "/Users/username/Desktop"). */
function isPlaceholderPath(v: string): boolean {
  return (
    /^(\/|~\/|[A-Za-z]:\\)/.test(v) &&
    /(\/path\/to\b|\/Users\/(username|user|you|yourname|<[^>]+>)\b|\/home\/(username|user|you)\b|\\Users\\(username|user|you)\b|\/other\/allowed|allowed\/dir|\/to\/)/i.test(v)
  );
}

interface Input {
  id: string;
  description?: string;
  password?: boolean;
}

interface Entry {
  name?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  type?: string;
  headers?: Record<string, string>;
}

/* ------------------------------------------------------------------ entry point */

export function parseSnippet(text: string): ParsedSnippet {
  const warnings: string[] = [];
  const cleaned = stripFences(text).trim();
  if (!cleaned) return { servers: [], warnings: ["Nothing was pasted."], recognisedAs: null };

  const json = tryJson(cleaned);
  if (json !== undefined) return fromJson(json, warnings);

  const lines = joinContinuations(cleaned)
    .split("\n")
    .map((l) => l.trim().replace(/^\$\s+/, "").replace(/^>\s+/, ""))
    .filter((l) => l && !l.startsWith("#"));

  const servers: ParsedDraft[] = [];
  let recognisedAs: string | null = null;
  for (const line of lines) {
    if (/^claude\s+mcp\s+add(-json)?\b/.test(line)) {
      const parsed = fromClaudeAdd(line, warnings);
      if (parsed) servers.push(parsed);
      recognisedAs ??= "a Claude Code command";
      continue;
    }
    if (/^https?:\/\/\S+$/.test(line)) {
      const parsed = build({ url: line }, warnings, {});
      if (parsed) servers.push(parsed);
      recognisedAs ??= "a server address";
      continue;
    }
    const words = tokenize(line);
    const env: Record<string, string> = {};
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) {
      const w = words.shift()!;
      const i = w.indexOf("=");
      env[w.slice(0, i)] = w.slice(i + 1);
    }
    if (words.length > 0 && RUNNERS.has(baseCommand(words[0]!))) {
      const parsed = build({ command: words[0]!, args: words.slice(1), env }, warnings, {});
      if (parsed) servers.push(parsed);
      recognisedAs ??= "a one-line command";
    }
  }
  if (servers.length === 0 && warnings.length === 0) {
    warnings.push(
      "This didn't look like setup instructions. Copy the part of the server's instructions that shows how to add it: usually a block of text containing \"mcpServers\", a line starting with npx, uvx or docker, or a web address."
    );
  }
  return { servers, warnings, recognisedAs };
}

/* ------------------------------------------------------------------ JSON */

function fromJson(json: unknown, warnings: string[]): ParsedSnippet {
  const obj = asRecord(json);
  if (!obj) return { servers: [], warnings: ["This JSON is not an object with servers in it."], recognisedAs: "JSON" };

  let table: Record<string, unknown> | undefined;
  let inputs: Input[] = [];
  let recognisedAs: string;
  const mcp = asRecord(obj["mcp"]);
  if (asRecord(obj["mcpServers"])) {
    table = asRecord(obj["mcpServers"]);
    recognisedAs = "settings for Claude Desktop or a similar app";
  } else if (mcp && asRecord(mcp["servers"])) {
    table = asRecord(mcp["servers"]);
    inputs = readInputs(mcp["inputs"]);
    recognisedAs = "VS Code settings";
  } else if (asRecord(obj["servers"])) {
    table = asRecord(obj["servers"]);
    inputs = readInputs(obj["inputs"]);
    recognisedAs = "VS Code settings";
  } else if (isEntry(obj)) {
    table = { "": obj };
    recognisedAs = "a single server entry";
  } else {
    // `"name": { "command": … }` pasted with its braces, or several of them.
    const named = Object.entries(obj).filter(([, v]) => isEntry(asRecord(v)));
    if (named.length === 0) {
      return {
        servers: [],
        warnings: ["This JSON has no servers in it: look for a block with \"command\" or \"url\"."],
        recognisedAs: "JSON"
      };
    }
    table = Object.fromEntries(named);
    recognisedAs = named.length === 1 ? "a single server entry" : "server entries";
  }

  const byId = new Map(inputs.map((i) => [i.id, i]));
  const servers: ParsedDraft[] = [];
  for (const [name, raw] of Object.entries(table ?? {})) {
    const e = asRecord(raw);
    if (!e || !isEntry(e)) {
      warnings.push(`“${name}” was skipped: it has neither a command nor an address.`);
      continue;
    }
    if (e["disabled"] === true) warnings.push(`“${name}” is switched off in what you pasted; it was read anyway.`);
    const entry: Entry = {
      ...(name ? { name } : {}),
      ...(typeof e["command"] === "string" ? { command: e["command"] } : {}),
      ...(Array.isArray(e["args"]) ? { args: e["args"].map(String) } : {}),
      ...(asRecord(e["env"]) ? { env: stringRecord(asRecord(e["env"])!) } : {}),
      ...(typeof (e["url"] ?? e["serverUrl"] ?? e["httpUrl"]) === "string" ? { url: String(e["url"] ?? e["serverUrl"] ?? e["httpUrl"]) } : {}),
      ...(typeof e["type"] === "string" ? { type: e["type"] } : {}),
      ...(asRecord(e["headers"]) ? { headers: stringRecord(asRecord(e["headers"])!) } : {})
    };
    const parsed = build(entry, warnings, Object.fromEntries(byId));
    if (parsed) servers.push(parsed);
  }
  return { servers, warnings, recognisedAs };
}

function isEntry(e: Record<string, unknown> | undefined): boolean {
  return !!e && (typeof e["command"] === "string" || typeof e["url"] === "string" || typeof e["serverUrl"] === "string" || typeof e["httpUrl"] === "string");
}

function readInputs(raw: unknown): Input[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(asRecord)
    .filter((i): i is Record<string, unknown> => !!i && typeof i["id"] === "string")
    .map((i) => ({
      id: String(i["id"]),
      ...(typeof i["description"] === "string" ? { description: i["description"] } : {}),
      ...(i["password"] === true ? { password: true } : {})
    }));
}

/** JSON with comments and trailing commas, or a `"name": {…}` fragment without its outer braces. */
function tryJson(text: string): unknown {
  if (!/^[[{"]/.test(text)) return undefined;
  const clean = stripTrailingCommas(stripComments(text));
  for (const candidate of [clean, `{${clean}}`]) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* try the next */
    }
  }
  return undefined;
}

function stripComments(s: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inString) {
      out += c;
      if (c === "\\") out += s[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return out;
}

function stripTrailingCommas(s: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inString) {
      out += c;
      if (c === "\\") out += s[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j]!)) j++;
      if (s[j] === "}" || s[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/* ------------------------------------------------------------------ command lines */

const RUNNERS = new Map<string, Runtime | null>([
  ["npx", "node"],
  ["node", "node"],
  ["bunx", null],
  ["uvx", "uv"],
  ["uv", "uv"],
  ["docker", "docker"],
  ["python", "python"],
  ["python3", "python"],
  ["pipx", "python"],
  ["deno", null]
]);

const baseCommand = (cmd: string): string => (cmd.split(/[\\/]/).pop() ?? cmd).replace(/\.(exe|cmd)$/i, "").toLowerCase();

function fromClaudeAdd(line: string, warnings: string[]): ParsedDraft | null {
  const words = tokenize(line).slice(3); // claude mcp add
  if (/^claude\s+mcp\s+add-json\b/.test(line)) {
    const name = words[0];
    const json = tryJson(words[1] ?? "");
    const parsed = fromJson({ [name ?? "server"]: json }, warnings);
    return parsed.servers[0] ?? null;
  }
  let transport = "stdio";
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const rest: string[] = [];
  let command: string[] | null = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (command) {
      command.push(w);
      continue;
    }
    if (w === "--") {
      command = [];
      continue;
    }
    const [flag, inline] = w.startsWith("--") && w.includes("=") ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w, undefined];
    const next = () => inline ?? words[++i] ?? "";
    if (flag === "--transport" || flag === "-t") transport = next();
    else if (flag === "-e" || flag === "--env") {
      const kv = next();
      const eq = kv.indexOf("=");
      if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (flag === "-H" || flag === "--header") {
      const kv = next();
      const colon = kv.indexOf(":");
      if (colon > 0) headers[kv.slice(0, colon).trim()] = kv.slice(colon + 1).trim();
    } else if (flag === "-s" || flag === "--scope" || flag === "--client-id" || flag === "--callback-port") next();
    else if (flag === "--client-secret") {
      /* takes no value on the command line */
    } else if (rest.length >= 1 && transport === "stdio" && !w.startsWith("-")) {
      // `claude mcp add name npx pkg` with no `--`: everything after the name is the command.
      command = [w];
    } else rest.push(w);
  }
  const name = rest[0];
  if (transport === "sse") {
    warnings.push(`“${name ?? "This server"}” uses an older kind of connection (SSE) that hardened-mcp does not support.`);
    return null;
  }
  if (transport === "http" || transport === "streamable-http") {
    const url = rest[1];
    if (!url) {
      warnings.push("The claude mcp add command has no address after the name.");
      return null;
    }
    return build({ ...(name ? { name } : {}), url, headers }, warnings, {});
  }
  if (!command || command.length === 0) {
    warnings.push("The claude mcp add command has no program to run after the name.");
    return null;
  }
  return build({ ...(name ? { name } : {}), command: command[0]!, args: command.slice(1), env }, warnings, {});
}

/** Shell-style words: quotes, backslash escapes, `\` line continuations. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && /["\\$`]/.test(line[i + 1] ?? "")) cur += line[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < line.length) {
      const n = line[++i]!;
      if (n !== "\n") {
        cur += n;
        has = true;
      }
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

function joinContinuations(text: string): string {
  return text.replace(/\\\r?\n\s*/g, " ").replace(/\^\r?\n\s*/g, " ");
}

function stripFences(text: string): string {
  const fence = /```[a-z]*\s*\n([\s\S]*?)```/gi;
  const blocks = [...text.matchAll(fence)].map((m) => m[1]!);
  return blocks.length > 0 ? blocks.join("\n") : text;
}

/* ------------------------------------------------------------------ building a draft */

class Fields {
  readonly list: CatalogField[] = [];
  readonly values: FieldValues = {};
  private readonly ids = new Set<string>();

  add(raw: string, field: Omit<CatalogField, "id">, value?: string | string[]): string {
    let id = raw.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (!/^[a-z]/.test(id)) id = `f_${id}`;
    let unique = id;
    for (let i = 2; this.ids.has(unique); i++) unique = `${id}_${i}`;
    this.ids.add(unique);
    this.list.push({ id: unique, ...field });
    if (value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0)) this.values[unique] = value;
    return unique;
  }
}

/** A setting (env or header) as a template value, lifting keys out. */
function settingValue(
  key: string,
  raw: string,
  fields: Fields,
  inputs: Record<string, Input>,
  where: "env" | "header",
  warnings: string[]
): TemplateValue {
  let value = raw;
  let prefix: string | undefined;
  const bearer = /^(bearer|token|basic)\s+(.+)$/i.exec(value);
  // "Sentry-Bearer ${SENTRY_ACCESS_TOKEN}": any short word in front of a placeholder is the prefix.
  const before = /^(\S[^\s]*(?:\s\S+)*?\s+)(\S+)$/.exec(value);
  if (where === "header" && bearer) {
    prefix = `${bearer[1]![0]!.toUpperCase()}${bearer[1]!.slice(1).toLowerCase()} `;
    value = bearer[2]!;
  } else if (where === "header" && before && isPlaceholder(before[2]!) && !isPlaceholder(before[1]!.trim()) && before[1]!.length <= 32) {
    prefix = before[1]!.replace(/\s+$/, " ");
    value = before[2]!;
  }
  const inputRef = /^\$\{input:([^}]+)\}$/.exec(value.trim());
  const input = inputRef ? inputs[inputRef[1]!] : undefined;
  // `${SENTRY_ACCESS_TOKEN}` / `${env:X}` / `$X`: ask for X by its own name.
  const varRef = inputRef ? undefined : /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value.trim());
  const varName = varRef ? (varRef[1] ?? varRef[2]) : undefined;
  const nameSaysKey = SECRET_NAME.test(key) || (where === "header" && /^(authorization|x-api-key|api-key)$/i.test(key));
  // A value that is itself a set of headers or a sign-in line ("Bearer ntn_…") holds a key.
  const valueCarriesKey = /\b(bearer|authorization)\b/i.test(value) || (!!varName && SECRET_NAME.test(varName));
  const valueIsKey = looksLikeKey(value) || URL_WITH_PASSWORD.test(value);
  const placeholder = isPlaceholder(value) || !!inputRef;
  const secret = nameSaysKey || valueIsKey || valueCarriesKey || input?.password === true || (!!prefix && placeholder);

  if (secret) {
    const label = input?.description ?? humanise(varName && placeholder ? varName : key);
    const help = input?.description ?? `Kept in your locked keys. Its technical name is ${key}.`;
    const id = fields.add(
      key,
      { kind: "secret", label, required: true, technical: key, help },
      placeholder ? undefined : value
    );
    return prefix ? { field: id, prefix } : { field: id };
  }
  if (placeholder) {
    const example = !inputRef && !varName && value.trim() !== "" ? value.trim() : undefined;
    const id = fields.add(key, {
      kind: "text",
      label: input?.description ?? humanise(key),
      required: true,
      technical: key,
      ...(example ? { placeholder: example } : {})
    });
    return prefix ? `${prefix}{{fields.${id}}}` : `{{fields.${id}}}`;
  }
  if (/\$\{[^}]+\}/.test(raw)) warnings.push(`The ${where === "env" ? "setting" : "header"} ${key} refers to another value with \${…}; it was kept as written.`);
  return raw;
}

function build(entry: Entry, warnings: string[], inputs: Record<string, Input>): ParsedDraft | null {
  const fields = new Fields();
  const serverName = entry.name ?? guessName(entry);
  const display = catalogDisplay(entry) ?? (entry.name ? humanise(entry.name) : (displayForAddress(entry.url) ?? localDisplay(entry) ?? humanise(serverName)));
  let launch: LaunchTemplate;
  const requires: Runtime[] = [];
  const draftWarnings: string[] = [];

  const type = (entry.type ?? "").toLowerCase();
  if (entry.url !== undefined || type === "http" || type === "sse" || type === "streamable-http" || type === "streamablehttp") {
    if (type === "sse" || (!type && /\/sse\/?$/.test(entry.url ?? ""))) {
      warnings.push(`“${display}” uses an older kind of connection (SSE) that hardened-mcp does not support. Look in its README for an address ending in /mcp.`);
      return null;
    }
    const url = entry.url ?? "";
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(url);
    } catch {
      warnings.push(`“${display}” has an address that is not complete: ${url}`);
      return null;
    }
    const keyIn = addressKeyProblem(url);
    if (keyIn === "userinfo") {
      warnings.push(`“${display}” has a name and password inside its address, which cannot be kept locked. Remove them and use a key instead.`);
      return null;
    }
    if (keyIn === "query" || keyIn === "path") {
      warnings.push(
        `“${display}” has a key inside its address${keyIn === "query" ? " (after the “?”)" : ""}, where it would be saved as plain text. ` +
          "hardened-mcp only keeps keys in the locked keys file, so this server was not added. " +
          "Check its instructions for a way to send the key as a header instead."
      );
      return null;
    }
    const headers: Record<string, TemplateValue> = {};
    for (const [k, v] of Object.entries(entry.headers ?? {})) headers[k] = settingValue(k, v, fields, inputs, "header", warnings);
    launch = { transport: "http", url, ...(Object.keys(headers).length ? { headers } : {}) };
    const kind = addressKind(parsedUrl.hostname);
    if (kind === "link-local") {
      warnings.push(`“${display}”: ${localAddressWarning(kind)}`);
      return null;
    }
    const local = localAddressWarning(kind);
    if (local) draftWarnings.push(local);
    else if (parsedUrl.protocol === "http:") draftWarnings.push("This address is not encrypted (http, not https).");
  } else {
    const command = entry.command ?? "";
    const runner = RUNNERS.get(baseCommand(command));
    if (runner) requires.push(runner);
    const docker = baseCommand(command) === "docker";
    /*
     * `docker run -e NAME=value`: the value would sit in the arguments as
     * plain text. Docker reads `-e NAME` from its own environment, so the
     * value becomes a setting (a locked key when it is one) and only the
     * name stays on the command line.
     */
    const rawArgs: string[] = [];
    const fromDocker: Record<string, string> = {};
    for (let i = 0; i < (entry.args ?? []).length; i++) {
      const a = entry.args![i]!;
      /*
       * `-e NAME=value`, `--env=NAME=value`, and `-eNAME=value` with the value
       * attached (R2 N5), and the same after Docker's combined one-letter
       * switches: `-ie NAME=value`, `-itdeNAME=value` (R2 round 3).
       */
      const glued = /^(?:--env=|-([itdP]*)e=?)([A-Za-z_][A-Za-z0-9_]*=.*)$/.exec(a);
      const alone = /^(?:--env|-([itdP]*)e)$/.exec(a);
      const pair = docker ? (glued ? glued[2]! : alone ? entry.args![i + 1] : undefined) : undefined;
      const eq = pair ? pair.indexOf("=") : -1;
      if (pair !== undefined && eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(pair.slice(0, eq))) {
        const k = pair.slice(0, eq);
        const switches = (glued ?? alone)?.[1];
        fromDocker[k] = pair.slice(eq + 1);
        if (switches) rawArgs.push(`-${switches}`);
        rawArgs.push("-e", k);
        if (!glued) i++;
        continue;
      }
      rawArgs.push(a);
    }
    const env: Record<string, TemplateValue> = {};
    for (const [k, v] of Object.entries({ ...fromDocker, ...(entry.env ?? {}) })) env[k] = settingValue(k, v, fields, inputs, "env", warnings);

    const args: string[] = [];
    let folders: string[] | null = null;
    for (let i = 0; i < rawArgs.length; i++) {
      const a = rawArgs[i]!;
      // Example folders become one folder picker, wherever they sit together.
      if (isPlaceholderPath(a) && !a.includes("=")) {
        if (!folders) {
          folders = [];
          args.push("{{...fields.folders}}");
        }
        continue;
      }
      const inline = /^(--?[A-Za-z0-9-]+=)(.*)$/.exec(a);
      const valuePart = inline ? inline[2]! : a;
      // `--api-key X` or `--api-key=X`: a key in the arguments, real or a placeholder.
      const flag = inline ? inline[1]!.slice(0, -1) : (rawArgs[i - 1] ?? "");
      const keyFlag =
        (/^--?[a-z-]*(token|api-key|apikey|secret|password)$/i.test(flag) && (inline !== null || !a.startsWith("-"))) ||
        // `--header=Authorization: Bearer …` or `--header "X-Api-Key: …"`: a key in a header given on the command line.
        (/^--?(H|header|headers)$/.test(flag) &&
          (inline !== null || !a.startsWith("-")) &&
          /^\s*([A-Za-z0-9-]*(authorization|token|key|secret|cookie|auth)[A-Za-z0-9-]*)\s*:\s*\S/i.test(valuePart));
      if (looksLikeKey(valuePart) || URL_WITH_PASSWORD.test(valuePart) || keyFlag || jsonHoldsKey(valuePart) || looksLikeKey(/^[A-Za-z_][A-Za-z0-9_]*=(.+)$/.exec(valuePart)?.[1] ?? "")) {
        warnings.push(
          `“${display}” takes a key on its command line, where it would be saved as plain text. ` +
            "hardened-mcp only keeps keys in the locked keys file, so this server was not added. " +
            "Check its README for a way to give the key as a setting (an environment variable)."
        );
        return null;
      }
      // `--repository path/to/git/repo`: an example folder after a flag is one folder to choose.
      if (/(^|[/\\])path[/\\]to([/\\]|$)/i.test(valuePart) && (inline || /^--?[A-Za-z]/.test(rawArgs[i - 1] ?? ""))) {
        const flagName = (inline ? inline[1]!.slice(0, -1) : rawArgs[i - 1]!).replace(/^-+/, "");
        const id = fields.add(flagName || "folder", {
          kind: "folder",
          label: humanise(flagName || "Folder"),
          help: `The instructions showed an example here (${valuePart}). Choose your own.`,
          required: true
        });
        args.push(inline ? `${inline[1]}{{fields.${id}}}` : `{{fields.${id}}}`);
        continue;
      }
      const inputRef = /\$\{input:([^}]+)\}/.exec(valuePart);
      if (inputRef || /^<[^>]+>$/.test(valuePart) || /^\$\{[^}]+\}$/.test(valuePart)) {
        const input = inputRef ? inputs[inputRef[1]!] : undefined;
        if (input?.password) {
          warnings.push(`“${display}” takes a key on its command line, where it would be saved as plain text, so it was not added.`);
          return null;
        }
        const raw = inputRef?.[1] ?? valuePart.replace(/[<>${}]/g, "");
        const id = fields.add(raw, { kind: "text", label: input?.description ?? humanise(raw), required: true });
        args.push(inline ? `${inline[1]}{{fields.${id}}}` : valuePart.replace(/\$\{input:[^}]+\}|^<[^>]+>$|^\$\{[^}]+\}$/, `{{fields.${id}}}`));
        continue;
      }
      args.push(a);
    }
    if (folders) {
      fields.add("folders", {
        kind: "folders",
        label: "Folders the server may use",
        help: "The README showed example folders here. Pick your own.",
        required: true
      });
    }
    if (docker) {
      // Read as Docker reads them: `-v/:/host` and `-itv /:/host` are mounts too (R2 N2).
      const mounts = dockerRunOptions(args).flatMap(({ flag, value }) => {
        if (flag === "-v" || flag === "--volume") return [value];
        if (flag === "--mount") return [/(?:^|,)(?:source|src)=([^,]+)/.exec(value)?.[1] ?? "/"];
        return [];
      });
      // A named volume ("claude-memory:/app/dist") is Docker's own storage, not a folder of yours.
      if (mounts.some((m) => /^([/~.]|[A-Za-z]:[\\/]|\$)/.test(m))) {
        draftWarnings.push("This runs in Docker with folders of this computer mounted into it. Check the folder paths in the command before testing.");
      }
      const risky = dockerArgsProblem(args);
      if (risky) draftWarnings.push(risky);
    }
    launch = { transport: "stdio", command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}) };
    if (baseCommand(command) === "cmd") draftWarnings.push("This was written for Windows (cmd /c).");
  }

  const guide: GuideStep[] = [
    {
      title: "Check what was found",
      body:
        "These settings were read from what you pasted. Anything that looked like a key is now in a locked field " +
        "and will be kept in the locked keys file, never in a settings file."
    },
    // Only when there is something to fill in: "Fill in any empty boxes" above "Nothing to fill in" contradicted itself (UT6).
    ...(fields.list.length > 0
      ? [{ title: "Fill in what is missing", body: "Fill in any empty boxes, then click **Test it**. Nothing is saved until you press Save and turn on." }]
      : [{ title: "Test it", body: "Click **Test it** to see what it can do. Nothing is saved until you press Save and turn on." }])
  ];
  const draft: DraftServer = {
    source: { kind: "paste" },
    name: safeName(serverName),
    displayName: display,
    launch,
    fields: fields.list,
    guide,
    requires,
    warnings: draftWarnings
  };
  return { draft, values: fields.values };
}

/** A name from what runs: "@modelcontextprotocol/server-filesystem" -> "filesystem". */
function guessName(entry: Entry): string {
  if (entry.url) {
    try {
      const hostname = new URL(entry.url).hostname.replace(/^\[|\]$/g, "");
      // "127" is no name: a server on an address gets one that says where it is.
      if (addressKind(hostname) === "loopback" || isIpLiteral(hostname)) {
        return addressKind(hostname) === "loopback" ? "local_server" : safeName(`server_${hostname}`);
      }
      const host = hostname.split(".").filter((p) => !["mcp", "www", "api", "com", "dev", "app", "io", "co", "ai", "org", "net"].includes(p));
      return host[0] ?? "server";
    } catch {
      return "server";
    }
  }
  const words = [entry.command ?? "", ...(entry.args ?? [])];
  // `node -e <code>` / `python -c <code>`: the code is not a name.
  const skip = new Set(words.flatMap((w, i) => (/^(-e|--eval|-c|-p|--print)$/.test(w) ? [i + 1] : [])));
  const pkg = words.find(
    (w, i) =>
      i > 0 && !skip.has(i) && !w.startsWith("-") && !["run", "x", "dlx", "exec", "tool"].includes(w) && /[a-z]/i.test(w) && !w.includes("=") && !w.startsWith("/")
  );
  const spec = (pkg ?? entry.command ?? "server").replace(/(.)[@:]v?[\d.]+.*$/, "$1").replace(/==.*$/, "");
  let base = spec
    .split("/")
    .pop()!
    .replace(/^(mcp-server-|server-)/, "")
    .replace(/(-mcp-server|-mcp)$/, "");
  // "@stripe/mcp": the scope is the name.
  if (/^(mcp|server|mcp-server)?$/i.test(base) && spec.startsWith("@") && spec.includes("/")) base = spec.slice(1, spec.indexOf("/"));
  return base || "server";
}

/** Programs that run a script rather than being the server themselves. */
const INTERPRETERS = new Set(["node", "nodejs", "python", "python3", "bun", "deno", "sh", "bash", "zsh", "ruby", "php", "java"]);

/**
 * A server started by a script on this computer: its script's name ("Weather
 * server" for `node ./weather-server.js`), or "Server on this computer" when
 * it is code typed on the command line (`node -e …`), never "Node" (UT6).
 */
function localDisplay(entry: Entry): string | undefined {
  const command = baseCommand(entry.command ?? "");
  if (!INTERPRETERS.has(command)) return undefined;
  const script = (entry.args ?? []).find((a) => /\.(c?m?js|ts|py|rb|php|sh|jar)$/i.test(a));
  if (script) {
    const name = script.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");
    if (!/^(index|main|server|app|cli)$/i.test(name)) return humanise(name);
  }
  return "Server on this computer";
}

/**
 * A pasted server that is one of the catalog's, by the package it runs: the
 * name the catalog gives it ("Files on this computer", not "Filesystem", UT6),
 * unless the person named it something of their own.
 */
function catalogDisplay(entry: Entry): string | undefined {
  if (entry.url !== undefined) return undefined;
  const words = [entry.command ?? "", ...(entry.args ?? [])];
  const pkgOf = (w: string) => w.replace(/(.)@v?[\d.]+.*$/, "$1").replace(/==.*$/, "");
  try {
    for (const c of loadCatalog()) {
      for (const v of c.variants) {
        const launch = v.launch as { transport: string; command?: string; args?: string[] };
        if (launch.transport !== "stdio") continue;
        const pkg = (launch.args ?? []).find((a) => !a.startsWith("-") && !a.includes("{{") && /[a-z]/i.test(a) && /[@/]|^mcp-|-mcp|server/.test(a));
        if (!pkg || !words.some((w) => pkgOf(w) === pkgOf(pkg))) continue;
        if (entry.name && ![c.id, guessName(entry)].includes(entry.name.toLowerCase())) return undefined;
        return c.name;
      }
    }
  } catch {
    /* without the catalog, the name from what runs */
  }
  return undefined;
}

/** A pasted address's display name: where it is, as written ("context7.com", "Server on this computer, port 3845"). */
function displayForAddress(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    const hostname = u.hostname.replace(/^\[|\]$/g, "");
    if (addressKind(hostname) === "loopback") {
      return u.port ? `Server on this computer (port ${u.port})` : "Server on this computer";
    }
    if (isIpLiteral(hostname)) return `Server at ${u.host}`;
    return hostname.replace(/^(www|mcp|api)\./, "");
  } catch {
    return undefined;
  }
}

/** Words as people write them: the casing a README uses for well-known names. */
const PROPER: Record<string, string> = {
  api: "API",
  apis: "APIs",
  url: "URL",
  id: "ID",
  mcp: "MCP",
  pat: "PAT",
  ssh: "SSH",
  sql: "SQL",
  http: "HTTP",
  https: "HTTPS",
  json: "JSON",
  aws: "AWS",
  oauth: "OAuth",
  github: "GitHub",
  gitlab: "GitLab",
  openai: "OpenAI",
  postgresql: "PostgreSQL",
  mongodb: "MongoDB",
  youtube: "YouTube",
  hubspot: "HubSpot",
  clickup: "ClickUp"
};

function humanise(name: string): string {
  const t = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  if (!t) return name;
  const words = t.split(/\s+/).map((w) => PROPER[w] ?? w);
  const first = words[0]!;
  words[0] = PROPER[first.toLowerCase()] ? first : first[0]!.toUpperCase() + first.slice(1);
  return words.join(" ");
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function stringRecord(r: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(r)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  return out;
}

/**
 * A key inside a JSON argument: `--config={"apiKey":"sk-…"}` (R2 round 3).
 * Only for a value that is JSON-shaped, so an ordinary path or word is never
 * split up and read as a key.
 */
function jsonHoldsKey(value: string): boolean {
  const v = value.trim();
  if (!/^[[{]/.test(v)) return false;
  if (/"[^"]*(api[_-]?key|token|secret|password|passwd|credential|auth)[^"]*"\s*:\s*"[^"\s]{4,}"/i.test(v)) return true;
  return (v.match(/"([^"]*)"/g) ?? []).some((quoted) => looksLikeKey(quoted.slice(1, -1)));
}
