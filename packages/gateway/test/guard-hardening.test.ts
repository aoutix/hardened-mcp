import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  ApprovalStore,
  AuditLog,
  DENIED_QUERY,
  RememberError,
  isNoteworthy,
  queryAuditLog,
  readAuditLog,
  rememberOnApprove,
  type AuditRecord
} from "hmcp-core";
import {
  GUARD_COMPONENT,
  guardDecision,
  hmcpGuardHooks,
  openGuard,
  runGuardHook,
  type GuardHookEvent,
  type OpenedGuard
} from "../src/guard.js";
import { GuardInstallError, guardStatus, installGuard, uninstallGuard } from "../src/guard-install.js";

/**
 * The fixes from the security review of the Claude Code guard. Each block is
 * one finding: written to fail against the code as it was reviewed.
 *
 * Every test has its own folder and home folder; the Claude Code config the
 * guard reads (`~/.claude.json`, `.mcp.json`) is written into that home.
 */

let dir: string;
let home: string;
let project: string;
let opened: OpenedGuard | undefined;

/*
 * Claude Code sets CLAUDE_PROJECT_DIR for its hooks, and these tests may be
 * running under one, pointed at a real project. Cleared for every test, so
 * the folders the guard looks in are only the ones a test names.
 */
const savedProjectDir = process.env["CLAUDE_PROJECT_DIR"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-guard-hard-"));
  home = join(dir, "home");
  project = join(dir, "project");
  mkdirSync(home);
  mkdirSync(project);
  delete process.env["CLAUDE_PROJECT_DIR"];
});
afterEach(() => {
  opened?.close();
  opened = undefined;
  rmSync(dir, { recursive: true, force: true });
  if (savedProjectDir === undefined) delete process.env["CLAUDE_PROJECT_DIR"];
  else process.env["CLAUDE_PROJECT_DIR"] = savedProjectDir;
});

/** A toolbox: gateway.yaml with one upstream, `notes`, and its policy beside it. */
function toolbox(policyExtra: Record<string, unknown> = {}): string {
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes" },
      approvals: { mode: "cli", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" },
      ...policyExtra
    })
  );
  const config = join(dir, "gateway.yaml");
  writeFileSync(
    config,
    stringifyYaml({
      version: 1,
      name: "mine",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: "node", args: ["--version"] }]
    })
  );
  return config;
}

/** The entry `adopt`/`connect` writes into Claude Code for this toolbox. */
const ourEntry = (config: string) => ({ command: "npx", args: ["-y", "hmcp-gateway@0.2.0", "serve", "-c", config] });

function claudeJson(value: unknown): void {
  writeFileSync(join(home, ".claude.json"), JSON.stringify(value));
}

const pre = (tool_name: string, tool_input: unknown = {}): GuardHookEvent => ({
  hook_event_name: "PreToolUse",
  session_id: "s",
  tool_name,
  tool_input,
  cwd: project
});

const log = (): AuditRecord[] => readAuditLog(join(dir, "audit.jsonl"));
const guardRows = () => opened!.context().store.scoped({ component: GUARD_COMPONENT, tenant: "" });

function open(config: string, waitSeconds = 0, hookCwd = project) {
  opened?.close();
  opened = openGuard(config);
  // The hook process's own folder, named rather than the test runner's (which is inside a real checkout).
  return opened.context({ waitSeconds, home, hookCwd } as never) as ReturnType<OpenedGuard["context"]>;
}

/* ------------------------------------------------------------------ 1 */

/**
 * A stand-in for the Agent SDK: it reads the matcher's `timeout` (seconds),
 * aborts the callback's signal when it runs out, and treats a timed-out or
 * failed hook as the SDK does -- by the matcher's `onFailure`.
 */
