import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findOnPath, parseVersion, runDoctor, searchDirs, type DoctorEnvironment } from "../src/model/doctor.js";
import { clearDoctorCache, doctor } from "../src/model/doctor.js";

/**
 * The machine check. Programs are fake files in temp folders and `run` is
 * swapped, so nothing on this computer is started and the answers do not
 * depend on what the person running the tests has installed.
 */

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmcp-doctor-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function program(dir: string, name: string, mode = 0o755): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, mode);
  return path;
}

function env(over: Partial<DoctorEnvironment> & { PATH?: string } = {}): DoctorEnvironment {
  return {
    platform: "linux",
    arch: "x64",
    home: join(root, "home"),
    env: { PATH: over.PATH ?? "" },
    dirs: [over.PATH ?? "", join(root, "home", ".local", "bin")].filter(Boolean),
    run: async (file, args) => {
      if (args[0] === "info") throw new Error("Cannot connect to the Docker daemon");
      if (file.endsWith("node")) return "v22.19.0\n";
      if (file.endsWith("uv")) return "uv 0.5.1 (Homebrew 2024-11-01)\n";
      if (file.endsWith("docker")) return "Docker version 27.3.1, build ce12230\n";
      return "1.2.3\n";
    },
    ...over
  };
}

describe("the PATH lookup", () => {
  it("finds an executable and skips one that is not", () => {
    const a = join(root, "a");
    const b = join(root, "b");
    program(a, "uv", 0o644);
    const good = program(b, "uv");
    expect(findOnPath("uv", [a, b], "linux")).toBe(good);
    expect(findOnPath("missing", [a, b], "linux")).toBeNull();
  });

  it("tries each PATHEXT extension on Windows", () => {
    const dir = join(root, "w");
    program(dir, "npx.cmd");
    // Paths here use the host separator; the extension handling is what is under test.
    const found = findOnPath("npx", [dir], "win32", { PATHEXT: ".EXE;.CMD" });
    expect(found?.toLowerCase().endsWith("npx.cmd")).toBe(true);
  });

  it("looks where installers put things, after PATH", () => {
    const dirs = searchDirs({ platform: "darwin", env: { PATH: "/custom/bin" }, home: "/Users/x" });
    expect(dirs[0]).toBe("/custom/bin");
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(dirs).toContain("/Users/x/.local/bin");
    expect(dirs).toContain("/Users/x/.cargo/bin");
    expect(dirs).toContain("/Users/x/.volta/bin");
    expect(dirs).toContain("/Applications/Docker.app/Contents/Resources/bin");
    expect(dirs).toContain("/usr/bin");
  });

  it("finds nvm's newest node", () => {
    const home = join(root, "home");
    program(join(home, ".nvm", "versions", "node", "v18.20.0", "bin"), "node");
    const newest = program(join(home, ".nvm", "versions", "node", "v22.19.0", "bin"), "node");
    const dirs = searchDirs({ platform: "linux", env: { PATH: "" }, home }).filter((d) => d.startsWith(home));
    expect(findOnPath("node", dirs, "linux")).toBe(newest);
  });
});

describe("the whole check", () => {
  it("reports versions, docker not running, and folders for PATH", async () => {
    const bin = join(root, "bin");
    program(bin, "node");
    program(bin, "npx");
    program(bin, "docker");
    const uvDir = join(root, "home", ".local", "bin");
    program(uvDir, "uv");
    const result = await runDoctor(env({ PATH: bin }));
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    expect(byId["node"]).toMatchObject({ found: true, version: "22.19.0", path: join(bin, "node") });
    expect(byId["uv"]).toMatchObject({ found: true, version: "0.5.1", path: join(uvDir, "uv") });
    expect(byId["docker"]).toMatchObject({ found: true, version: "27.3.1", running: false });
    expect(byId["docker"]!.problem).toMatch(/not running/);
    expect(byId["git"]!.found).toBe(false);
    expect(result.pathDirs).toContain(bin);
    expect(result.pathDirs).toContain(uvDir);
    expect(result.pathDirs).toContain("/usr/bin");
    expect(new Set(result.pathDirs).size).toBe(result.pathDirs.length);
  });

  it("says when a program found does not answer", async () => {
    const bin = join(root, "bin");
    program(bin, "git");
    const result = await runDoctor(
      env({ PATH: bin, run: async () => { throw new Error("timed out"); } })
    );
    const git = result.checks.find((c) => c.id === "git")!;
    expect(git.found).toBe(true);
    expect(git.version).toBeNull();
    expect(git.problem).toMatch(/did not answer/);
  });

  it("finds python3 under the python check", async () => {
    const bin = join(root, "bin");
    program(bin, "python3");
    const result = await runDoctor(env({ PATH: bin }));
    expect(result.checks.find((c) => c.id === "python")!.path).toBe(join(bin, "python3"));
  });

  it("caches the host check for a minute", async () => {
    clearDoctorCache();
    const a = doctor({ now: 1_000 });
    const b = doctor({ now: 30_000 });
    expect(a).toBe(b);
    const c = doctor({ now: 70_000 });
    expect(c).not.toBe(a);
    const fresh = doctor({ now: 70_001, fresh: true });
    expect(fresh).not.toBe(c);
    await Promise.all([a, c, fresh]);
    clearDoctorCache();
  });
});

describe("version text", () => {
  it("takes the number out of each program's own wording", () => {
    expect(parseVersion("v22.19.0")).toBe("22.19.0");
    expect(parseVersion("Python 3.12.4")).toBe("3.12.4");
    expect(parseVersion("git version 2.39.5 (Apple Git-154)")).toBe("2.39.5");
    expect(parseVersion("nothing here")).toBeNull();
  });
});
