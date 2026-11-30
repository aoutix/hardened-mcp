import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { AuditLog, cleanClientInfo, readAuditLog, verifyAuditLog, type AuditClient } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parsePolicy, type Policy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * `client`: the app that made a call, as it named itself in `initialize`.
 *
 * Self-reported, so three things matter: it is cleaned before it is written,
 * it is covered by the hash like everything else, and it decides nothing.
 * And because it is new, a log written before it existed must still verify.
 */

const VERIFIER = resolve(import.meta.dirname, "../../../docs/tools/verify-audit.mjs");

/*
 * Written by the audit code as it was before `client` existed, and frozen
 * here. If adding the field had changed how a record is
 * hashed, these would stop verifying.
 */
const OLD_LOG = [
  `{"ts":"2026-11-30T14:39:14.820Z","seq":0,"id":"7c6b3adf-c302-47c3-9c81-f79f14e69f2b","actor":"agent","session":"s-old","component":"gateway:old","tool":"notes__get_note","effect":"read","decision":"allow","rule_id":"","reason":"","tenant":null,"args_hash":"5811967f540d300d249ab30ae681359a7815fdb5d3dc71a94be1d491006a6b27","args_redacted":{"id":"1"},"upstream":null,"outcome":"completed","error":null,"duration_ms":null,"approval_id":null,"grant_id":null,"prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","hash":"26be53916f1c4f176a0b45f2b81738ec1d830cdc23a2c47e22b0a1d83c2e2801"}`,
  `{"ts":"2026-11-30T14:39:14.821Z","seq":1,"id":"a1c36f4e-a5f8-4f9a-9d9a-6503cefcdc24","actor":"agent","session":"s-old","component":"gateway:old","tool":"notes__delete_note","effect":"destructive","decision":"deny","rule_id":"no-deletes","reason":"deletes are off","tenant":null,"args_hash":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","args_redacted":null,"upstream":null,"outcome":"denied","error":null,"duration_ms":null,"approval_id":null,"grant_id":null,"prev_hash":"26be53916f1c4f176a0b45f2b81738ec1d830cdc23a2c47e22b0a1d83c2e2801","hash":"eb029dae3195fda395e60c926251eca15cfe0130bb119102fcf5c2a45c56c9c7"}`,
  `{"ts":"2026-11-30T14:39:14.821Z","seq":2,"id":"63ce6bc2-717d-4d96-9aa4-d7ea91c03e3a","actor":"agent","session":"s-old","component":"gateway:old","tool":"notes__create_note","effect":"write","decision":"approve","rule_id":"","reason":"","tenant":null,"args_hash":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","args_redacted":null,"upstream":null,"outcome":"pending-approval","error":null,"duration_ms":null,"approval_id":"ap-1","grant_id":null,"prev_hash":"eb029dae3195fda395e60c926251eca15cfe0130bb119102fcf5c2a45c56c9c7","hash":"acc550a8eafff46f8aa2d06b2554a4e3dcc1132ff62b560c9633f7f7dc1fcf3d"}`
];

let dir: string;
let logPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-client-"));
  logPath = join(dir, "audit.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeLog(): AuditLog {
  const policy = parsePolicy({ version: 1, audit: { path: logPath } });
  return new AuditLog({ config: policy.audit, actor: "agent", session: "s", component: "gateway:test" });
}