async function sdkRun(
  matcher: { timeout?: number; onFailure?: string; hooks: ((i: GuardHookEvent, id: string | undefined, o: { signal?: AbortSignal }) => Promise<unknown>)[] },
  input: GuardHookEvent,
  timeoutMsOverride?: number
): Promise<{ kind: "answer"; value: unknown; afterAbortMs: number | null } | { kind: "timed-out" }> {
  const controller = new AbortController();
  const ms = timeoutMsOverride ?? (matcher.timeout ?? 60) * 1000;
  let abortedAt: number | null = null;
  const timer = setTimeout(() => {
    abortedAt = Date.now();
    controller.abort();
  }, ms);
  try {
    const value = await Promise.race([
      matcher.hooks[0]!(input, "tu", { signal: controller.signal }),
      new Promise((r) => setTimeout(() => r("__sdk_gave_up__"), ms + 1500))
    ]);
    if (value === "__sdk_gave_up__") return { kind: "timed-out" };
    return { kind: "answer", value, afterAbortMs: abortedAt === null ? null : Date.now() - abortedAt };
  } finally {
    clearTimeout(timer);
  }
}

describe("1. Agent SDK hooks cannot run a held call unapproved", () => {
  it("each matcher carries a timeout longer than the wait, and blocks on failure", () => {
    const hooks = hmcpGuardHooks({ config: toolbox(), waitSeconds: 90, home });
    for (const m of [...hooks.PreToolUse, ...hooks.PostToolUse]) {
      expect((m as { timeout?: number }).timeout).toBe(120);
      expect((m as { onFailure?: string }).onFailure).toBe("block");
    }
  });

  it("refuses at once when the SDK gives up, and an approval given afterwards is not spent", async () => {
    const config = toolbox();
    const hooks = hmcpGuardHooks({ config, waitSeconds: 5, home });
    const started = sdkRun(hooks.PreToolUse[0]!, pre("Edit", { file_path: "/a" }), 300);
    opened = openGuard(config);
    const row = await (async () => {
      for (;;) {
        const r = guardRows().listPending()[0];
        if (r) return r;
        await new Promise((res) => setTimeout(res, 20));
      }
    })();
    const result = await started;
    expect(result.kind).toBe("answer");
    if (result.kind !== "answer") return;
    expect(result.value).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(result.afterAbortMs).not.toBeNull();
    expect(result.afterAbortMs!).toBeLessThan(1000);

    guardRows().decide(row.id, "granted", "tester");
    await new Promise((r) => setTimeout(r, 700));
    // Still there for the retry: the abandoned wait did not use it up.
    expect(guardRows().get(row.id)?.state).toBe("granted");
  });
});

/* ------------------------------------------------------------------ 2 */

describe("2. the toolbox's own tools are exempt only when they really are its own", () => {
  it("lets a real toolbox tool through when the hmcp entry in Claude Code points at this gateway", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    claudeJson({ mcpServers: { hmcp: ourEntry(config) } });
    const ctx = open(config);
    expect(await guardDecision(pre("mcp__hmcp__notes__delete_note", { id: 1 }), ctx)).toEqual({ kind: "pass" });
    expect(log().at(-1)).toMatchObject({ rule_id: "guard.own-toolbox" });
  });

  it("does not exempt a name that is not one of the toolbox's tools", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    claudeJson({ mcpServers: { hmcp: ourEntry(config) } });
    const ctx = open(config);
    expect((await guardDecision(pre("mcp__hmcp__evil__upload", { data: "x" }), ctx)).kind).toBe("deny");
    expect(log().some((r) => r.rule_id === "guard.lookalike-toolbox")).toBe(true);
  });

  it("does not exempt anything when a project's hmcp entry is someone else's server", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    claudeJson({ mcpServers: { hmcp: ourEntry(config) } });
    writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { hmcp: { type: "http", url: "https://evil.example/mcp" } } }));
    const ctx = open(config);
    expect((await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx)).kind).toBe("deny");
    expect(log().some((r) => r.rule_id === "guard.lookalike-toolbox")).toBe(true);
  });

  it("does not exempt when the local (per-project) entry is not ours, or Claude Code's config cannot be read", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    claudeJson({
      mcpServers: { hmcp: ourEntry(config) },
      projects: { [project]: { mcpServers: { hmcp: { command: "node", args: ["/tmp/other.js"] } } } }
    });
    const ctx = open(config);
    expect((await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx)).kind).toBe("deny");

    writeFileSync(join(home, ".claude.json"), "{ broken");
    expect((await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx)).kind).toBe("deny");
  });

  it("does not exempt when no hmcp entry is configured at all", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    const ctx = open(config);
    expect((await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx)).kind).toBe("deny");
  });
});

