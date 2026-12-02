import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ApprovalBroker, ApprovalStore } from "../src/approvals.js";
import { AuditLog, cleanVia, readAuditLog, verifyAuditLog, type AuditVia } from "../src/audit.js";
import { enforceCall } from "../src/enforce.js";
import { parsePolicy } from "../src/policy.js";
import { componentScope } from "../src/tenant.js";

/**
 * `via`: the sign-in connection and app a call came through, when the caller
 * used the gateway's own sign-in. New, like `client` was, so a log written
 * before it existed must still verify, and it must be covered by the hash.
 */

const VERIFIER = resolve(import.meta.dirname, "../../../docs/tools/verify-audit.mjs");

/* Written by the audit code as it was before `via` (and `client`) existed, and frozen here. */
const OLD_LOG = [
  `{"ts":"2026-11-30T14:39:14.820Z","seq":0,"id":"7c6b3adf-c302-47c3-9c81-f79f14e69f2b","actor":"agent","session":"s-old","component":"gateway:old","tool":"notes__get_note","effect":"read","decision":"allow","rule_id":"","reason":"","tenant":null,"args_hash":"5811967f540d300d249ab30ae681359a7815fdb5d3dc71a94be1d491006a6b27","args_redacted":{"id":"1"},"upstream":null,"outcome":"completed","error":null,"duration_ms":null,"approval_id":null,"grant_id":null,"prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","hash":"26be53916f1c4f176a0b45f2b81738ec1d830cdc23a2c47e22b0a1d83c2e2801"}`,
  `{"ts":"2026-11-30T14:39:14.821Z","seq":1,"id":"a1c36f4e-a5f8-4f9a-9d9a-6503cefcdc24","actor":"agent","session":"s-old","component":"gateway:old","tool":"notes__delete_note","effect":"destructive","decision":"deny","rule_id":"no-deletes","reason":"deletes are off","tenant":null,"args_hash":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","args_redacted":null,"upstream":null,"outcome":"denied","error":null,"duration_ms":null,"approval_id":null,"grant_id":null,"prev_hash":"26be53916f1c4f176a0b45f2b81738ec1d830cdc23a2c47e22b0a1d83c2e2801","hash":"eb029dae3195fda395e60c926251eca15cfe0130bb119102fcf5c2a45c56c9c7"}`
];

const VIA: AuditVia = { connection: "conn_abc123", client_id: "dcr_client_1", label: "Asha's laptop" };

let dir: string;
let logPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-via-"));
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

describe("an audit log written before the via field existed", () => {
  it("still verifies after records with and without via are appended to it", () => {
    writeFileSync(logPath, OLD_LOG.join("\n") + "\n");
    makeLog().append({ tool: "notes__get_note", decision: "allow", outcome: "completed", via: VIA });
    makeLog().append({ tool: "notes__get_note", decision: "allow", outcome: "completed" });

    const records = readAuditLog(logPath);
    expect(records[2]!.via).toEqual(VIA);
    expect(records[3]).not.toHaveProperty("via");
    expect(verifyAuditLog(logPath)).toMatchObject({ ok: true, count: 4 });
    expect(verifiesIndependently(logPath)).toBe(true);
  });
});

describe("the via field in the chain", () => {
  it("is absent, not null, when the call did not come through the sign-in", () => {
    makeLog().append({ tool: "t", decision: "allow", outcome: "completed" });
    expect(readFileSync(logPath, "utf8")).not.toContain('"via"');
  });

  it("is covered by the hash: changing the connection breaks the chain", () => {
    makeLog().append({ tool: "t", decision: "allow", outcome: "completed", via: VIA });
    expect(verifyAuditLog(logPath).ok).toBe(true);
    writeFileSync(logPath, readFileSync(logPath, "utf8").replace("conn_abc123", "conn_other1"));
    expect(verifyAuditLog(logPath).ok).toBe(false);
    expect(verifiesIndependently(logPath)).toBe(false);
  });
});

describe("cleanVia", () => {
  it("keeps the ids and the label as they are", () => {
    expect(cleanVia(VIA)).toEqual(VIA);
    const cimd = { connection: "conn_1", client_id: "https://claude.ai/oauth/client-metadata.json" };
    expect(cleanVia(cimd)).toEqual(cimd);
  });

  it("drops the whole field unless both are non-empty strings", () => {
    for (const raw of [undefined, null, "conn", {}, { connection: "c" }, { client_id: "x" }, { connection: "", client_id: "x" }, { connection: 1, client_id: "x" }]) {
      expect(cleanVia(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });

  it("takes out control characters and caps the length", () => {
    const cleaned = cleanVia({ connection: "conn_\n1\u0007", client_id: "a".repeat(5000), label: "‮Asha\n" + "x".repeat(500) })!;
    expect(cleaned.connection).toBe("conn_1");
    expect(cleaned.client_id).toHaveLength(2048);
    expect(cleaned.label).toBe(`Asha${"x".repeat(96)}`);
  });

  it("leaves out a label that is missing, not a string, or empty once cleaned", () => {
    for (const label of [undefined, null, 7, "", "  ", "\u0000\n"]) {
      expect(cleanVia({ connection: "c", client_id: "x", label }), JSON.stringify(label)).toEqual({ connection: "c", client_id: "x" });
    }
  });
});

describe("via through enforceCall", () => {
  it("is on every record about the call, and changes no decision", async () => {
    const policy = parsePolicy({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules: [
        { id: "reads", match: "get_*", effect: "read", decision: "allow" },
        { id: "never", match: "delete_*", effect: "destructive", decision: "deny" }
      ],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: logPath }
    });
    const store = new ApprovalStore(join(dir, "approvals.sqlite"));
    try {
      const broker = new ApprovalBroker({ config: policy.approvals, store: store.scoped(componentScope("gateway:test")) });
      const audit = new AuditLog({ config: policy.audit, component: "gateway:test", actor: "agent" });
      const kinds = [];
      for (const [tool, effect] of [
        ["get_note", "read"],
        ["delete_note", "destructive"],
        ["create_note", "write"]
      ] as const) {
        const outcome = await enforceCall(
          { policy, audit, approvals: broker, actor: "oauth:Asha", session: "s", via: VIA },
          { tool, effect, args: { id: "1" }, run: async () => ({ result: "ran" }) }
        );
        kinds.push(outcome.kind);
      }
      expect(kinds).toEqual(["ok", "refused", "refused"]);
      const records = readAuditLog(logPath);
      expect(records).toHaveLength(3);
      for (const r of records) expect(r.via).toEqual(VIA);
    } finally {
      store.close();
    }
  });
});