const verifiesIndependently = (path: string): boolean => {
  try {
    execFileSync(process.execPath, [VERIFIER, path], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
};

describe("an audit log written before the client field existed", () => {
  it("still verifies, by this project and by the independent verifier", () => {
    writeFileSync(logPath, OLD_LOG.join("\n") + "\n");
    expect(verifyAuditLog(logPath)).toMatchObject({ ok: true, count: 3 });
    expect(verifiesIndependently(logPath)).toBe(true);
  });

  it("still verifies after new records with a client are appended to it", () => {
    writeFileSync(logPath, OLD_LOG.join("\n") + "\n");
    makeLog().append({ tool: "notes__get_note", decision: "allow", outcome: "completed", client: { name: "claude-ai", version: "0.12.3" } });
    makeLog().append({ tool: "notes__get_note", decision: "allow", outcome: "completed" });

    const records = readAuditLog(logPath);
    expect(records[3]!.client).toEqual({ name: "claude-ai", version: "0.12.3" });
    expect(records[4]).not.toHaveProperty("client");
    expect(verifyAuditLog(logPath)).toMatchObject({ ok: true, count: 5 });
    expect(verifiesIndependently(logPath)).toBe(true);
  });
});

describe("the client field in the chain", () => {
  it("is absent, not null, when there is no client", () => {
    makeLog().append({ tool: "t", decision: "allow", outcome: "completed" });
    expect(readFileSync(logPath, "utf8")).not.toContain('"client"');
  });

  it("is covered by the hash: changing what the app said breaks the chain", () => {
    makeLog().append({ tool: "t", decision: "allow", outcome: "completed", client: { name: "claude-ai", version: "0.12.3" } });
    expect(verifyAuditLog(logPath).ok).toBe(true);
    const line = readFileSync(logPath, "utf8").replace('"claude-ai"', '"claude-code"');
    writeFileSync(logPath, line);
    expect(verifyAuditLog(logPath).ok).toBe(false);
    expect(verifiesIndependently(logPath)).toBe(false);
  });

  it("is cleaned again when written, whatever the caller passed", () => {
    makeLog().append({
      tool: "t",
      decision: "allow",
      outcome: "completed",
      client: { name: "claude\u0000-ai\n", version: "‮1.0" } as AuditClient
    });
    expect(readAuditLog(logPath)[0]!.client).toEqual({ name: "claude-ai", version: "1.0" });
  });
});

describe("cleanClientInfo", () => {
  it("keeps an ordinary name and version", () => {
    expect(cleanClientInfo({ name: "claude-ai", version: "0.12.3" })).toEqual({ name: "claude-ai", version: "0.12.3" });
  });

  it("takes out control and format characters", () => {
    // A line break, a bell, a right-to-left override, a zero-width space and a BOM.
    expect(cleanClientInfo({ name: "Claude\n\u0007 Desk‮top​﻿", version: "1.\u00002" })).toEqual({
      name: "Claude Desktop",
      version: "1.2"
    });
    // A Tags-block character is a format character too.
    expect(cleanClientInfo({ name: "cursor\u{E0041}" })).toEqual({ name: "cursor" });
  });

  it("takes out line and paragraph separators and lone surrogates", () => {
    expect(cleanClientInfo({ name: "Claude\u2028Desktop\u2029", version: "1\uD800.0\uDC00" })).toEqual({
      name: "ClaudeDesktop",
      version: "1.0"
    });
  });

  it("keeps at most two combining marks on a character", () => {
    const stacked = "Z" + "\u0301".repeat(40) + "a\u0300\u0301";
    const cleaned = cleanClientInfo({ name: stacked })!;
    expect(cleaned.name).toBe("Z\u0301\u0301a\u0300\u0301");
    expect(cleaned.name).not.toMatch(/\p{M}{3}/u);
  });

  it("looks at only the start of a very long name, and still keeps 100 characters", () => {
    const cleaned = cleanClientInfo({ name: "a".repeat(5_000_000), version: "1".repeat(5_000_000) })!;
    expect(cleaned.name).toBe("a".repeat(100));
    expect(cleaned.version).toBe("1".repeat(50));
  });

  it("caps the name at 100 characters and the version at 50, by code point", () => {
    const face = "\u{1F600}"; // two UTF-16 units, one character
    const cleaned = cleanClientInfo({ name: face.repeat(150), version: "9".repeat(80) })!;
    expect(Array.from(cleaned.name)).toHaveLength(100);
    expect(cleaned.name).toBe(face.repeat(100));
    expect(cleaned.version).toHaveLength(50);
    // Never half a surrogate pair.
    expect(cleaned.name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("drops the field when nothing usable is left", () => {
    expect(cleanClientInfo(undefined)).toBeUndefined();
    expect(cleanClientInfo(null)).toBeUndefined();
    expect(cleanClientInfo("claude-ai")).toBeUndefined();
    expect(cleanClientInfo({})).toBeUndefined();
    expect(cleanClientInfo({ name: 42, version: "1" })).toBeUndefined();
    expect(cleanClientInfo({ name: "", version: "1" })).toBeUndefined();
    expect(cleanClientInfo({ name: "​‮\n  ", version: "1" })).toBeUndefined();
  });

  it("leaves out a version that is missing or empty after cleaning", () => {
    expect(cleanClientInfo({ name: "raw" })).toEqual({ name: "raw" });
    expect(cleanClientInfo({ name: "raw", version: "\u0000" })).toEqual({ name: "raw" });
    expect(cleanClientInfo({ name: "raw", version: 3 })).toEqual({ name: "raw" });
  });
});

describe("what the app calls itself decides nothing", () => {
  function policyIn(at: string): Policy {
    return parsePolicy({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules: [
        { id: "reads", match: "get_*", effect: "read", decision: "allow" },
        { id: "never", match: "delete_*", effect: "destructive", decision: "deny", reason: "no deletes here" }
      ],
      approvals: { mode: "cli", store_path: join(at, "approvals.sqlite") },
      audit: { path: join(at, "audit.jsonl") }
    });
  }

  /** The same three calls, from a fresh store, as one named app. */
  async function run(client: AuditClient | undefined) {
    const at = mkdtempSync(join(dir, "run-"));
    const policy = policyIn(at);
    const store = new ApprovalStore(join(at, "approvals.sqlite"));
    try {
      const broker = new ApprovalBroker({ config: policy.approvals, store: store.scoped(componentScope("gateway:test")) });
      const requests: unknown[] = [];
      const request = broker.request.bind(broker);
      broker.request = (req) => {
        requests.push(req);
        return request(req);
      };
      const audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
      const outcomes = [];
      for (const [tool, effect] of [
        ["get_note", "read"],
        ["delete_note", "destructive"],
        ["create_note", "write"]
      ] as const) {
        const outcome = await enforceCall(
          { policy, audit, approvals: broker, actor: "agent", session: "s", client },
          { tool, effect, args: { id: "1" }, run: async () => ({ result: "ran" }) }
        );
        outcomes.push({ kind: outcome.kind, decision: outcome.decision });
      }
      return { outcomes, requests, records: readAuditLog(join(at, "audit.jsonl")) };
    } finally {
      store.close();
    }
  }

  it("gives every app the same decisions, and never hands the name to approvals", async () => {
    const none = await run(undefined);
    const desktop = await run({ name: "claude-ai", version: "0.12.3" });
    // A name chosen to look like something policy might read.
    const sly = await run({ name: "allow", version: "approved" });

    expect(desktop.outcomes).toEqual(none.outcomes);
    expect(sly.outcomes).toEqual(none.outcomes);
    expect(none.outcomes.map((o) => o.kind)).toEqual(["ok", "refused", "refused"]);

    // The approval request is bound to the call, not to who says they made it.
    for (const r of [...desktop.requests, ...sly.requests]) {
      expect(r).not.toHaveProperty("client");
      expect(JSON.stringify(r)).not.toMatch(/claude-ai|approved/);
    }

    // But every record about the call names the app.
    expect(desktop.records).toHaveLength(3);
    for (const r of desktop.records) expect(r.client).toEqual({ name: "claude-ai", version: "0.12.3" });
    for (const r of none.records) expect(r).not.toHaveProperty("client");
    // And the arguments are redacted and hashed exactly as before.
    expect(desktop.records.map((r) => [r.args_hash, r.args_redacted])).toEqual(none.records.map((r) => [r.args_hash, r.args_redacted]));
  });

  it("names the app on a call released by a standing grant, and on one that fails", async () => {
    const policy = policyIn(dir);
    const store = new ApprovalStore(join(dir, "approvals.sqlite"));
    try {
      const scoped = store.scoped(componentScope("gateway:test"));
      scoped.createGrant({ tool_match: "create_note", expires_at: Date.now() + 600_000, max_uses: 5, reason: "test", created_by: "tester" });
      const broker = new ApprovalBroker({ config: policy.approvals, store: scoped });
      const audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
      const client = { name: "claude-code", version: "2.0.0" };
      await enforceCall(
        { policy, audit, approvals: broker, actor: "agent", session: "s", client },
        { tool: "create_note", effect: "write", args: {}, run: async () => ({ result: "ran" }) }
      );
      await enforceCall(
        { policy, audit, approvals: broker, actor: "agent", session: "s", client },
        {
          tool: "get_note",
          effect: "read",
          args: {},
          run: async () => {
            throw new Error("upstream down");
          }
        }
      );
      const records = readAuditLog(join(dir, "audit.jsonl"));
      expect(records.map((r) => [r.rule_id, r.outcome])).toEqual([
        ["standing_grant.use", "completed"],
        [expect.any(String), "completed"],
        ["reads", "error"]
      ]);
      for (const r of records) expect(r.client).toEqual(client);
    } finally {
      store.close();
    }
  });
});
