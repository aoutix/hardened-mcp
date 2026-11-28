import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";

/**
 * UT5: an AI app killed outright left its stdio toolbox running for good,
 * with every server under it. The toolbox now goes when its app's end of the
 * pipe closes.
 */
const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "..", "dist", "cli.js");
const MOCK = join(here, "fixtures", "mock-upstream.mjs");

let dir: string;
let child: ChildProcess | undefined;
afterEach(() => {
  child?.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

describe("a stdio toolbox whose app goes away", () => {
  it("exits when its stdin closes", async () => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-stdio-exit-"));
    writeFileSync(
      join(dir, "policy.yaml"),
      stringify({ version: 1, defaults: { mode: "read-only" }, approvals: { mode: "cli", store_path: join(dir, "a.sqlite") }, audit: { path: join(dir, "audit.jsonl") } })
    );
    writeFileSync(join(dir, "gateway.yaml"), stringify({ version: 1, name: "exit", policy: "./policy.yaml", upstreams: [{ name: "m", transport: "stdio", command: process.execPath, args: [MOCK] }] }));
    child = spawn(process.execPath, [CLI, "serve", "-c", join(dir, "gateway.yaml")], {
      cwd: dir,
      env: { ...process.env, USERPROFILE: dir, HOME: dir },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let err = "";
    child.stderr!.on("data", (d) => (err += d));
    const until = Date.now() + 20_000;
    while (!/upstream tools exposed/.test(err) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    expect(err).toMatch(/upstream tools exposed/);

    const exited = new Promise<number | null>((r) => child!.once("exit", (code) => r(code)));
    child.stdin!.end();
    const code = await Promise.race([exited, new Promise<"still running">((r) => setTimeout(() => r("still running"), 8_000))]);
    expect(code).toBe(0);
  }, 40_000);
});
