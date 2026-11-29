import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";

/**
 * Codex's `config.toml` (shared with the ChatGPT desktop app): reading it,
 * and changing only the MCP server tables in it.
 *
 * The TOML library is used to read, never to write. Writing a whole TOML
 * document back from its parsed value loses every comment and all of the
 * person's layout, in a file they edit by hand. So every change here is a
 * cut or an append on the file's own text: a server's table (and its
 * `[mcp_servers.<name>.*]` sub-tables) removed, or a new table added at the
 * end. After each change the result is read again and must equal the
 * original with exactly that change, or nothing is written.
 *
 * A file whose servers are written in a form these cuts cannot handle safely
 * -- an inline table, dotted keys, an array of tables, a server split across
 * the file -- can be read and listed, but is refused for editing.
 */

export class TomlEditError extends Error {}

/** The file as a plain JSON value: no null prototypes, dates as their TOML text. */
export function parseToml(text: string): Record<string, unknown> {
  return JSON.parse(JSON.stringify(parse(text))) as Record<string, unknown>;
}

interface Header {
  readonly start: number;
  /** Just past the header's line, newline included. */
  readonly end: number;
  readonly path: readonly string[];
  readonly array: boolean;
}

interface KeyLine {
  readonly start: number;
  /** Just past the last line of its value, newline included. */
  readonly end: number;
  readonly path: readonly string[];
  /** The table it sits in; null for the top of the file. */
  readonly table: readonly string[] | null;
}

interface Layout {
  readonly headers: readonly Header[];
  readonly keys: readonly KeyLine[];
}

const SERVERS = "mcp_servers";
const BOM = "﻿";

function lineEnd(text: string, i: number): number {
  const nl = text.indexOf("\n", i);
  return nl === -1 ? text.length : nl + 1;
}

function skipBlanks(text: string, i: number): number {
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  return i;
}

/** Where a string starting at `i` ends, or -1 when no string starts there. */
function stringEnd(text: string, i: number): number {
  if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
    const quote = text[i]!;
    const close = quote.repeat(3);
    let j = i + 3;
    while (j < text.length) {
      if (quote === '"' && text[j] === "\\") {
        j += 2;
        continue;
      }
      if (text.startsWith(close, j)) {
        j += 3;
        // Up to two quotes may sit right before the closing three.
        for (let k = 0; k < 2 && text[j] === quote; k++) j++;
        return j;
      }
      j++;
    }
    throw new TomlEditError("a multi-line string is not closed");
  }
  if (text[i] === '"') {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  if (text[i] === "'") {
    const close = text.indexOf("'", i + 1);
    if (close === -1) throw new TomlEditError("a string is not closed");
    return close + 1;
  }
  return -1;
}

function unescapeBasic(body: string): string {
  return body.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e: string) => {
    if (e[0] === "u" || e[0] === "U") return String.fromCodePoint(parseInt(e.slice(1), 16));
    const map: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\u001b", '"': '"', "\\": "\\" };
    return map[e] ?? e;
  });
}

/** A dotted key starting at `i`: its segments, and where it ends. */
function readKey(text: string, i: number): { path: string[]; next: number } {
  const path: string[] = [];
  for (;;) {
    i = skipBlanks(text, i);
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = stringEnd(text, i);
      const body = text.slice(i + 1, end - 1);
      path.push(c === '"' ? unescapeBasic(body) : body);
      i = end;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 256));
      if (!m) throw new TomlEditError("a key could not be read");
      path.push(m[0]);
      i += m[0].length;
    }
    i = skipBlanks(text, i);
    if (text[i] !== ".") return { path, next: i };
    i++;
  }
}

