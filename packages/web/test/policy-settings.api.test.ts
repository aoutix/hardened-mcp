import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { loadPolicy, policyDigest, queryAuditLog } from "hmcp-core";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { publishSurface, tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * The console's general policy writers: one setting, any rule, the whole file.
 *
 * Four gateways, because most of what matters is what is refused: `file` can
 * be written; `inline` keeps its policy in gateway.yaml; `frozen` sets
 * `policy_writes: false`; `narrow` sets `policy_overrides: false`, so it may
 * tighten but never loosen.
 */
const TOKEN = "test-token-abcdefghijklmnop";

let dir: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let fileGw: GatewayFixture;
let narrowGw: GatewayFixture;
let pristine: string;

const SURFACE = [
  tool("get_note", { effect: "read" }),
  tool("create_note", { effect: "write" }),
  tool("delete_note", { effect: "destructive" })
];

const RULES = [
  "# Lookups are harmless.",
  "- id: allow-reads",
  '  match: "get_*"',
  "  effect: read",
  "  decision: allow",
  "- id: approve-writes",
  '  match: "create_*"',
  "  effect: write",
  "  decision: approve",
  "- id: refuse-deletes",
  '  match: "delete_*"',
  "  effect: destructive",
  "  decision: deny",
  "  reason: never delete"
];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-policy-settings-"));
  fileGw = writeGatewayFixture(join(dir, "file-gw"), { id: "file", name: "file-gw", policyFile: true, audit: true, rules: RULES });
  const inlineGw = writeGatewayFixture(join(dir, "inline-gw"), { id: "inline", name: "inline-gw", audit: true, rules: RULES });
  const frozenGw = writeGatewayFixture(join(dir, "frozen-gw"), {
    id: "frozen",
    name: "frozen-gw",
    policyFile: true,
    policyWrites: false,
    audit: true,
    rules: RULES
  });
  narrowGw = writeGatewayFixture(join(dir, "narrow-gw"), { id: "narrow", name: "narrow-gw", policyFile: true, audit: true, rules: RULES });
  writeFileSync(narrowGw.configPath, readFileSync(narrowGw.configPath, "utf8").replace("version: 1\n", "version: 1\npolicy_overrides: false\n"));
  for (const f of [fileGw, inlineGw, frozenGw, narrowGw]) publishSurface(f, SURFACE);
  pristine = readFileSync(fileGw.policyPath!, "utf8");

  const registryPath = join(dir, "servers.json");
  writeFileSync(
    registryPath,
    JSON.stringify({ version: 1, servers: [fileGw.entry, inlineGw.entry, frozenGw.entry, narrowGw.entry] })
  );
  const uiDir = join(dir, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");

  server = createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir, port: 0, actor: "tester" });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  server.close();
  server = createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir, port, actor: "tester" });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ token: TOKEN })
  });
  const setCookie = res.headers.getSetCookie();
  cookies = setCookie.map((c) => c.split(";")[0]).join("; ");
  csrf = setCookie.find((c) => c.startsWith("hmcp_csrf="))!.split(";")[0]!.split("=")[1]!;
});

