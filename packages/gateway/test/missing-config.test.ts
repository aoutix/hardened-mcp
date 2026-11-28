import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "..", "dist", "cli.js");

/**
 * Starting with no config.
 *
 * `hmcp-gateway serve` with nothing in the directory answered
 * `ENOENT: no such file or directory, open '.../gateway.yaml'`. Every word of
 * that is true and none of it is useful: it does not say that `adopt` is what
 * writes the file, or that `-c` points at one elsewhere, so the first command
 * somebody runs ends in a filesystem error about a file they have never heard
 * of. This is the first-run path, and the audit's FR findings were all of this
 * kind.
 */
let dir: string;

function serve(args: string[]): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      cwd: dir,
      timeout: 30_000,
      env: { ...process.env, HOME: dir, HMCP_ACTOR: "test" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { status: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-noconfig-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("serving with no config in the directory", () => {
  it("names the file, and says what writes it", () => {
    const { status, output } = serve(["serve"]);

    expect(output).toContain("gateway.yaml");
    // The two ways out: have one written, or point at one that exists.
    expect(output).toContain("adopt");
    expect(output).toContain("-c");
    expect(status).not.toBe(0);
  });

  it("does not report it as a filesystem error", () => {
    const { output } = serve(["serve"]);
    expect(output).not.toContain("ENOENT");
    expect(output).not.toContain("no such file or directory");
  });

  it("says the path it was given when -c points at nothing", () => {
    const { output } = serve(["serve", "-c", join(dir, "typo.yaml")]);

    expect(output).toContain("typo.yaml");
    expect(output).not.toContain("ENOENT");
    // A path somebody typed is more likely a typo than a missing install, so
    // this one should not lecture about `adopt` as though they had none.
    expect(output.toLowerCase()).toMatch(/does not exist|no file|not found/);
  });
});