/** Where the value starting at `i` ends: strings, arrays and inline tables over any number of lines. */
function valueEnd(text: string, i: number): number {
  i = skipBlanks(text, i);
  const asString = stringEnd(text, i);
  if (asString !== -1) return asString;
  if (text[i] === "[" || text[i] === "{") {
    let depth = 0;
    while (i < text.length) {
      const s = stringEnd(text, i);
      if (s !== -1) {
        i = s;
        continue;
      }
      const c = text[i]!;
      if (c === "#") {
        i = lineEnd(text, i);
        continue;
      }
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    throw new TomlEditError("an array or inline table is not closed");
  }
  while (i < text.length && !/[\s#]/.test(text[i]!)) i++;
  return i;
}

/** Every table header and every key line, with where each one sits in the text. */
function scan(text: string): Layout {
  const headers: Header[] = [];
  const keys: KeyLine[] = [];
  let table: string[] | null = null;
  // A byte-order mark some editors put first is not part of the first line.
  let i = text.startsWith(BOM) ? 1 : 0;
  while (i < text.length) {
    const start = i;
    i = skipBlanks(text, i);
    const c = text[i];
    if (c === undefined) break;
    if (c === "\n" || c === "\r" || c === "#") {
      i = lineEnd(text, i);
      continue;
    }
    if (c === "[") {
      const array = text[i + 1] === "[";
      const key = readKey(text, i + (array ? 2 : 1));
      i = skipBlanks(text, key.next);
      if (!text.startsWith(array ? "]]" : "]", i)) throw new TomlEditError("a table header could not be read");
      i = lineEnd(text, i);
      headers.push({ start, end: i, path: key.path, array });
      table = key.path;
      continue;
    }
    const key = readKey(text, i);
    i = skipBlanks(text, key.next);
    if (text[i] !== "=") throw new TomlEditError("a line could not be read");
    i = lineEnd(text, valueEnd(text, i + 1));
    keys.push({ start, end: i, path: key.path, table });
  }
  return { headers, keys };
}

const isServerHeader = (h: Header, name?: string): boolean =>
  h.path[0] === SERVERS && h.path.length >= 2 && (name === undefined || h.path[1] === name);

/**
 * Why this file's servers cannot be changed by cutting and appending text, or
 * null when they can. Names a form, never a value.
 */
export function tomlEditProblem(text: string): string | null {
  let layout: Layout;
  try {
    parse(text);
    layout = scan(text);
  } catch {
    return "the file could not be read closely enough to change it safely";
  }
  if (layout.headers.some((h) => h.array && h.path[0] === SERVERS)) {
    return "its MCP servers are written as a list of tables ([[mcp_servers]])";
  }
  if (layout.keys.some((k) => k.table === null && k.path[0] === SERVERS)) {
    return "its MCP servers are written on one line (mcp_servers = { ... } or mcp_servers.<name>.<setting> = ...)";
  }
  if (layout.keys.some((k) => k.table !== null && k.table.length === 1 && k.table[0] === SERVERS)) {
    return "its MCP servers are written as keys inside [mcp_servers] rather than as [mcp_servers.<name>] tables";
  }
  const names = new Set(layout.headers.filter((h) => isServerHeader(h)).map((h) => h.path[1]!));
  for (const name of names) {
    const at = layout.headers.flatMap((h, i) => (isServerHeader(h, name) ? [i] : []));
    if (at[at.length - 1]! - at[0]! + 1 !== at.length) {
      return `the settings of the server "${name}" are split across the file`;
    }
  }
  return null;
}

/** The text range of one server's tables, from its first header to the end of its last setting. */
function serverRange(text: string, layout: Layout, name: string): [number, number] {
  const at = layout.headers.flatMap((h, i) => (isServerHeader(h, name) ? [i] : []));
  if (at.length === 0) throw new TomlEditError(`the server "${name}" has no [mcp_servers.${name}] table to remove`);
  const first = layout.headers[at[0]!]!;
  const next = layout.headers[at[at.length - 1]! + 1];
  const limit = next ? next.start : text.length;
  // Comments and blank lines after its last setting are left: they may be about what follows.
  let end = first.end;
  for (const item of [...layout.headers, ...layout.keys]) {
    if (item.start >= first.start && item.start < limit) end = Math.max(end, item.end);
  }
  return [first.start, end];
}

/* ------------------------------------------------------------ the writer */

/** A TOML basic string: quotes, backslashes and control characters escaped. */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** A key, bare when TOML allows it and quoted otherwise. */
export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function inlineValue(value: unknown): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(inlineValue).join(", ")}]`;
  if (isRecord(value)) {
    const body = Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${inlineValue(v)}`);
    return body.length === 0 ? "{}" : `{ ${body.join(", ")} }`;
  }
  throw new TomlEditError("a setting has a value that cannot be written as TOML");
}

