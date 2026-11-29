import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { readAuditLog } from "hmcp-core";

/**
 * `hmcp-gateway guard` as Claude Code runs it: the hook event on stdin, the
 * answer on stdout, and an exit code Claude Code reads.
 *
 * The contract: exit 0 always before a call, with nothing on stdout for "no
 * opinion" and Claude Code's deny JSON for a refusal -- including when the
 * guard itself fails, so a broken guard blocks rather than waves through.
 * Each run gets its own HOME, so the installer never sees a real one.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

let dir: string;
let home: string;
let config: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-guard-cli-"));
  home = join(dir, "home");
  mkdirSync(home);
  config = join(dir, "policy.yaml");
  writeFileSync(
    config,
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes" },
      approvals: { mode: "cli", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" }
    })
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function guard(args: string[], input: string) {
  const res = spawnSync(process.execPath, [CLI, "guard", ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, HMCP_NOTIFY: "0" },
    timeout: 15_000
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const event = (tool_name: string, tool_input: unknown, hook_event_name = "PreToolUse") =>
  JSON.stringify({ hook_event_name, session_id: "s", tool_name, tool_input, tool_use_id: "t" });

function denial(stdout: string): string {
  const parsed = JSON.parse(stdout);
  expect(parsed.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  return parsed.hookSpecificOutput.permissionDecisionReason as string;
}

describe("hmcp-gateway guard (the hook)", () => {
  it("says nothing for a permitted call, and exits 0", () => {
    const res = guard(["--config", config], event("Read", { file_path: "/x" }));
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
  });

  it("answers a held call with Claude Code's deny JSON, naming where it waits", () => {
    const res = guard(["--config", config, "--wait", "0"], event("Bash", { command: "make deploy" }));
    expect(res.status).toBe(0);
    expect(denial(res.stdout)).toMatch(/waiting for them in the hardened-mcp console/);
  });

  it("fails closed on input that is not a hook event, a missing config, or a config that is not there", () => {
    for (const res of [
      guard(["--config", config], "not json"),
      guard(["--config", config], "[]"),
      guard([], event("Read", {})),
      guard(["--config", join(dir, "nope.yaml")], event("Read", {})),
      guard(["--config", config, "--wait", "soon"], event("Read", {})),
      guard(["--config", config], event("Read", {}, "PostToolUse"))
    ]) {
      expect(res.status).toBe(0);
      expect(denial(res.stdout)).toMatch(/could not check this call/);
    }
  });

  it("after a call (--event post) records the outcome and never answers", () => {
    const res = guard(["--config", config, "--event", "post"], event("Read", { file_path: "/x" }, "PostToolUse"));
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
    expect(readAuditLog(join(dir, "audit.jsonl")).at(-1)).toMatchObject({ rule_id: "guard.outcome", outcome: "completed" });

    const broken = guard(["--config", config, "--event", "post"], "not json");
    expect(broken.status).toBe(0);
    expect(broken.stdout).toBe("");
    expect(broken.stderr).toMatch(/not JSON/);
  });
});

describe("hmcp-gateway guard install / uninstall", () => {
  const settings = () => join(home, ".claude", "settings.json");

  /*
   * From a checkout the hook runs this build's own dist/cli.js. Inside a
   * `.claude/worktrees` folder -- which Claude Code deletes -- the installer
   * refuses that, so the same test checks the refusal there and the install
   * everywhere else (CI, a normal checkout).
   */
  const fromWorktree = CLI.includes("/.claude/worktrees/");

  it("installs into the user's settings, says to restart, and uninstalls again", () => {
    const install = spawnSync(process.execPath, [CLI, "guard", "install", "--config", config], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home }
    });
    if (fromWorktree) {
      expect(install.status).toBe(1);
      expect(install.stderr).toMatch(/\.claude\/worktrees folder/);
      expect(existsSync(settings())).toBe(false);
      return;
    }
    expect(install.status).toBe(0);
    expect(install.stdout).toMatch(/Restart Claude Code/);
    const written = JSON.parse(readFileSync(settings(), "utf8"));
    expect(written.hooks.PreToolUse[0].hooks[0].command).toContain(`guard --config ${config}`);

    const uninstall = spawnSync(process.execPath, [CLI, "guard", "uninstall"], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home }
    });
    expect(uninstall.status).toBe(0);
    // Before, after, and after a failed call (PostToolUseFailure).
    expect(uninstall.stdout).toMatch(/Removed the guard's 3 hook entries/);
    expect(existsSync(settings())).toBe(false);
  });

  it("refuses invalid JSON with exit 1 and leaves the file alone", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settings(), "{ broken");
    const res = spawnSync(process.execPath, [CLI, "guard", "install", "--config", config], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home }
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/not valid JSON/);
    expect(readFileSync(settings(), "utf8")).toBe("{ broken");
  });
});