afterAll(async () => {
  closeStores();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => writeFileSync(fileGw.policyPath!, pristine, "utf8"));

async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const digestOf = (f: GatewayFixture) => policyDigest(loadPolicy(f.policyPath!));
const auditIds = (f: GatewayFixture) => queryAuditLog(f.auditPath, { limit: 50 }).records.map((r) => r.rule_id);

describe("PUT policy/setting", () => {
  it("changes one setting, keeps the comments, and records the before and after", async () => {
    const res = await call("PUT", "/api/v1/servers/file/policy/setting", {
      path: "defaults.mode",
      value: "locked",
      expectedDigest: digestOf(fileGw)
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ path: "defaults.mode", before: "read-only", after: "locked", loosens: false });
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristine.replace("mode: read-only", "mode: locked"));
    const record = queryAuditLog(fileGw.auditPath, { limit: 50 }).records.find((r) => r.rule_id === "policy.setting")!;
    expect(record.reason).toContain('defaults.mode changed from "read-only" to "locked"');
    expect(record.component).toBe("hmcp-web");
  });

  it("refuses a loosening until it is acknowledged", async () => {
    const body = { path: "enforcement", value: "observe", expectedDigest: digestOf(fileGw) };
    const refused = await call("PUT", "/api/v1/servers/file/policy/setting", body);
    expect(refused.status).toBe(422);
    expect(refused.body["error"]["detail"]).toEqual({ needs: "loosens" });
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristine);

    const ok = await call("PUT", "/api/v1/servers/file/policy/setting", { ...body, acknowledged: { loosens: true } });
    expect(ok.status).toBe(200);
    expect(loadPolicy(fileGw.policyPath!).enforcement).toBe("observe");
  });

  it("shows the new value on the protection view", async () => {
    await call("PUT", "/api/v1/servers/file/policy/setting", {
      path: "on_tool_change",
      value: "deny",
      expectedDigest: digestOf(fileGw)
    });
    const view = await call("GET", "/api/v1/servers/file/protection");
    expect(view.body).toMatchObject({
      onToolChange: "deny",
      enforcement: "enforce",
      results: { onInjection: "label", onSecret: "warn" },
      defaults: { mode: "read-only", onUnclassified: "deny" }
    });
    expect(view.body["audit"]["onFailure"]).toBe("refuse");
  });

  it("refuses a stale digest with 409", async () => {
    const res = await call("PUT", "/api/v1/servers/file/policy/setting", { path: "defaults.mode", value: "locked", expectedDigest: "stale" });
    expect(res.status).toBe(409);
  });

  it("refuses an inline policy and policy_writes: false with 422", async () => {
    for (const id of ["inline", "frozen"]) {
      const res = await call("PUT", `/api/v1/servers/${id}/policy/setting`, { path: "defaults.mode", value: "locked", expectedDigest: "x" });
      expect(res.status).toBe(422);
    }
  });

  it("refuses a loosening outright under policy_overrides: false", async () => {
    const res = await call("PUT", "/api/v1/servers/narrow/policy/setting", {
      path: "egress.allow_http",
      value: true,
      expectedDigest: digestOf(narrowGw),
      acknowledged: { loosens: true }
    });
    expect(res.status).toBe(422);
    expect(res.body["error"]["message"]).toContain("policy_overrides");
  });

  it("refuses a path off the allow-list, a bad value, and an unknown key with 400", async () => {
    const d = digestOf(fileGw);
    expect((await call("PUT", "/api/v1/servers/file/policy/setting", { path: "audit.path", value: "/x", expectedDigest: d })).status).toBe(400);
    expect((await call("PUT", "/api/v1/servers/file/policy/setting", { path: "defaults.mode", value: "open", expectedDigest: d })).status).toBe(400);
    expect(
      (await call("PUT", "/api/v1/servers/file/policy/setting", { path: "defaults.mode", value: "locked", expectedDigest: d, extra: 1 })).status
    ).toBe(400);
    expect((await call("PUT", "/api/v1/servers/file/policy/setting", { path: "defaults.mode", value: "locked" })).status).toBe(400);
  });
});