/** `[a.b]` with its plain settings, then each table-valued setting as a `[a.b.<key>]` of its own. */
export function tomlTable(path: readonly string[], value: Record<string, unknown>, eol = "\n"): string {
  const lines = [`[${path.map(tomlKey).join(".")}]`];
  const subs: [string, Record<string, unknown>][] = [];
  for (const [key, v] of Object.entries(value)) {
    if (isRecord(v)) subs.push([key, v]);
    else lines.push(`${tomlKey(key)} = ${inlineValue(v)}`);
  }
  let out = lines.join(eol) + eol;
  for (const [key, v] of subs) out += eol + tomlTable([...path, key], v, eol);
  return out;
}

/* -------------------------------------------------------------- the edit */

/** Whether two read TOML documents say the same, a missing `mcp_servers` and an empty one being the same. */
export function sameToml(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return false;
  return isDeepStrictEqual(withoutEmptyServers(a), withoutEmptyServers(b));
}

function withoutEmptyServers(doc: Record<string, unknown>): Record<string, unknown> {
  const servers = doc[SERVERS];
  if (!isRecord(servers) || Object.keys(servers).length > 0) return doc;
  const rest = { ...doc };
  delete rest[SERVERS];
  return rest;
}

/**
 * The file's text with its servers changed from `current` to `next`: each
 * server that went or changed has its tables cut out, each one that is new
 * or changed is appended at the end. Everything else is the file's own bytes.
 *
 * Refuses, with nothing written by the caller, when the servers are in a form
 * this cannot cut safely or when the result does not read back as exactly
 * the intended change.
 */
export function editTomlServers(text: string, next: Record<string, unknown>): string {
  const problem = tomlEditProblem(text);
  if (problem) throw new TomlEditError(problem);
  const original = parseToml(text);
  const current = isRecord(original[SERVERS]) ? (original[SERVERS] as Record<string, unknown>) : {};
  const changed = (name: string) => !isDeepStrictEqual(current[name], JSON.parse(JSON.stringify(next[name] ?? null)));
  const remove = Object.keys(current).filter((name) => !(name in next) || changed(name));
  const add = Object.keys(next).filter((name) => !(name in current) || changed(name));

  const layout = scan(text);
  const ranges = remove.map((name) => serverRange(text, layout, name)).sort((a, b) => b[0] - a[0]);
  // A byte-order mark stays first in the file, whatever is cut or added.
  const bom = text.startsWith(BOM) ? BOM : "";
  let out = text;
  for (const [start, end] of ranges) {
    const before = out.slice(0, start);
    let after = out.slice(end);
    // One blank line is enough where two tables used to meet around this one.
    if (before === bom) after = after.replace(/^(\r?\n)+/, "");
    else if (/\n\r?\n$/.test(before)) after = after.replace(/^\r?\n/, "");
    // The blank line an append put before a table that was last in the file goes with it.
    out = after === "" ? before.replace(/(\n)\r?\n$/, "$1") : before + after;
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const name of add) {
    const value = next[name];
    if (!isRecord(value)) throw new TomlEditError(`the server "${name}" is not a table of settings`);
    if (out.slice(bom.length).trim() !== "") {
      if (!out.endsWith("\n")) out += eol;
      if (!out.endsWith(`${eol}${eol}`)) out += eol;
    } else {
      out = bom;
    }
    out += tomlTable([SERVERS, name], value, eol);
  }

  let reread: Record<string, unknown>;
  try {
    reread = parseToml(out);
  } catch {
    throw new TomlEditError("the changed file would not read back, so nothing was changed");
  }
  const expected = { ...original, [SERVERS]: JSON.parse(JSON.stringify(next)) as unknown };
  if (!isDeepStrictEqual(withoutEmptyServers(reread), withoutEmptyServers(expected))) {
    throw new TomlEditError("the changed file would not read back as exactly the intended change, so nothing was changed");
  }
  return out;
}
