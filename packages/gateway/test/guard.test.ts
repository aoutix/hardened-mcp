import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { readAuditLog, verifyAuditLog, type AuditRecord } from "hmcp-core";
import {
  GUARD_COMPONENT,
  guardDecision,
  guardOutcome,
  guardTool,
  hmcpGuardHooks,
  hookOutput,
  openGuard,
  type GuardHookEvent,
  type OpenedGuard
} from "../src/guard.js";
import { GuardInstallError, guardRecordPath, guardStatus, installGuard, uninstallGuard } from "../src/guard-install.js";

/**
 * The Claude Code guard: one PreToolUse event in, one decision out, from the
 * same `decide()`, approvals database and audit log the gateway uses.
 *
 * Every test has its own folder, holding the policy, its database, its log
 * and a home folder for the installer, so nothing here reads or writes a real
 * Claude Code settings file or a real `~/.hmcp`.
 */

let dir: string;
let home: string;
let opened: OpenedGuard | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-guard-"));
  home = join(dir, "home");
  mkdirSync(home);
});
afterEach(() => {
  opened?.close();
  opened = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function policy(extra: Record<string, unknown> = {}): string {
  const path = join(dir, "policy.yaml");
  writeFileSync(
    path,
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes" },
      approvals: { mode: "cli", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" },
      ...extra
    })
  );
  return path;
}

function open(extra: Record<string, unknown> = {}, waitSeconds = 0) {
  opened?.close();
  opened = openGuard(policy(extra));
  return opened.context({ waitSeconds });
}

const pre = (tool_name: string, tool_input: unknown = {}): GuardHookEvent => ({
  hook_event_name: "PreToolUse",
  session_id: "sess-1",
  tool_name,
  tool_input,
  tool_use_id: "tu-1"
});

const log = (): AuditRecord[] => readAuditLog(join(dir, "audit.jsonl"));
const last = (): AuditRecord => log().at(-1)!;
const guardRows = () => opened!.context().store.scoped({ component: GUARD_COMPONENT, tenant: "" });

async function until<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("how a Claude Code tool is named and classified", () => {
  it("maps built-ins by name, Bash to a write, and MCP tools by their own verb", () => {
    expect(guardTool("Read")).toEqual({ tool: "claude-code__Read", effect: "read" });
    expect(guardTool("Edit").effect).toBe("write");
    expect(guardTool("Bash").effect).toBe("write");
    expect(guardTool("Agent").effect).toBe("read");
    expect(guardTool("mcp__github__create_issue").effect).toBe("write");
    expect(guardTool("mcp__plugin_tools_files__delete_file").effect).toBe("destructive");
    expect(guardTool("mcp__claude_ai_Gmail__search_threads").effect).toBe("read");
    // A verb in the server's name is not the tool's.
    expect(guardTool("mcp__delete__get_note").effect).toBe("read");
    // A tool nobody has named yet says nothing about itself.
    expect(guardTool("SomeNewTool").effect).toBeUndefined();
  });
});

describe("guardDecision", () => {
  it("lets a read through with no opinion, and records it as relayed", async () => {
    const ctx = open();
    expect(await guardDecision(pre("Read", { file_path: "/x" }), ctx)).toEqual({ kind: "pass" });
    expect(hookOutput({ kind: "pass" })).toEqual({});
    expect(last()).toMatchObject({
      component: GUARD_COMPONENT,
      tool: "claude-code__Read",
      decision: "allow",
      outcome: "relayed",
      actor: "claude-code",
      session: "sess-1"
    });
  });

  it("holds a write until a person approves it in the console's queue, then releases that exact call", async () => {
    const ctx = open({}, 5);
    const waiting = guardDecision(pre("Edit", { file_path: "/a", new_string: "x" }), ctx);
    const row = await until(() => guardRows().listPending()[0]);
    expect(row).toMatchObject({ tool: "claude-code__Edit", effect: "write", rule_id: "defaults.mode", actor: "claude-code" });
    guardRows().decide(row.id, "granted", "tester");
    expect(await waiting).toEqual({ kind: "pass" });
    expect(last()).toMatchObject({ decision: "approve", outcome: "relayed", approval_id: row.id });
    expect(guardRows().get(row.id)?.state).toBe("used");
  });

  it("tells the model the call is waiting when nobody answers in time, and a retry after approval runs once", async () => {
    const ctx = open();
    const event = pre("Bash", { command: "npm publish" });
    const first = await guardDecision(event, ctx);
    expect(first.kind).toBe("deny");
    const reason = (first as { reason: string }).reason;
    expect(reason).toMatch(/Approval required \(defaults\.mode\)/);
    expect(reason).toMatch(/hardened-mcp console, under "Waiting for you"/);
    expect(reason).toMatch(/exactly the same arguments/);
    expect(last()).toMatchObject({ decision: "approve", outcome: "pending-approval" });

    // Retrying before anyone answers asks the same question, not a second one.
    await guardDecision(event, ctx);
    expect(guardRows().listPending()).toHaveLength(1);

    const row = guardRows().listPending()[0]!;
    guardRows().decide(row.id, "granted", "tester");
    // Different arguments are a different call: not released.
    expect((await guardDecision(pre("Bash", { command: "npm publish --tag x" }), ctx)).kind).toBe("deny");
    expect(await guardDecision(event, ctx)).toEqual({ kind: "pass" });
    // Single use: the same call again waits again.
    expect((await guardDecision(event, ctx)).kind).toBe("deny");
  });

  it("refuses a call a person said no to, and says so", async () => {
    const ctx = open({}, 5);
    const waiting = guardDecision(pre("Write", { file_path: "/b", content: "y" }), ctx);
    const row = await until(() => guardRows().listPending()[0]);
    guardRows().decide(row.id, "denied", "tester");
    const verdict = await waiting;
    expect(verdict.kind).toBe("deny");
    expect((verdict as { reason: string }).reason).toMatch(/Refused by the person/);
    expect(last()).toMatchObject({ decision: "approve", outcome: "denied", approval_id: row.id });
  });

  it("refuses what policy refuses, in Claude Code's deny shape", async () => {
    const ctx = open({ defaults: { mode: "read-only" } });
    const verdict = await guardDecision(pre("Bash", { command: "rm -rf /tmp/x" }), ctx);
    expect(verdict.kind).toBe("deny");
    expect(hookOutput(verdict)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/Refused by policy \(defaults\.mode\)/)
      }
    });
    expect(last()).toMatchObject({ tool: "claude-code__Bash", decision: "deny", outcome: "denied" });
  });

  it("refuses even a read under the locked posture, and honours a rule written for a Claude Code tool", async () => {
    const ctx = open({
      defaults: { mode: "locked" },
      rules: [{ id: "grep-ok", match: "claude-code__Grep", decision: "allow" }]
    });
    expect((await guardDecision(pre("Read", { file_path: "/x" }), ctx)).kind).toBe("deny");
    expect(await guardDecision(pre("Grep", { pattern: "x" }), ctx)).toEqual({ kind: "pass" });
  });

  it("refuses a tool nothing classifies under on_unclassified: deny", async () => {
    const ctx = open({ defaults: { mode: "approve-writes", on_unclassified: "deny" } });
    const verdict = await guardDecision(pre("SomeNewTool", { x: 1 }), ctx);
    expect(verdict.kind).toBe("deny");
    expect(last()).toMatchObject({ rule_id: "defaults.on_unclassified", outcome: "denied" });
  });

  it("observe mode never blocks or holds, and records what it would have done", async () => {
    const ctx = open({ enforcement: "observe", defaults: { mode: "read-only" } });
    expect(await guardDecision(pre("Bash", { command: "ls" }), ctx)).toEqual({ kind: "pass" });
    expect(last()).toMatchObject({ decision: "deny", outcome: "relayed", observe: true });
    const held = open({ enforcement: "observe", defaults: { mode: "approve-writes" } });
    expect(await guardDecision(pre("Edit", { file_path: "/a" }), held)).toEqual({ kind: "pass" });
    expect(last()).toMatchObject({ decision: "approve", outcome: "relayed", observe: true });
    expect(guardRows().listPending()).toHaveLength(0);
  });

  it("a tool switched off stays off, even in observe mode", async () => {
    const ctx = open({ enforcement: "observe" });
    guardRows().disableTool("claude-code__WebFetch", "tester", "incident");
    const verdict = await guardDecision(pre("WebFetch", { url: "https://example.com" }), ctx);
    expect(verdict.kind).toBe("deny");
    expect(last()).toMatchObject({ rule_id: "exposure.disabled", outcome: "denied" });
    // The operator's free text is for the log, not the model.
    expect((verdict as { reason: string }).reason).not.toMatch(/incident/);
  });

  it("exempts nothing when given a bare policy, which names no toolbox to recognise", async () => {
    // Exempting the real toolbox's tools is tested in guard-hardening.test.ts, against a gateway.yaml.
    const ctx = { ...open({ defaults: { mode: "locked" } }), home };
    expect((await guardDecision(pre("mcp__hmcp__notes__delete_note", { id: 1 }), ctx)).kind).toBe("deny");
    expect(log().some((r) => r.rule_id === "guard.lookalike-toolbox")).toBe(true);
    // Another server's tool is not the toolbox's, whatever it is called.
    expect((await guardDecision(pre("mcp__hmcpx__notes__get_note", {}), ctx)).kind).toBe("deny");
  });

  it("fails closed: anything it cannot decide is refused", async () => {
    const ctx = open({ defaults: { mode: "read-only" } });
    const bad = await guardDecision({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: "nope" }, ctx);
    expect(bad.kind).toBe("deny");
    expect((bad as { reason: string }).reason).toMatch(/could not check this call/);
    expect(last()).toMatchObject({ rule_id: "guard.error", outcome: "error", decision: "deny" });
    expect((await guardDecision({ hook_event_name: "PreToolUse" }, ctx)).kind).toBe("deny");

    // A database that cannot be read is a refusal, not a pass.
    opened!.close();
    const broken = await guardDecision(pre("Read", { file_path: "/x" }), ctx);
    expect(broken.kind).toBe("deny");
    opened = undefined;
  });

  it("keeps the audit chain intact across everything it writes, with secrets redacted", async () => {
    const ctx = open({}, 0);
    await guardDecision(pre("Read", { file_path: "/x" }), ctx);
    await guardDecision(pre("Bash", { command: "curl", api_key: "sk-live-abcdef0123456789" }), ctx);
    await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx);
    guardOutcome({ ...pre("Read", { file_path: "/x" }), hook_event_name: "PostToolUse", tool_response: { ok: true } }, ctx);
    const text = readFileSync(join(dir, "audit.jsonl"), "utf8");
    expect(text).not.toContain("sk-live-abcdef0123456789");
    expect(verifyAuditLog(join(dir, "audit.jsonl")).ok).toBe(true);
  });
});

