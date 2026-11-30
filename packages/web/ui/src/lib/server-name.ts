/*
 * A connected server's name as a person reads it. Plain data only, so vitest
 * can load it under node.
 *
 * The rule, in order:
 *
 * 1. The name the console worked out for it (`displayNames` from GET
 *    /api/v1/servers, by packages/web/src/model/server-names.ts): the
 *    catalog's own name when it recognised the server as one of ours
 *    ("github" → "GitHub", "brave_search" → "Brave Search", "github_2" →
 *    "GitHub 2"), or, for a server brought in from a Claude Desktop
 *    extension, the name Claude shows for that extension
 *    ("dev_mode_mcp_server_dxt" → "Figma").
 * 2. Otherwise the id made readable, the way the add flow already titles a
 *    public-list server ("playwright-stealth" → "Playwright stealth"):
 *    `-`, `_` and `.` become spaces and the first letter is a capital. A few
 *    short words that mean nothing on their own are spelled out or written
 *    the way people write them ("fs_local" → "Files local", "my_api" →
 *    "My API"), so nobody reads "Fs local".
 *
 * The id itself stays the server's identity: pages show it beside the name
 * in small grey text where it helps tell two servers apart, and every link,
 * key and setting still uses it.
 */

/** Short words in ids, as a person writes them. */
const WORDS: Record<string, string> = {
  fs: "files",
  gh: "GitHub",
  github: "GitHub",
  gitlab: "GitLab",
  db: "database",
  pg: "Postgres",
  mcp: "MCP",
  api: "API",
  ai: "AI",
  aws: "AWS",
  gcp: "GCP",
  sql: "SQL",
  http: "HTTP",
  url: "URL",
  ui: "UI"
};

/** "fs_local" → "Files local", "notes" → "Notes", "brave_search" → "Brave search". */
export function readableServerId(id: string): string {
  const words = id.split(/[-_.\s]+/).filter(Boolean);
  if (words.length === 0) return id;
  const out = words.map((w) => WORDS[w.toLowerCase()] ?? w).join(" ");
  return out[0]!.toUpperCase() + out.slice(1);
}

/** The name to show for server `id`, given the names the console worked out (if any). */
export function serverName(id: string, displayNames?: Readonly<Record<string, string>> | null): string {
  const known = displayNames?.[id];
  return known && known.trim() ? known : readableServerId(id);
}

/** Whether showing the id beside the name adds anything: not when they read the same. */
export function idWorthShowing(id: string, name: string): boolean {
  return id.toLowerCase() !== name.toLowerCase();
}
