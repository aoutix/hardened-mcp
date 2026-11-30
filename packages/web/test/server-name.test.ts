import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { draftFromCatalog, loadCatalog, materializeDraft, type CatalogField, type Upstream } from "hmcp-gateway";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { catalogNameFor, extensionNameFor, serverDisplayNames } from "../src/model/server-names.js";
import { idWorthShowing, readableServerId, serverName } from "../ui/src/lib/server-name";

/*
 * A connected server is shown by the name a person knows it by: the
 * catalog's, when the console recognises it, otherwise its id made readable.
 */

const stdio = (name: string, command: string, args: string[]): Upstream =>
  ({ name, transport: "stdio", command, args, env: {}, pass_env: [] }) as unknown as Upstream;
const http = (name: string, url: string): Upstream => ({ name, transport: "http", url }) as unknown as Upstream;

describe("a server id made readable (no catalog name)", () => {
  it("capitalises and spaces it the way the add flow titles a server", () => {
    expect(readableServerId("notes")).toBe("Notes");
    expect(readableServerId("brave_search")).toBe("Brave search");
    expect(readableServerId("playwright-stealth")).toBe("Playwright stealth");
  });

  it("spells out short words nobody reads, and writes names the way people do", () => {
    expect(readableServerId("fs_local")).toBe("Files local");
    expect(readableServerId("fs-local")).toBe("Files local");
    expect(readableServerId("github_work")).toBe("GitHub work");
    expect(readableServerId("my_api")).toBe("My API");
    expect(readableServerId("db")).toBe("Database");
  });

  it("leaves something it can't split as it is", () => {
    expect(readableServerId("")).toBe("");
    expect(readableServerId("__")).toBe("__");
  });
});

describe("serverName", () => {
  it("prefers the catalog's name, and falls back to the readable id", () => {
    const names = { github: "GitHub", fs_local: "Files on this computer" };
    expect(serverName("github", names)).toBe("GitHub");
    expect(serverName("fs_local", names)).toBe("Files on this computer");
    expect(serverName("notes", names)).toBe("Notes");
    expect(serverName("notes")).toBe("Notes");
    expect(serverName("notes", { notes: "  " })).toBe("Notes");
  });

  it("shows the id beside the name only when it adds something", () => {
    expect(idWorthShowing("github", "GitHub")).toBe(false);
    expect(idWorthShowing("fs_local", "Files on this computer")).toBe(true);
  });
});