describe("guardOutcome (PostToolUse)", () => {
  it("records completed or failed, with findings in the result named and not quoted", () => {
    const ctx = open();
    guardOutcome({ ...pre("Read", { file_path: "/x" }), hook_event_name: "PostToolUse", tool_response: { content: "fine" } }, ctx);
    expect(last()).toMatchObject({ tool: "claude-code__Read", rule_id: "guard.outcome", outcome: "completed" });

    guardOutcome({ ...pre("Bash", { command: "x" }), hook_event_name: "PostToolUse", tool_response: { is_error: true } }, ctx);
    expect(last()).toMatchObject({ outcome: "error" });

    const leaked = `AKIA${"ABCDEFGHIJKLMNOP"}`;
    guardOutcome(
      { ...pre("Read", { file_path: "/env" }), hook_event_name: "PostToolUse", tool_response: { content: `key=${leaked}` } },
      ctx
    );
    expect(last().reason).toMatch(/secrets/);
    expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).not.toContain(leaked);
  });
});

describe("hmcpGuardHooks (Agent SDK)", () => {
  it("answers in the SDK's hook shape from the same decision", async () => {
    const hooks = hmcpGuardHooks({ config: policy({ defaults: { mode: "read-only" } }), waitSeconds: 0 });
    const preHook = hooks.PreToolUse[0]!.hooks[0]!;
    expect(await preHook(pre("Read", { file_path: "/x" }), "tu-1", {})).toEqual({});
    const refused = await preHook(pre("Bash", { command: "ls" }), "tu-2", {});
    expect(refused).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
    expect(await hooks.PostToolUse[0]!.hooks[0]!({ ...pre("Read"), hook_event_name: "PostToolUse" }, "tu-1", {})).toEqual({});
  });
});