describe("policy rules", () => {
  it("previews a change against every served tool and writes nothing", async () => {
    const res = await call("POST", "/api/v1/servers/file/policy/rules/preview", {
      op: "set",
      ruleId: "approve-writes",
      rule: { id: "approve-writes", match: "create_*", effect: "write", decision: "allow" }
    });
    expect(res.status).toBe(200);
    expect(res.body["changes"]).toEqual([expect.objectContaining({ tool: "create_note", before: "approve", after: "allow" })]);
    expect(res.body["loosens"]).toBe(true);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristine);
  });

  it("rewrites a hand-written rule, needing the acknowledgement when it loosens", async () => {
    const body = {
      rule: { id: "approve-writes", match: "create_*", effect: "write", decision: "allow" },
      expectedDigest: digestOf(fileGw)
    };
    const refused = await call("PUT", "/api/v1/servers/file/policy/rules/approve-writes", body);
    expect(refused.status).toBe(422);
    const ok = await call("PUT", "/api/v1/servers/file/policy/rules/approve-writes", { ...body, acknowledged: { loosens: true } });
    expect(ok.status).toBe(200);
    expect(ok.body["previous"]).toMatchObject({ decision: "approve" });
    expect(loadPolicy(fileGw.policyPath!).rules[1]!.decision).toBe("allow");
    expect(auditIds(fileGw)).toContain("policy.rule.set");
  });

  it("adds a tightening rule at a position without asking", async () => {
    const res = await call("POST", "/api/v1/servers/file/policy/rules", {
      rule: { id: "lock-get-secret", match: "get_secret", effect: "read", decision: "deny" },
      index: 0,
      expectedDigest: digestOf(fileGw)
    });
    expect(res.status).toBe(200);
    expect(loadPolicy(fileGw.policyPath!).rules[0]!.id).toBe("lock-get-secret");
    expect(readFileSync(fileGw.policyPath!, "utf8")).toContain("# Lookups are harmless.");
    expect(auditIds(fileGw)).toContain("policy.rule.add");
  });

  it("refuses a regular expression from the browser", async () => {
    const res = await call("POST", "/api/v1/servers/file/policy/rules", {
      rule: { id: "q", match: "get_*", decision: "allow", args: { q: { pattern: "^(a+)+$" } } },
      expectedDigest: digestOf(fileGw)
    });
    expect(res.status).toBe(422);
    expect(res.body["error"]["message"]).toContain("regular expression");
  });

  it("deletes a refusal only once the loosening is acknowledged", async () => {
    // Read-only still refuses delete_note without "refuse-deletes", but removing a
    // refusal is graded by its shape too: it also covered tools not served now.
    const url = `/api/v1/servers/file/policy/rules/refuse-deletes?expectedDigest=${digestOf(fileGw)}`;
    const refused = await call("DELETE", url);
    expect(refused.status).toBe(422);
    expect(refused.body["error"]["detail"]).toMatchObject({ needs: "loosens" });
    const res = await call("DELETE", `${url}&acknowledged=loosens`);
    expect(res.status).toBe(200);
    expect(auditIds(fileGw)).toContain("policy.rule.delete");

    writeFileSync(fileGw.policyPath!, pristine);
    const reads = await call("DELETE", `/api/v1/servers/file/policy/rules/allow-reads?expectedDigest=${digestOf(fileGw)}`);
    // Reads still run under read-only, so removing allow-reads tightens nothing and loosens nothing.
    expect(reads.status).toBe(200);
    expect((await call("DELETE", `/api/v1/servers/file/policy/rules/nope?expectedDigest=${digestOf(fileGw)}`)).status).toBe(404);
  });

  it("reorders, and refuses a list that is not a permutation", async () => {
    const bad = await call("POST", "/api/v1/servers/file/policy/rules/order", {
      order: ["allow-reads", "allow-reads", "refuse-deletes"],
      expectedDigest: digestOf(fileGw)
    });
    expect(bad.status).toBe(422);
    const ok = await call("POST", "/api/v1/servers/file/policy/rules/order", {
      order: ["refuse-deletes", "allow-reads", "approve-writes"],
      expectedDigest: digestOf(fileGw)
    });
    expect(ok.status).toBe(200);
    expect(ok.body["changes"]).toEqual([]);
    expect(loadPolicy(fileGw.policyPath!).rules.map((r) => r.id)).toEqual(["refuse-deletes", "allow-reads", "approve-writes"]);
    expect(auditIds(fileGw)).toContain("policy.rule.order");
  });

  it("refuses a stale digest, an inline policy and policy_writes: false", async () => {
    const rule = { id: "x", match: "x", decision: "deny" };
    expect((await call("POST", "/api/v1/servers/file/policy/rules", { rule, expectedDigest: "stale" })).status).toBe(409);
    expect((await call("POST", "/api/v1/servers/inline/policy/rules", { rule, expectedDigest: "x" })).status).toBe(422);
    expect((await call("POST", "/api/v1/servers/frozen/policy/rules", { rule, expectedDigest: "x" })).status).toBe(422);
  });
});