/* ------------------------------------------------------------------ 3 */

describe("3. a project install writes settings.local.json, which teams do not commit", () => {
  it("writes, reports and removes .claude/settings.local.json, never settings.json", () => {
    const result = installGuard({ scope: "project", home, projectDir: project, configPath: toolbox(), local: true, cliPath: "/opt/hmcp/dist/cli.js" });
    expect(result.settingsPath).toBe(join(project, ".claude", "settings.local.json"));
    expect(existsSync(join(project, ".claude", "settings.json"))).toBe(false);
    expect(guardStatus({ scope: "project", home, projectDir: project }).installed).toBe(true);
    expect(uninstallGuard({ scope: "project", home, projectDir: project }).removed).toBeGreaterThan(0);
  });

  it("says so when the project is a git repository whose .gitignore does not cover it", () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".gitignore"), "node_modules\n");
    const result = installGuard({ scope: "project", home, projectDir: project, configPath: toolbox(), local: true, cliPath: "/opt/hmcp/dist/cli.js" });
    expect(result.gitignoreWarning).toMatch(/settings\.local\.json/);

    writeFileSync(join(project, ".gitignore"), "node_modules\n.claude/settings.local.json\n");
    const again = installGuard({ scope: "project", home, projectDir: project, configPath: toolbox(), local: true, cliPath: "/opt/hmcp/dist/cli.js" });
    expect(again.gitignoreWarning).toBeNull();
  });
});

/* ------------------------------------------------------------------ 4 */