describe("installGuard / uninstallGuard", () => {
  const settingsFile = () => join(home, ".claude", "settings.json");
  const userHook = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
  const original = {
    permissions: { allow: ["Bash(ls:*)"] },
    env: { FOO: "bar" },
    hooks: { PreToolUse: [userHook], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
    model: "opus"
  };

  function seed(): void {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsFile(), JSON.stringify(original, null, 2));
    chmodSync(settingsFile(), 0o640);
  }

  /*
   * A fixed cli.js, outside any .claude/worktrees folder: the installer refuses
   * to point a hook into one, and these tests may be running from one.
   */
  const CLI_PATH = "/opt/hmcp/gateway/dist/cli.js";
  const install = (extra: Partial<Parameters<typeof installGuard>[0]> = {}) =>
    installGuard({ scope: "user", home, configPath: policy(), local: true, cliPath: CLI_PATH, ...extra });

  it("adds exactly our entries and keeps everything else, and the file's mode", () => {
    seed();
    const config = policy();
    // A published version new enough to have the guard in it.
    const result = installGuard({ scope: "user", home, configPath: config, local: false, version: "0.2.0" });
    expect(result.changed).toBe(true);
    const after = JSON.parse(readFileSync(settingsFile(), "utf8"));
    expect(after.permissions).toEqual(original.permissions);
    expect(after.env).toEqual(original.env);
    expect(after.model).toBe("opus");
    expect(after.hooks.Stop).toEqual(original.hooks.Stop);
    expect(after.hooks.PreToolUse).toHaveLength(2);
    expect(after.hooks.PreToolUse[0]).toEqual(userHook);
    const ours = after.hooks.PreToolUse[1];
    expect(ours).toMatchObject({ matcher: "*" });
    expect(ours.hooks[0]).toMatchObject({ type: "command", timeout: 150, onFailure: "block" });
    expect(ours.hooks[0].command).toMatch(/^npx -y hmcp-gateway@0\.2\.0 guard --config \S+ --scope user --wait 120$/);
    expect(ours.hooks[0].command).toContain(config);
    expect(after.hooks.PostToolUse[0].hooks[0].command).toMatch(/ guard --config \S+ --scope user --event post$/);
    // After a failed call too, so a failure is recorded as one.
    expect(after.hooks.PostToolUseFailure[0].hooks[0].command).toMatch(/ --event post$/);
    expect(statSync(settingsFile()).mode & 0o777).toBe(0o640);
    expect(existsSync(guardRecordPath(home))).toBe(true);
    expect(statSync(guardRecordPath(home)).mode & 0o777).toBe(0o600);
    expect(guardStatus({ scope: "user", home })).toMatchObject({ installed: true, configPath: config });
  });

  it("a local install runs a build on disk, with this node, rather than a published version", () => {
    const result = install();
    const command = (result.settings as any).hooks.PreToolUse[0].hooks[0].command as string;
    expect(command).not.toMatch(/npx/);
    expect(command).toContain(`${CLI_PATH} guard --config `);
  });

  it("is a no-op the second time, and replaces rather than stacks when the choices change", () => {
    seed();
    const config = policy();
    install({ configPath: config });
    expect(install({ configPath: config }).changed).toBe(false);
    install({ configPath: config, waitSeconds: 30 });
    const after = JSON.parse(readFileSync(settingsFile(), "utf8"));
    expect(after.hooks.PreToolUse).toHaveLength(2);
    expect(after.hooks.PreToolUse[1].hooks[0]).toMatchObject({ timeout: 60 });
    expect(after.hooks.PostToolUse).toHaveLength(1);
  });

  it("uninstall removes only ours, leaving a guard someone wrote by hand for another config", () => {
    seed();
    install();
    const withOurs = JSON.parse(readFileSync(settingsFile(), "utf8"));
    // Someone else's guard: the same program, pointed at a different config. Not ours to remove.
    const lookalike = structuredClone(withOurs.hooks.PreToolUse[1]);
    lookalike.hooks[0].command = lookalike.hooks[0].command.replace(/--config \S+/, "--config /elsewhere/policy.yaml");
    withOurs.hooks.PreToolUse.push(lookalike);
    writeFileSync(settingsFile(), JSON.stringify(withOurs, null, 2));

    expect(uninstallGuard({ scope: "user", home }).removed).toBe(3);
    const after = JSON.parse(readFileSync(settingsFile(), "utf8"));
    expect(after.hooks.PreToolUse).toEqual([userHook, lookalike]);
    expect(after.hooks.PostToolUse).toBeUndefined();
    expect(after.hooks.PostToolUseFailure).toBeUndefined();
    expect(after.permissions).toEqual(original.permissions);
    expect(statSync(settingsFile()).mode & 0o777).toBe(0o640);
    expect(guardStatus({ scope: "user", home }).installed).toBe(false);
    // Nothing recorded any more, so nothing more to remove.
    expect(uninstallGuard({ scope: "user", home }).removed).toBe(0);
  });

  it("puts the file back exactly as it was when nothing else changed", () => {
    seed();
    install();
    uninstallGuard({ scope: "user", home });
    expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual(original);
  });

  it("removes a settings file it created, and leaves no empty hooks behind", () => {
    install();
    expect(existsSync(settingsFile())).toBe(true);
    uninstallGuard({ scope: "user", home });
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("refuses a settings file that is not valid JSON, and changes nothing", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsFile(), "{ not json");
    expect(() => install()).toThrow(GuardInstallError);
    expect(readFileSync(settingsFile(), "utf8")).toBe("{ not json");
    expect(existsSync(guardRecordPath(home))).toBe(false);
  });

  it("refuses a config that does not load, rather than install a hook that blocks everything", () => {
    expect(() => install({ configPath: join(dir, "missing.yaml") })).toThrow(/could not be loaded/);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("writes nothing on a dry run, and a project install edits that project's own settings.local.json", () => {
    const dry = install({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(existsSync(settingsFile())).toBe(false);
    const project = join(dir, "project");
    mkdirSync(project);
    const result = install({ scope: "project", projectDir: project });
    expect(result.settingsPath).toBe(join(project, ".claude", "settings.local.json"));
    expect(existsSync(result.settingsPath)).toBe(true);
    expect(existsSync(settingsFile())).toBe(false);
  });
});
