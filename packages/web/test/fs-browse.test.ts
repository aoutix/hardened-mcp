import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDirs } from "../src/model/fs-browse.js";

/** The folder picker: folders only, never a file name. */

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "hmcp-fs-")));
  mkdirSync(join(home, "Documents", "notes"), { recursive: true });
  mkdirSync(join(home, "Desktop"));
  mkdirSync(join(home, ".ssh"));
  mkdirSync(join(home, ".hmcp", "gateways"), { recursive: true });
  writeFileSync(join(home, "secret-plans.txt"), "file contents");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("listing folders", () => {
  it("lists folders only, without hidden ones or any file", () => {
    const listing = listDirs(home, { home });
    expect(listing.dirs.map((d) => d.name)).toEqual(["Desktop", "Documents"]);
    expect(JSON.stringify(listing)).not.toMatch(/secret-plans|file contents|\.ssh/);
    expect(listing.parent).not.toBeNull();
  });

  it("defaults to the home folder and warns about choosing all of it", () => {
    const listing = listDirs(null, { home });
    expect(listing.path).toBe(home);
    expect(listing.warning).toMatch(/whole home folder/);
  });

  it("warns at the top of the disk and inside ~/.hmcp", () => {
    expect(listDirs("/", { home }).warning).toMatch(/every file/);
    expect(listDirs("/", { home }).parent).toBeNull();
    expect(listDirs(join(home, ".hmcp", "gateways"), { home }).warning).toMatch(/locked keys/);
    expect(listDirs(join(home, "Documents"), { home }).warning).toBeUndefined();
  });

  it("reports where a linked folder really goes", () => {
    symlinkSync(join(home, "Documents", "notes"), join(home, "Linked"));
    const linked = listDirs(home, { home }).dirs.find((d) => d.name === "Linked");
    expect(linked?.symlinkTo).toBe(join(home, "Documents", "notes"));
  });

  it("warns about a link that leads into ~/.hmcp", () => {
    symlinkSync(join(home, ".hmcp"), join(home, "Innocent"));
    expect(listDirs(join(home, "Innocent"), { home }).warning).toMatch(/locked keys/);
  });

  it("caps the list at 500", () => {
    const big = join(home, "big");
    for (let i = 0; i < 510; i++) mkdirSync(join(big, `d${String(i).padStart(3, "0")}`), { recursive: true });
    const listing = listDirs(big, { home });
    expect(listing.dirs).toHaveLength(500);
    expect(listing.truncated).toBe(true);
  });

  it("offers the usual shortcuts that exist", () => {
    const labels = listDirs(home, { home }).shortcuts.map((s) => s.label);
    expect(labels).toEqual(["Home", "Desktop", "Documents"]);
  });

  it("refuses a relative path, a file and a missing folder in plain words", () => {
    expect(() => listDirs("Documents", { home })).toThrow(/full path/);
    expect(() => listDirs(join(home, "secret-plans.txt"), { home })).toThrow(/not a folder/);
    expect(() => listDirs(join(home, "nope"), { home })).toThrow(/no folder/);
  });
});

describe("folders nobody means to share (R2 P3)", () => {
  it("warns for key folders, also reached through a link, and for hidden folders", () => {
    expect(listDirs(join(home, ".ssh"), { home }).warning).toMatch(/sign in to other computers/);
    symlinkSync(join(home, ".ssh"), join(home, "Documents", "ssh-link"));
    expect(listDirs(join(home, "Documents", "ssh-link"), { home }).warning).toMatch(/sign in to other computers/);
    mkdirSync(join(home, ".cache"));
    expect(listDirs(join(home, ".cache"), { home }).warning).toMatch(/hidden folder/);
    expect(listDirs(join(home, "Documents", "notes"), { home }).warning).toBeUndefined();
  });

  it("warns for system folders and other people's home folders", async () => {
    const { folderWarning } = await import("../src/model/fs-browse.js");
    if (process.platform !== "win32") {
      expect(folderWarning("/etc", "/Users/me", "darwin")).toMatch(/system folders/);
      expect(folderWarning("/Users", "/Users/me", "darwin")).toMatch(/everyone who uses/);
      expect(folderWarning("/Users/other/Documents", "/Users/me", "darwin")).toMatch(/another person's/);
      expect(folderWarning("/Users/me/Library/Keychains", "/Users/me", "darwin")).toMatch(/saved sign-ins/);
      expect(folderWarning("/home/other", "/home/me", "linux")).toMatch(/another person's/);
    }
    expect(folderWarning("C:\\Windows\\System32", "C:\\Users\\me", "win32")).toMatch(/system folders/);
  });
});