describe("the policy file", () => {
  it("previews invalid YAML as an answer with its error", async () => {
    const res = await call("POST", "/api/v1/servers/file/policy/file/preview", { text: "version: 1\nrules: [\n" });
    expect(res.status).toBe(200);
    expect(res.body["valid"]).toBe(false);
    expect(res.body["error"]).toContain("YAML");
  });

  it("previews a diff and what changes for each tool", async () => {
    const text = pristine.replace("  decision: approve", "  decision: deny");
    const res = await call("POST", "/api/v1/servers/file/policy/file/preview", { text });
    expect(res.body).toMatchObject({ valid: true, loosens: false });
    expect(res.body["changes"]).toEqual([expect.objectContaining({ tool: "create_note", before: "approve", after: "deny" })]);
    const lines = (res.body["diff"] as { lines: string[] }[]).flatMap((h) => h.lines);
    expect(lines).toContain("-    decision: approve");
    expect(lines).toContain("+    decision: deny");
  });

  it("refuses invalid YAML on write with 422", async () => {
    const res = await call("PUT", "/api/v1/servers/file/policy/file", { text: "version: 1\nrules: [\n", expectedDigest: digestOf(fileGw) });
    expect(res.status).toBe(422);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristine);
  });

  it("writes the text, needing the acknowledgement for a loosening, and records it", async () => {
    const text = pristine.replace("  enabled: true", "  enabled: false");
    const body = { text, expectedDigest: digestOf(fileGw) };
    expect((await call("PUT", "/api/v1/servers/file/policy/file", body)).status).toBe(422);
    // Recorded before the log is switched off: the record of turning it off is the last one it takes.
    const ok = await call("PUT", "/api/v1/servers/file/policy/file", { ...body, acknowledged: { loosens: true } });
    expect(ok.status).toBe(200);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(text);
    expect(auditIds(fileGw)).toContain("policy.file-edit");
  });

  it("treats a new allow rule for a tool that is not served as loosening, here and under policy_overrides: false", async () => {
    const added = 'rules:\n  - id: allow-archive\n    match: "archive_*"\n    decision: allow\n';
    const text = pristine.replace("rules:\n", added);
    const preview = await call("POST", "/api/v1/servers/file/policy/file/preview", { text });
    expect(preview.body).toMatchObject({ valid: true, loosens: true, changes: [] });
    const refused = await call("PUT", "/api/v1/servers/file/policy/file", { text, expectedDigest: digestOf(fileGw) });
    expect(refused.status).toBe(422);
    expect(refused.body["error"]["detail"]).toMatchObject({ needs: "loosens" });
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristine);

    const narrow = readFileSync(narrowGw.policyPath!, "utf8");
    const rule = { id: "allow-archive", match: "archive_*", decision: "allow" };
    const locked = await call("POST", "/api/v1/servers/narrow/policy/rules", {
      rule,
      expectedDigest: digestOf(narrowGw),
      acknowledged: { loosens: true }
    });
    expect(locked.status).toBe(422);
    expect(locked.body["error"]["message"]).toContain("policy_overrides");
    const lockedFile = await call("PUT", "/api/v1/servers/narrow/policy/file", {
      text: narrow.replace("rules:\n", added),
      expectedDigest: digestOf(narrowGw),
      acknowledged: { loosens: true }
    });
    expect(lockedFile.status).toBe(422);
    expect(readFileSync(narrowGw.policyPath!, "utf8")).toBe(narrow);
  });

  it("refuses a stale digest, an inline policy and policy_writes: false", async () => {
    expect((await call("PUT", "/api/v1/servers/file/policy/file", { text: pristine + "\n", expectedDigest: "stale" })).status).toBe(409);
    expect((await call("PUT", "/api/v1/servers/inline/policy/file", { text: "version: 1\n", expectedDigest: "x" })).status).toBe(422);
    expect((await call("PUT", "/api/v1/servers/frozen/policy/file", { text: "version: 1\n", expectedDigest: "x" })).status).toBe(422);
  });

  it("serves the file with its digest", async () => {
    const res = await call("GET", "/api/v1/servers/file/policy/file");
    expect(res.body).toMatchObject({ text: pristine, digest: digestOf(fileGw), writable: { ok: true } });
  });
});
