import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  desktopFolder,
  loadCatalog,
  MAX_EXTENSION_MANIFEST_BYTES,
  safeName,
  type CatalogEntry,
  type LaunchTemplate,
  type Upstream
} from "hmcp-gateway";

/*
 * The name a person knows a connected server by, when it is one of ours.
 *
 * A server's id (`github`, `brave_search`, `fs_local`) is what the settings
 * file and the tool names use. The console shows a person "GitHub" instead,
 * and it can only say that truthfully for a server it recognises: the catalog
 * is the one list of names we wrote ourselves. A server gets a catalog name
 * only when what it runs matches one of that entry's options: the same
 * package or container image, or the same web address. An id alone is never
 * enough, or a server of anyone's making called `github` would be shown as
 * GitHub's own. Anything else gets no name here (the console then makes the
 * id readable on its own; see ui/src/lib/server-name.ts).
 *
 * Among the entries whose launch fits:
 * 1. The one the id names. Adding a server from the catalog names it after
 *    the entry, with `_2`, `_3` for a second and third copy ("GitHub 2").
 * 2. Otherwise, for a server brought in from an AI app's own settings under a
 *    name of its own, the only entry that fits. Two or more fitting means no
 *    name, so a guess never gives a server someone else's name.
 *
 * A server brought in from a Claude Desktop extension that the catalog does
 * not know is named as Claude names the extension ("Figma"), from the
 * extension's own manifest: see `extensionNameFor`.
 *
 * Read-only: nothing here changes what runs or what any rule matches.
 */

/** Lower-case, no query or fragment, no trailing slash: two spellings of one address compare equal. */
function normalUrl(url: string): string {
  return url.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
}

/** A package or image name without its version: "@scope/pkg@1.2" → "@scope/pkg", "ghcr.io/x/y:latest" → "ghcr.io/x/y". */
function bare(arg: string): string {
  let s = arg;
  const at = s.lastIndexOf("@");
  if (at > 0) s = s.slice(0, at);
  const colon = s.lastIndexOf(":");
  if (s.includes("/") && colon > s.lastIndexOf("/")) s = s.slice(0, colon);
  return s.toLowerCase();
}

/** The arguments that say which program this is (a package or an image), not how it is run. */
function distinctive(args: readonly string[]): string[] {
  return args.filter((a) => !a.includes("{{") && !a.startsWith("-") && /[@/]|mcp/i.test(a)).map(bare);
}

function launchMatches(launch: LaunchTemplate, upstream: Upstream): boolean {
  if (launch.transport === "http") {
    if (upstream.transport !== "http") return false;
    const cut = launch.url.indexOf("{{");
    const have = normalUrl(upstream.url);
    if (cut < 0) return have === normalUrl(launch.url);
    const prefix = normalUrl(launch.url.slice(0, cut));
    // A template needs a fixed host and path before its first field to say anything.
    return /^https?:\/\/[^/]+\/./.test(prefix) && have.startsWith(prefix);
  }
  if (upstream.transport !== "stdio") return false;
  const want = distinctive(launch.args ?? []);
  if (want.length === 0) return false;
  const have = new Set(upstream.args.map(bare));
  return want.every((w) => have.has(w));
}

/** The catalog's name for this server, or null when it isn't one the catalog knows. */
export function catalogNameFor(upstream: Upstream, catalog: readonly CatalogEntry[]): string | null {
  // What it runs always has to match: a server of one's own called `github` is not GitHub's.
  const fits = catalog.filter((e) => e.variants.some((v) => launchMatches(v.launch, upstream)));
  const exact = fits.find((e) => safeName(e.id) === upstream.name);
  if (exact) return exact.name;
  const numbered = /^(.+)_(\d+)$/.exec(upstream.name);
  const copy = numbered ? fits.find((e) => safeName(e.id) === numbered[1]) : undefined;
  if (copy) return `${copy.name} ${numbered![2]}`;
  return fits.length === 1 ? fits[0]!.name : null;
}

/** Claude's id for an extension, which names its folder: plain characters only. */
const EXTENSION_ID = /^[A-Za-z0-9._-]+$/;
/** The longest extension name shown, in characters; a manifest is another program's file. */
const MAX_EXTENSION_NAME = 80;

/**
 * The name Claude Desktop shows for the extension this server was brought in
 * from, or null when it isn't one.
 *
 * Bringing an extension in names its server after the manifest's short name
 * (`dev_mode_mcp_server_dxt`) and starts it in the extension's own folder,
 * `Claude Extensions/<id>/` in Claude Desktop's folder. A server started in
 * exactly such a folder is that extension, so the manifest's `display_name`
 * there is its name. Only the server's folder is looked at to find it --
 * never its settings, arguments or keys -- and only the display name is read
 * back, with control and formatting characters taken out and capped. A
 * manifest that isn't a plain file, or is too large, is not read. Nothing is
 * stored, so a toolbox filled before this is named the same way.
 */
export function extensionNameFor(upstream: Upstream, extensionsDir: string): string | null {
  if (upstream.transport !== "stdio" || upstream.cwd === undefined) return null;
  const dir = resolve(upstream.cwd);
  if (dirname(dir) !== resolve(extensionsDir) || !EXTENSION_ID.test(basename(dir))) return null;
  let manifest: unknown;
  try {
    const path = join(dir, "manifest.json");
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_EXTENSION_MANIFEST_BYTES) return null;
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const raw = typeof manifest === "object" && manifest !== null ? (manifest as { display_name?: unknown }).display_name : undefined;
  if (typeof raw !== "string") return null;
  // Control and invisible formatting characters (line breaks, direction overrides) become spaces.
  const flat = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  // Cut by character, not by UTF-16 unit, so an emoji is never split in half.
  const chars = Array.from(flat);
  return chars.length > MAX_EXTENSION_NAME ? `${chars.slice(0, MAX_EXTENSION_NAME - 1).join("")}\u2026` : flat;
}

/** Where Claude Desktop keeps its extensions, or null when that can't be worked out. A path only: nothing is read. */
function defaultExtensionsDir(): string | null {
  try {
    return join(desktopFolder(), "Claude Extensions");
  } catch {
    return null;
  }
}

/**
 * `{ id: name }` for the servers the catalog recognises, and for those
 * brought in from a Claude Desktop extension; the others are left out. Never
 * throws: a catalog that cannot be read means no catalog names, not a server
 * list that fails to load.
 */
export function serverDisplayNames(
  upstreams: readonly Upstream[],
  catalog?: readonly CatalogEntry[],
  extensionsDir: string | null = defaultExtensionsDir()
): Record<string, string> {
  let entries: readonly CatalogEntry[];
  try {
    entries = catalog ?? loadCatalog();
  } catch {
    entries = [];
  }
  const out: Record<string, string> = {};
  for (const u of upstreams) {
    const name = catalogNameFor(u, entries) ?? (extensionsDir !== null ? extensionNameFor(u, extensionsDir) : null);
    if (name) out[u.name] = name;
  }
  return out;
}
