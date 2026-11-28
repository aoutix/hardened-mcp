import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// The package entry installs the real-path resolver, as the toolbox loads it.
import { checkArgConstraints } from "../src/index.js";

/**
 * A folder chosen through a symlink (macOS `/var` is `/private/var`; a Desktop
 * or Dropbox folder can be a link) is the same folder under both spellings.
 * Compared as strings, every write in it was "outside" and refused, never
 * held (UT4 N8).
 */
const root = mkdtempSync(join(tmpdir(), "hmcp-within-real-"));
const real = join(realpathSync(root), "real-folder");
const outside = join(realpathSync(root), "elsewhere");
mkdirSync(real);
mkdirSync(outside);
const link = join(root, "linked-folder");
symlinkSync(real, link);
symlinkSync(outside, join(real, "escape"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const check = (path: string, within: string) =>
  checkArgConstraints({ path }, { path: { within } } as never).map((v) => v.message);

describe("within compares real paths", () => {
  it("admits the real spelling of a file in a folder chosen through a link, existing or not", () => {
    expect(check(join(real, "new.txt"), link)).toEqual([]);
    expect(check(join(real, "sub", "deeper", "new.txt"), link)).toEqual([]);
    expect(check(real, link)).toEqual([]);
  });

  it("admits the link spelling of a file in a folder chosen by its real path", () => {
    expect(check(join(link, "new.txt"), real)).toEqual([]);
  });

  it("still refuses outside, whichever spelling", () => {
    expect(check(join(outside, "x.txt"), link)).toHaveLength(1);
    expect(check(join(link, "..", "elsewhere", "x.txt"), link)).toHaveLength(1);
  });

  it("refuses a link inside the folder that points out of it", () => {
    expect(check(join(real, "escape", "x.txt"), real)).toHaveLength(1);
  });
});
