import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopFolder, readDesktopExtensions } from "../src/desktop-extensions.js";

/**
 * Reading Claude Desktop's extensions: what is installed, whether it is
 * switched on, and how it starts -- from a made-up Claude folder in a temp
 * HOME, never the real one, and without changing a byte of it.
 */

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-ext-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function install(folder: string, id: string, manifest: unknown, settings?: unknown): void {
  const listPath = join(folder, "extensions-installations.json");
  let list: { extensions: Record<string, unknown> } = { extensions: {} };
  try {
    list = JSON.parse(readFileSync(listPath, "utf8"));
  } catch {
    mkdirSync(folder, { recursive: true });
  }
  list.extensions[id] = { id, version: "1.0.0" };
  writeFileSync(listPath, JSON.stringify(list));
  const dir = join(folder, "Claude Extensions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  if (settings !== undefined) {
    mkdirSync(join(folder, "Claude Extensions Settings"), { recursive: true });
    writeFileSync(join(folder, "Claude Extensions Settings", `${id}.json`), JSON.stringify(settings));
  }
}

/** Every file under a folder with its bytes and mode, to show nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[p] = `${st.mode}:${readFileSync(p, "base64")}`;
    }
  };
  walk(dir);
  return out;
}

const nodeManifest = (extra: Record<string, unknown> = {}) => ({
  name: "notes",
  display_name: "Notes",
  server: {
    type: "node",
    entry_point: "server/index.js",
    mcp_config: { command: "node", args: ["${__dirname}${/}server${/}index.js", "--home", "${HOME}"], env: { LOG: "info" } }
  },
  ...extra
});

describe("desktopFolder", () => {
  it("follows Claude Desktop's settings folder on each platform", () => {
    expect(desktopFolder({ home, platform: "darwin" })).toBe(join(home, "Library", "Application Support", "Claude"));
    expect(desktopFolder({ home, platform: "win32" })).toBe(join(home, "AppData", "Roaming", "Claude"));
    expect(desktopFolder({ home, platform: "linux" })).toBe(join(home, ".config", "Claude"));
  });
});

describe("readDesktopExtensions", () => {
  it("fills in Claude's placeholders and says whether each one is switched on", () => {
    const folder = desktopFolder({ home, platform: "darwin" });
    install(folder, "ant.notes", nodeManifest(), { isEnabled: true });
    install(folder, "ant.off", { ...nodeManifest(), name: "off" }, { isEnabled: false });
    const before = snapshot(folder);

    const found = readDesktopExtensions({ home, platform: "darwin" });
    expect(found.map((e) => e.id)).toEqual(["ant.notes", "ant.off"]);
    const notes = found[0]!;
    const dir = join(folder, "Claude Extensions", "ant.notes");
    expect(notes).toMatchObject({ displayName: "Notes", name: "notes", enabled: true, importable: true, dir });
    expect(notes.server).toEqual({ command: "node", args: [`${dir}/server/index.js`, "--home", home], env: { LOG: "info" } });
    expect(found[1]!.enabled).toBe(false);

    // Read only: every byte and mode of Claude's files is as it was.
    expect(snapshot(folder)).toEqual(before);
  });

  it("an extension with its own settings is listed but can't be brought in", () => {
    const folder = desktopFolder({ home, platform: "darwin" });
    install(folder, "ant.keyed", nodeManifest({ user_config: { api_key: { type: "string", sensitive: true } } }), { isEnabled: true });
    install(folder, "ant.ref", {
      ...nodeManifest(),
      name: "ref",
      server: { type: "node", mcp_config: { command: "node", args: ["x.js"], env: { KEY: "${user_config.api_key}" } } }
    });
    const found = readDesktopExtensions({ home, platform: "darwin" });
    for (const e of found) {
      expect(e.importable).toBe(false);
      expect(e.server).toBeNull();
      expect(e.reason).toMatch(/keychain/);
    }
    // No settings file at all is read as switched on, so the person is told to check.
    expect(found.find((e) => e.id === "ant.ref")!.enabled).toBe(true);
  });

  it("a placeholder only Claude can fill is reported, not guessed", () => {
    const folder = desktopFolder({ home, platform: "darwin" });
    install(folder, "ant.docs", {
      name: "docs",
      server: { type: "binary", mcp_config: { command: "${__dirname}/bin/docs", args: ["${DOCUMENTS}"] } }
    });
    const [docs] = readDesktopExtensions({ home, platform: "darwin" });
    expect(docs).toMatchObject({ importable: false, server: null });
    expect(docs!.reason).toMatch(/\$\{DOCUMENTS\}/);
  });

  it("ignores an id that would climb out of the extensions folder", () => {
    const folder = desktopFolder({ home, platform: "darwin" });
    install(folder, "ant.ok", nodeManifest());
    const listPath = join(folder, "extensions-installations.json");
    const list = JSON.parse(readFileSync(listPath, "utf8"));
    list.extensions["../x"] = { id: "../x" };
    list.extensions[".."] = { id: ".." };
    writeFileSync(listPath, JSON.stringify(list));
    mkdirSync(join(folder, "x"), { recursive: true });
    writeFileSync(join(folder, "x", "manifest.json"), JSON.stringify(nodeManifest()));
    expect(readDesktopExtensions({ home, platform: "darwin" }).map((e) => e.id)).toEqual(["ant.ok"]);
  });

  it("reads Windows and Linux folders, and lays the platform's override over the start command", () => {
    const manifest = {
      name: "tool",
      server: {
        type: "binary",
        mcp_config: {
          command: "${__dirname}/bin/tool",
          args: ["--x"],
          platform_overrides: { win32: { command: "${__dirname}${/}bin${/}tool.exe" } }
        }
      }
    };
    install(desktopFolder({ home, platform: "win32" }), "w.tool", manifest);
    install(desktopFolder({ home, platform: "linux" }), "l.tool", manifest);

    const [win] = readDesktopExtensions({ home, platform: "win32" });
    const winDir = join(home, "AppData", "Roaming", "Claude", "Claude Extensions", "w.tool");
    expect(win!.server).toEqual({ command: `${winDir}\\bin\\tool.exe`, args: ["--x"], env: {} });
    const [lin] = readDesktopExtensions({ home, platform: "linux" });
    expect(lin!.server!.command).toBe(join(home, ".config", "Claude", "Claude Extensions", "l.tool") + "/bin/tool");
  });

  it("is empty when Claude Desktop has no extensions, and survives a broken manifest", () => {
    expect(readDesktopExtensions({ home, platform: "darwin" })).toEqual([]);
    const folder = desktopFolder({ home, platform: "darwin" });
    install(folder, "ant.bad", nodeManifest());
    writeFileSync(join(folder, "Claude Extensions", "ant.bad", "manifest.json"), "{ not json");
    const [bad] = readDesktopExtensions({ home, platform: "darwin" });
    expect(bad).toMatchObject({ id: "ant.bad", importable: false, server: null });
  });
});