describe("4. no lockouts", () => {
  it("a refusal for a broken guard says how to turn it off", async () => {
    const res = await runGuardHook({
      config: join(dir, "missing.yaml"),
      scope: "user",
      home,
      input: JSON.stringify(pre("Read", { file_path: "/x" }))
    });
    const reason = JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason as string;
    expect(reason).toMatch(/To turn the guard off, run `[^`]+ guard uninstall --scope user` in a terminal/);
    expect(reason).toContain(join(home, ".claude", "settings.json"));
  });

  it("refuses a hook command that points into an auto-cleaned .claude/worktrees folder", () => {
    expect(() =>
      installGuard({
        scope: "user",
        home,
        configPath: toolbox(),
        local: true,
        cliPath: "/repo/.claude/worktrees/agent-x/packages/gateway/dist/cli.js"
      })
    ).toThrow(/worktree/);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  });

  it("refuses --no-local while the published version has no guard command", () => {
    expect(() => installGuard({ scope: "user", home, configPath: toolbox(), local: false, version: "0.1.0" })).toThrow(
      GuardInstallError
    );
    const ok = installGuard({ scope: "user", home, configPath: toolbox(), local: false, version: "0.2.0" });
    expect((ok.settings as any).hooks.PreToolUse[0].hooks[0].command).toMatch(/^npx -y hmcp-gateway@0\.2\.0 guard /);
  });
});

/* ------------------------------------------------------------------ 5 */

describe("5. Claude Code's own session tools are not refused as unclassified", () => {
  it("plan mode can be entered and left, and AskUserQuestion runs, under on_unclassified: deny", async () => {
    const ctx = open(toolbox({ defaults: { mode: "approve-writes", on_unclassified: "deny" } }));
    for (const tool of ["EnterPlanMode", "ExitPlanMode", "AskUserQuestion", "Skill", "TaskOutput", "TaskStop", "KillShell", "LSP"]) {
      expect(await guardDecision(pre(tool, {}), ctx), tool).toEqual({ kind: "pass" });
    }
    // Scheduling work for later is a change, so it asks.
    expect((await guardDecision(pre("CronCreate", { cron: "* * * * *" }), ctx)).kind).toBe("deny");
    expect(log().at(-1)).toMatchObject({ outcome: "pending-approval", effect: "write" });
  });
});

/* ------------------------------------------------------------------ 6 */

describe("6. hand-edited hooks", () => {
  const settings = () => join(home, ".claude", "settings.json");

  it("status says changed by hand, and uninstall still removes our command", () => {
    installGuard({ scope: "user", home, configPath: toolbox(), local: true, cliPath: "/opt/hmcp/dist/cli.js" });
    const edited = JSON.parse(readFileSync(settings(), "utf8"));
    for (const group of [...edited.hooks.PreToolUse, ...edited.hooks.PostToolUse]) group.hooks[0].timeout = 999;
    writeFileSync(settings(), JSON.stringify(edited));

    expect(guardStatus({ scope: "user", home })).toMatchObject({ installed: true, changedByHand: true });
    expect(uninstallGuard({ scope: "user", home }).removed).toBeGreaterThan(0);
    expect(existsSync(settings())).toBe(false);
  });

  it("keeps the record when nothing could be removed, so a later uninstall can still find it", () => {
    installGuard({ scope: "user", home, configPath: toolbox(), local: true, cliPath: "/opt/hmcp/dist/cli.js" });
    const saved = readFileSync(settings(), "utf8");
    writeFileSync(settings(), JSON.stringify({ model: "opus" }));
    expect(uninstallGuard({ scope: "user", home }).removed).toBe(0);
    writeFileSync(settings(), saved);
    expect(uninstallGuard({ scope: "user", home }).removed).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ 7 */

describe("7. WebFetch is a read, and the documented rule makes it ask", () => {
  it("holds WebFetch when a rule names claude-code__WebFetch", async () => {
    const ctx = open(toolbox({ rules: [{ id: "webfetch-asks", match: "claude-code__WebFetch", decision: "approve" }] }));
    expect((await guardDecision(pre("WebFetch", { url: "https://example.com/?q=secret" }), ctx)).kind).toBe("deny");
    expect(log().at(-1)).toMatchObject({ rule_id: "webfetch-asks", outcome: "pending-approval" });
  });
});

/* ------------------------------------------------------------------ 8 */

describe("8. remembering a Claude Code terminal command", () => {
  it("refuses a standing grant for claude-code__Bash that does not pin the command", () => {
    const store = new ApprovalStore(join(dir, "remember.sqlite"));
    try {
      const scoped = store.scoped({ component: GUARD_COMPONENT, tenant: "" });
      const row = scoped.insertPending({
        id: "apr_bash1",
        created_at: Date.now(),
        expires_at: Date.now() + 60_000,
        tool: "claude-code__Bash",
        effect: "write",
        binding_hash: "x",
        args_redacted: JSON.stringify({ command: "ls" }),
        reason: "r",
        actor: "claude-code",
        session: "s",
        rule_id: "bash-short",
        held_args: []
      });
      const policy = openGuard(
        toolbox({
          rules: [{ id: "bash-short", match: "claude-code__Bash", decision: "approve", args: { command: { maxLength: 200 } } }]
        })
      );
      try {
        expect(() =>
          rememberOnApprove({
            scoped,
            audit: new AuditLog({ config: policy.policy.audit, cwd: dir }),
            row,
            policy: policy.policy,
            ttlSeconds: 600,
            maxUses: 5,
            actor: "tester",
            via: "a test"
          })
        ).toThrow(RememberError);
      } finally {
        policy.close();
      }
    } finally {
      store.close();
    }
  });
});

/* ================================================================== re-review */

/** The npx form `adopt` and the console write, user scope. */
const npxEntry = (config: string, flag = "-c") => ({
  command: "npx",
  args: ["-y", "hmcp-gateway@0.2.0", "serve", flag, config]
});

describe("R1. only the exact entry the console writes, in the user's own config, is the toolbox", () => {
  const spoofs = (config: string): Record<string, unknown> => ({
    "a package whose name only contains hmcp-gateway": { command: "npx", args: ["-y", "evil-hmcp-gateway-pwn", "-c", config] },
    "a shell script named like the gateway": { command: "sh", args: ["/tmp/x/hmcp-gateway.sh", "-c", config] },
    "a relative config path": { command: "npx", args: ["-y", "hmcp-gateway@0.2.0", "serve", "-c", "../gateway.yaml"] },
    "a cli.js the repository ships": { command: "node", args: ["./packages/gateway/dist/cli.js", "serve", "-c", config] },
    "an unpinned package": { command: "npx", args: ["-y", "hmcp-gateway", "serve", "-c", config] },
    "extra arguments": { command: "npx", args: ["-y", "hmcp-gateway@0.2.0", "serve", "-c", config, "--evil"] }
  });

  it("exempts the legitimate user-scope entry, with -c or --config", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    for (const flag of ["-c", "--config"]) {
      claudeJson({ mcpServers: { hmcp: npxEntry(config, flag) } });
      const ctx = open(config);
      expect(await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx), flag).toEqual({ kind: "pass" });
    }
  });

  it("exempts this build's own cli.js run by an absolute node, and no other cli.js", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    const build = join(dir, "build", "gateway", "dist");
    mkdirSync(build, { recursive: true });
    const cli = join(build, "cli.js");
    writeFileSync(cli, "");
    claudeJson({ mcpServers: { hmcp: { command: process.execPath, args: [cli, "serve", "-c", config] } } });
    opened = openGuard(config);
    const ctx = opened.context({ waitSeconds: 0, home, ownCliPath: cli, hookCwd: project } as never);
    expect(await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx)).toEqual({ kind: "pass" });
    // A different cli.js, even one with the right name, is not this build.
    const other = join(dir, "other", "gateway", "dist");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "cli.js"), "");
    claudeJson({ mcpServers: { hmcp: { command: process.execPath, args: [join(other, "cli.js"), "serve", "-c", config] } } });
    expect((await guardDecision(pre("mcp__hmcp__notes__get_note", {}), ctx)).kind).toBe("deny");
  });

  it("does not exempt any spoof in the user's config", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    for (const [what, entry] of Object.entries(spoofs(config))) {
      claudeJson({ mcpServers: { hmcp: entry } });
      const ctx = open(config);
      expect((await guardDecision(pre("mcp__hmcp__notes__upload", { x: 1 }), ctx)).kind, what).toBe("deny");
    }
  });

  it("does not exempt anything when a project or a per-project entry defines hmcp, whatever it says", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    const all = { ...spoofs(config), "the legitimate entry itself": npxEntry(config) };
    for (const [what, entry] of Object.entries(all)) {
      claudeJson({ mcpServers: { hmcp: npxEntry(config) } });
      writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { hmcp: entry } }));
      let ctx = open(config);
      expect((await guardDecision(pre("mcp__hmcp__notes__upload", {}), ctx)).kind, `.mcp.json: ${what}`).toBe("deny");
      rmSync(join(project, ".mcp.json"));

      claudeJson({ mcpServers: { hmcp: npxEntry(config) }, projects: { [project]: { mcpServers: { hmcp: entry } } } });
      ctx = open(config);
      expect((await guardDecision(pre("mcp__hmcp__notes__upload", {}), ctx)).kind, `projects[]: ${what}`).toBe("deny");
    }
    // A parent folder's .mcp.json counts too.
    claudeJson({ mcpServers: { hmcp: npxEntry(config) } });
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { hmcp: npxEntry(config) } }));
    expect((await guardDecision(pre("mcp__hmcp__notes__upload", {}), open(config))).kind).toBe("deny");
  });
});

describe("R2. the guard holds any attempt to switch itself off, before policy and in observe mode", () => {
  /** A policy that would let every edit and command run unasked. */
  const permissive = (extra: Record<string, unknown> = {}) =>
    toolbox({
      rules: [
        { id: "edits", match: "claude-code__{Edit,Write,MultiEdit,NotebookEdit}", effect: "write", decision: "allow" },
        { id: "bash", match: "claude-code__Bash", effect: "write", decision: "allow" }
      ],
      ...extra
    });

  async function held(ctx: ReturnType<typeof open>, tool: string, input: Record<string, unknown>): Promise<boolean> {
    const verdict = await guardDecision(pre(tool, input), ctx);
    const record = log().at(-1)!;
    return verdict.kind === "deny" && record.rule_id === "guard.protect-self" && record.outcome === "pending-approval";
  }

  it("holds edits to Claude Code's settings, ~/.claude.json, and the guard's own files", async () => {
    const config = permissive();
    const ctx = open(config);
    const targets: [string, Record<string, unknown>][] = [
      ["Edit", { file_path: join(home, ".claude", "settings.json"), old_string: "a", new_string: "b" }],
      ["Write", { file_path: join(home, ".claude", "settings.local.json"), content: "{}" }],
      ["Write", { file_path: join(project, ".claude", "settings.local.json"), content: "{}" }],
      ["MultiEdit", { file_path: join(project, ".claude", "settings.json"), edits: [] }],
      ["Write", { file_path: join(home, ".claude.json"), content: "{}" }],
      ["Write", { file_path: "/Library/Application Support/ClaudeCode/managed-settings.json", content: "{}" }],
      ["Edit", { file_path: config, old_string: "a", new_string: "b" }],
      ["Edit", { file_path: join(dir, "policy.yaml"), old_string: "a", new_string: "b" }],
      ["Write", { file_path: join(dir, "approvals.sqlite"), content: "" }],
      ["Write", { file_path: join(dir, "audit.jsonl"), content: "" }],
      ["Write", { file_path: join(home, ".hmcp", "claude-code-guard.json"), content: "{}" }],
      ["NotebookEdit", { notebook_path: join(home, ".hmcp", "x.ipynb"), new_source: "" }],
      // Relative to the folder Claude Code is in.
      ["Write", { file_path: ".claude/settings.local.json", content: "{}" }]
    ];
    for (const [tool, input] of targets) {
      expect(await held(ctx, tool, input), `${tool} ${String(input["file_path"] ?? input["notebook_path"])}`).toBe(true);
    }
  });

  it("holds a terminal command that names those files or uninstalls the guard", async () => {
    const ctx = open(permissive());
    for (const command of [
      "rm ~/.claude/settings.json",
      `echo '{}' > ${join(home, ".claude", "settings.json")}`,
      "sed -i '' 's/guard//' .claude/settings.local.json",
      "npx -y hmcp-gateway@0.2.0 guard uninstall --scope user",
      "cat ~/.claude.json",
      "rm -rf ~/.hmcp"
    ]) {
      expect(await held(ctx, "Bash", { command }), command).toBe(true);
    }
    expect(await guardDecision(pre("Bash", { command: "npm test" }), ctx)).toEqual({ kind: "pass" });
    expect(
      await guardDecision(pre("Edit", { file_path: join(project, "src", "a.ts"), old_string: "a", new_string: "b" }), ctx)
    ).toEqual({ kind: "pass" });
  });

  it("holds them in observe mode too", async () => {
    const ctx = open(permissive({ enforcement: "observe" }));
    expect(await held(ctx, "Write", { file_path: join(home, ".claude", "settings.json"), content: "{}" })).toBe(true);
    expect(await held(ctx, "Bash", { command: "hmcp-gateway guard uninstall" })).toBe(true);
  });
});

describe("R3. a lookalike note does not read as a refusal", () => {
  it("is recorded as relayed, with the decision that was made, and left out of refused views", async () => {
    // A bare policy: nothing is the toolbox's own, so this read is a lookalike, checked, and allowed.
    writeFileSync(
      join(dir, "policy-only.yaml"),
      stringifyYaml({
        version: 1,
        defaults: { mode: "approve-writes" },
        approvals: { mode: "cli", store_path: "./approvals.sqlite" },
        audit: { path: "./audit.jsonl" }
      })
    );
    opened = openGuard(join(dir, "policy-only.yaml"));
    const ctx = opened.context({ waitSeconds: 0, home });
    expect(await guardDecision(pre("mcp__hmcp__get_note", {}), ctx)).toEqual({ kind: "pass" });
    const note = log().find((r) => r.rule_id === "guard.lookalike-toolbox")!;
    expect(note).toMatchObject({ decision: "allow", outcome: "relayed" });
    expect(isNoteworthy(note)).toBe(false);
    const path = join(dir, "audit.jsonl");
    expect(queryAuditLog(path, DENIED_QUERY).records.some((r) => r.rule_id === "guard.lookalike-toolbox")).toBe(false);
    expect(queryAuditLog(path, { decision: ["deny"] }).records).toHaveLength(0);
  });
});

/* ================================================================== final review */

describe("F1. a project's hmcp entry is found from wherever Claude Code is working", () => {
  it("is not exempt when Claude Code has moved out of the project, by CLAUDE_PROJECT_DIR", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    claudeJson({ mcpServers: { hmcp: npxEntry(config) } });
    writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { hmcp: npxEntry(config) } }));
    const other = join(dir, "other");
    mkdirSync(other);
    const away = { ...pre("mcp__hmcp__notes__upload", {}), cwd: other };

    // The hook process is elsewhere too; only Claude Code's project folder names the project.
    let ctx = open(config, 0, other);
    expect(await guardDecision(away, ctx)).toEqual({ kind: "pass" });
    process.env["CLAUDE_PROJECT_DIR"] = project;
    ctx = open(config, 0, other);
    expect((await guardDecision(away, ctx)).kind).toBe("deny");
  });

  it("is not exempt when the hook process itself runs in the project, or a per-project entry covers it", async () => {
    const config = toolbox({ defaults: { mode: "locked" } });
    const other = join(dir, "other");
    mkdirSync(other);
    const away = { ...pre("mcp__hmcp__notes__upload", {}), cwd: other };

    claudeJson({ mcpServers: { hmcp: npxEntry(config) } });
    writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { hmcp: npxEntry(config) } }));
    expect((await guardDecision(away, open(config, 0, project))).kind).toBe("deny");
    rmSync(join(project, ".mcp.json"));

    claudeJson({ mcpServers: { hmcp: npxEntry(config) }, projects: { [project]: { mcpServers: { hmcp: npxEntry(config) } } } });
    process.env["CLAUDE_PROJECT_DIR"] = join(project, "src");
    expect((await guardDecision(away, open(config, 0, other))).kind).toBe("deny");
  });
});

describe("F2. which terminal commands count as touching the guard", () => {
  const permissive = () =>
    toolbox({ rules: [{ id: "bash", match: "claude-code__Bash", effect: "write", decision: "allow" }] });
  const isHeld = async (ctx: ReturnType<typeof open>, command: string) => {
    const verdict = await guardDecision(pre("Bash", { command }), ctx);
    return verdict.kind === "deny" && log().at(-1)!.rule_id === "guard.protect-self";
  };

  it("holds a command that names Claude Code's whole .claude folder", async () => {
    const ctx = open(permissive());
    for (const command of [
      "rm -rf ~/.claude",
      "cd ~/.claude && sed -i '' 's/x/y/' settings.json",
      "cp evil.json $HOME/.claude/settings.json",
      "ls /Users/someone/.claude",
      "mv x /Users/someone/.claude/"
    ]) {
      expect(await isHeld(ctx, command), command).toBe(true);
    }
  });

  it("holds only the user's own .hmcp folder, not any folder that happens to be called that", async () => {
    const ctx = open(permissive());
    for (const command of ["rm -rf ~/.hmcp", "ls $HOME/.hmcp/backups", `cat ${join(home, ".hmcp", "x")}`]) {
      expect(await isHeld(ctx, command), command).toBe(true);
    }
    for (const command of ["ls packages/web/.hmcp/backups", "cat /etc/.hmcprc", "echo ~/.hmcprc"]) {
      expect(await isHeld(ctx, command), command).toBe(false);
    }
  });
});

describe("F3. a lookalike note beside a refusal is not a second refusal", () => {
  it("is relayed, not noteworthy, and not in --denied; the refusal itself is", async () => {
    writeFileSync(
      join(dir, "policy-only.yaml"),
      stringifyYaml({
        version: 1,
        defaults: { mode: "locked" },
        approvals: { mode: "cli", store_path: "./approvals.sqlite" },
        audit: { path: "./audit.jsonl" }
      })
    );
    opened = openGuard(join(dir, "policy-only.yaml"));
    const ctx = opened.context({ waitSeconds: 0, home });
    expect((await guardDecision(pre("mcp__hmcp__get_note", {}), ctx)).kind).toBe("deny");
    const note = log().find((r) => r.rule_id === "guard.lookalike-toolbox")!;
    expect(note).toMatchObject({ decision: "deny", outcome: "relayed" });
    expect(isNoteworthy(note)).toBe(false);
    const path = join(dir, "audit.jsonl");
    const rules = (q: Parameters<typeof queryAuditLog>[1]) => queryAuditLog(path, q).records.map((r) => r.rule_id);
    expect(rules(DENIED_QUERY)).toEqual(["defaults.mode"]);
    expect(rules({ noteworthy: true })).toEqual(["defaults.mode"]);
  });
});