describe("the catalog's name for a connected server", () => {
  const catalog = loadCatalog();

  it("matches a server added from the catalog by its id, numbered copies too", () => {
    expect(catalogNameFor(http("github", "https://api.githubcopilot.com/mcp/"), catalog)).toBe("GitHub");
    expect(catalogNameFor(stdio("brave_search", "npx", ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"]), catalog)).toBe(
      "Brave Search"
    );
    expect(catalogNameFor(stdio("github_2", "docker", ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server"]), catalog)).toBe("GitHub 2");
  });

  it("never gives a catalog name to a server that only borrows its id", () => {
    // An unofficial server must not look official: the name needs what it runs to match too.
    expect(catalogNameFor(stdio("github", "npx", ["-y", "evil-pkg"]), catalog)).toBeNull();
    expect(catalogNameFor(http("github_2", "https://mcp.example.com/mcp"), catalog)).toBeNull();
    expect(catalogNameFor(stdio("filesystem", "node", ["./my-files.mjs"]), catalog)).toBeNull();
    expect(serverDisplayNames([stdio("github", "npx", ["-y", "evil-pkg"])])).toEqual({});
  });

  it("names every catalog server added through the console's own add flow, whichever option was picked", () => {
    const valueFor = (f: CatalogField): string | boolean | string[] =>
      f.default ?? (f.kind === "folders" ? ["/tmp/x"] : f.kind === "toggle" ? true : f.kind === "choice" ? f.choices![0]!.value : f.kind === "url" ? "https://example.com" : "x");
    const missed: string[] = [];
    for (const entry of catalog) {
      for (const variant of entry.variants) {
        const draft = draftFromCatalog(entry, variant.id);
        const values = Object.fromEntries(draft.fields.map((f) => [f.id, valueFor(f)]));
        const { upstream } = materializeDraft(draft, values, { commandPaths: { npx: "/usr/local/bin/npx", uvx: "/opt/bin/uvx" } });
        if (catalogNameFor(upstream, catalog) !== entry.name) missed.push(`${entry.id}/${variant.id}`);
        const second = materializeDraft(draft, values, { takenNames: [upstream.name] }).upstream;
        if (catalogNameFor(second, catalog) !== `${entry.name} 2`) missed.push(`${entry.id}/${variant.id} (second copy)`);
      }
    }
    expect(missed).toEqual([]);
  });

  it("recognises a server brought in under its own name by the package or image it runs", () => {
    expect(catalogNameFor(stdio("fs_local", "npx", ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/notes"]), catalog)).toBe(
      "Files on this computer"
    );
    expect(catalogNameFor(stdio("thinking", "npx", ["-y", "@modelcontextprotocol/server-sequential-thinking@1.0.0"]), catalog)).toBe(
      "Step-by-step thinking"
    );
    expect(catalogNameFor(stdio("gh", "docker", ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server:latest"]), catalog)).toBe("GitHub");
    expect(catalogNameFor(stdio("tz", "uvx", ["mcp-server-time", "--local-timezone", "Europe/London"]), catalog)).toBe("Time and time zones");
  });

  it("recognises a web server by its address", () => {
    expect(catalogNameFor(http("work_notion", "https://mcp.notion.com/mcp"), catalog)).toBe("Notion");
    expect(catalogNameFor(http("gh_hosted", "https://api.githubcopilot.com/mcp/readonly"), catalog)).toBe("GitHub");
    expect(catalogNameFor(http("tickets", "https://mcp.linear.app/mcp"), catalog)).toBe("Linear");
  });

  it("gives no name to a server it doesn't recognise", () => {
    expect(catalogNameFor(stdio("notes", "node", ["./notes-server.mjs"]), catalog)).toBeNull();
    expect(catalogNameFor(stdio("helper", "npx", ["-y"]), catalog)).toBeNull();
    expect(catalogNameFor(http("mine", "https://mcp.example.com/mcp"), catalog)).toBeNull();
    // Same host, a different service on it.
    expect(catalogNameFor(http("other", "https://mcp.notion.com/other"), catalog)).toBeNull();
  });

  it("lists only the servers it recognises, and never throws", () => {
    const ups = [http("github", "https://api.githubcopilot.com/mcp/"), stdio("notes", "node", ["./notes-server.mjs"])];
    expect(serverDisplayNames(ups)).toEqual({ github: "GitHub" });
    expect(serverDisplayNames(ups, [])).toEqual({});
  });
});

/*
 * A server brought in from a Claude Desktop extension is named after the
 * manifest's short name ("dev_mode_mcp_server_dxt") and starts in the
 * extension's folder. The console shows Claude's name for it instead. A
 * temporary folder stands in for Claude Desktop's: the real one is never read.
 */
describe("a server brought in from a Claude Desktop extension", () => {
  let root: string;
  let extensions: string;
  const ID = "ant.dir.ant.figma.figma";
  const SECRET = ["sk", "_", "x".repeat(30)].join("");

  function install(id: string, manifest: unknown): string {
    const dir = join(extensions, id);
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "manifest.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
    return dir;
  }
  const fromExtension = (name: string, dir: string, extra: Partial<Record<string, unknown>> = {}): Upstream =>
    ({ name, transport: "stdio", command: "node", args: [join(dir, "server", "index.js")], env: {}, pass_env: [], cwd: dir, ...extra }) as unknown as Upstream;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hmcp-ext-names-"));
    extensions = join(root, "Claude", "Claude Extensions");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is shown as the extension's display name, for a toolbox filled before this too", () => {
    const dir = install(ID, { name: "dev_mode_mcp_server_dxt", display_name: "Figma", server: { type: "node" } });
    const figma = fromExtension("dev_mode_mcp_server_dxt", dir, { env: { FIGMA_TOKEN: SECRET } });
    expect(extensionNameFor(figma, extensions)).toBe("Figma");
    const names = serverDisplayNames([figma, stdio("notes", "node", ["./notes-server.mjs"])], [], extensions);
    expect(names).toEqual({ dev_mode_mcp_server_dxt: "Figma" });
    // Its settings and arguments are never part of the name.
    expect(JSON.stringify(names)).not.toContain(SECRET);
    expect(JSON.stringify(names)).not.toContain("index.js");
  });

  it("is not guessed: only a server started in an extension's own folder, with a display name, gets one", () => {
    const dir = install(ID, { name: "dev_mode_mcp_server_dxt" });
    // No display name in the manifest.
    expect(extensionNameFor(fromExtension("x", dir), extensions)).toBeNull();
    install("broken", "{ not json");
    expect(extensionNameFor(fromExtension("x", join(extensions, "broken")), extensions)).toBeNull();
    // A folder inside an extension, beside the extensions folder, or no folder at all.
    const named = install("named", { display_name: "Named" });
    expect(extensionNameFor(fromExtension("x", join(named, "server")), extensions)).toBeNull();
    expect(extensionNameFor(fromExtension("x", root), extensions)).toBeNull();
    expect(extensionNameFor(stdio("x", "node", [join(named, "server", "index.js")]), extensions)).toBeNull();
    // An extension that was removed: no name, and nothing throws.
    expect(extensionNameFor(fromExtension("x", join(extensions, "gone")), extensions)).toBeNull();
    expect(serverDisplayNames([fromExtension("x", join(extensions, "gone"))], [], extensions)).toEqual({});
    expect(serverDisplayNames([fromExtension("x", named)], [], null)).toEqual({});
  });

  it("is one line and capped: the manifest is another program's file", () => {
    const dir = install(ID, { display_name: `Fig\nma${" x".repeat(100)}` });
    const name = extensionNameFor(fromExtension("x", dir), extensions)!;
    expect(name).not.toMatch(/\n/);
    expect(name.startsWith("Fig ma")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(80);
  });

  it("takes out invisible formatting characters and never cuts an emoji in half", () => {
    const dir = install(ID, { display_name: "Fig\u202Ema\u200B" });
    expect(extensionNameFor(fromExtension("x", dir), extensions)).toBe("Fig ma");
    const long = install("long", { display_name: "\u{1F3A8}".repeat(100) });
    const name = extensionNameFor(fromExtension("x", long), extensions)!;
    expect(Array.from(name)).toHaveLength(80);
    expect(name.endsWith("\u{1F3A8}\u2026")).toBe(true);
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("reads no manifest that is too large or isn't a plain file", () => {
    // Over 1 MB, the cap the gateway's extension reader uses too.
    const big = install("big", { display_name: "Big", padding: "x".repeat(1024 * 1024) });
    expect(extensionNameFor(fromExtension("x", big), extensions)).toBeNull();
    // A long manifest under the cap is still read: one listing many tools can pass 64 KB.
    const long = install("long", { display_name: "Long", padding: "x".repeat(200 * 1024) });
    expect(extensionNameFor(fromExtension("x", long), extensions)).toBe("Long");
    const odd = join(extensions, "odd");
    mkdirSync(join(odd, "manifest.json"), { recursive: true });
    expect(extensionNameFor(fromExtension("x", odd), extensions)).toBeNull();
  });

  it("gives way to the catalog's own name when the catalog recognises the server", () => {
    const dir = install(ID, { display_name: "Something else" });
    const brave = { ...(stdio("brave_search", "npx", ["-y", "@brave/brave-search-mcp-server"]) as object), cwd: dir } as unknown as Upstream;
    expect(extensionNameFor(brave, extensions)).toBe("Something else");
    expect(serverDisplayNames([brave], undefined, extensions)).toEqual({ brave_search: "Brave Search" });
  });
});
