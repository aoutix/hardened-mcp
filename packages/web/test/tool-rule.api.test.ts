import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ApprovalStore, loadPolicy, policyDigest, queryAuditLog } from "hmcp-core";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { publishSurface, tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * The console's one policy write: classifying a tool nothing could classify.
 *
 * Two gateways are registered, because the interesting half of this feature is
 * what it refuses. `file` keeps its policy in its own `policy.yaml` and is the
 * only shape that can be written to; `inline` keeps it in `gateway.yaml`, which
 * is the shape every other fixture in this suite uses and the shape this writer
 * must refuse rather than corrupt.
 */
const TOKEN = "test-token-abcdefghijklmnop";

let dir: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let fileGw: GatewayFixture;
let inlineGw: GatewayFixture;
let frozenGw: GatewayFixture;
let pristinePolicy: string;

const SURFACE = [
  tool("get_note", { effect: "read", effectSource: "policy" }),
  tool("create_note", { effect: "write", effectSource: "policy" }),
  tool("delete_note", { effect: "destructive", effectSource: "policy" }),
  tool("frobnicate", { effect: null, effectSource: "unclassified" }),
  tool("flurb", { effect: null, effectSource: "unclassified" }),
  tool("create_widget", { effect: null, effectSource: "unclassified" })
];

const RULES = [
  "- id: allow-reads",
  '  match: "get_*"',
  "  effect: read",
  "  decision: allow",
  "- id: small-notes",
  "  match: create_note",
  "  effect: write",
  "  decision: allow",
  "  on_violation: approve",
  "  unknown_args: deny",
  "  args:",
  "    body: { maxLength: 120 }",
  "- id: approve-writes",
  '  match: "create_*"',
  "  effect: write",
  "  decision: approve",
  "- id: refuse-deletes",
  '  match: "delete_*"',
  "  effect: destructive",
  "  decision: deny",
  "  reason: this deployment never deletes records"
];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-classify-"));

  fileGw = writeGatewayFixture(join(dir, "file-gw"), {
    id: "file",
    name: "file-gw",
    policyFile: true,
    audit: true,
    rules: RULES
  });
  inlineGw = writeGatewayFixture(join(dir, "inline-gw"), {
    id: "inline",
    name: "inline-gw",
    audit: true,
    rules: RULES
  });
  frozenGw = writeGatewayFixture(join(dir, "frozen-gw"), {
    id: "frozen",
    name: "frozen-gw",
    policyFile: true,
    policyWrites: false,
    audit: true,
    rules: RULES
  });

  for (const f of [fileGw, inlineGw, frozenGw]) publishSurface(f, SURFACE);
  pristinePolicy = readFileSync(fileGw.policyPath!, "utf8");

  const registryPath = join(dir, "servers.json");
  writeFileSync(
    registryPath,
    JSON.stringify({ version: 1, servers: [fileGw.entry, inlineGw.entry, frozenGw.entry] })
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

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    Origin: `http://127.0.0.1:${port}`,
    Cookie: cookies,
    ...((init.headers as Record<string, string>) ?? {})
  };
  if (init.method && init.method !== "GET") {
    headers["Content-Type"] ??= "application/json";
    headers["X-HMCP-CSRF"] ??= csrf;
  }
  return fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers, redirect: "manual" });
}

/** The console's errors are `{ error: { code, message } }`. */
function errorOf(body: Record<string, unknown>): string {
  return String((body["error"] as Record<string, unknown> | undefined)?.["message"] ?? "");
}

function digestOf(f: GatewayFixture): string {
  return policyDigest(loadPolicy(f.policyPath!));
}

async function preview(id: string, body: Record<string, unknown>) {
  const res = await api(`/api/v1/servers/${id}/policy/tool-rule/preview`, {
    method: "POST",
    body: JSON.stringify(body)
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function setRule(id: string, body: Record<string, unknown>) {
  const res = await api(`/api/v1/servers/${id}/policy/tool-rule`, {
    method: "POST",
    body: JSON.stringify(body)
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Put the writable gateway's policy back, so each test starts from one state. */
function restore(): void {
  writeFileSync(fileGw.policyPath!, pristinePolicy, "utf8");
}

describe("previewing a classification", () => {
  it("states the verdict now and the verdict after, and shows the rule", async () => {
    const { status, body } = await preview("file", { tool: "frobnicate", effect: "read", decision: "allow" });
    expect(status).toBe(200);
    expect((body["current"] as Record<string, unknown>)["kind"]).toBe("deny");
    expect((body["current"] as Record<string, unknown>)["ruleId"]).toBe("defaults.on_unclassified");
    expect((body["verdict"] as Record<string, unknown>)["kind"]).toBe("allow");
    expect((body["verdict"] as Record<string, unknown>)["ruleId"]).toBe("console-frobnicate");
    expect(body["yaml"]).toContain("effect: read");
    expect(body["yaml"]).toContain("decision: allow");
    expect(body["expectedDigest"]).toBe(digestOf(fileGw));
  });

  it("names the rule it has to go above", async () => {
    const { body } = await preview("file", { tool: "create_widget", effect: "write", decision: "allow" });
    expect(body["governedBy"]).toBe("approve-writes");
    expect((body["verdict"] as Record<string, unknown>)["ruleId"]).toBe("console-create_widget");
  });

  /**
   * The verdict is computed with `argsUnknown`, which skips bounds — it is
   * about the tool's posture, not a real call. Sent as a sibling so a page
   * cannot say "runs" about a tool half of whose calls are held.
   */
  it("reports bounds beside the verdict, not folded into it", async () => {
    const { body } = await preview("file", { tool: "create_note", effect: "write", decision: "allow" });
    expect((body["verdict"] as Record<string, unknown>)["kind"]).toBe("allow");
    const bounds = body["bounds"] as Record<string, unknown>;
    expect(bounds["paths"]).toEqual(["body"]);
    expect(bounds["onViolation"]).toBe("approve");
    expect(bounds["unknownArgs"]).toBe("deny");
    expect(body["carriedFrom"]).toBe("small-notes");
  });

  it("quotes the reason on a refusal it would reverse", async () => {
    const { body } = await preview("file", { tool: "delete_note", effect: "destructive", decision: "approve" });
    const overridden = body["overriddenReason"] as Record<string, unknown>;
    expect(overridden["ruleId"]).toBe("refuse-deletes");
    expect(String(overridden["reason"])).toContain("never deletes records");
    expect(body["loosens"]).toBe(true);
  });

  it("warns when the chosen effect contradicts the tool's own name", async () => {
    const { body } = await preview("file", { tool: "delete_note", effect: "read", decision: "allow" });
    expect(String(body["nameContradiction"])).toContain("destructive");
  });

  it("writes nothing", async () => {
    await preview("file", { tool: "frobnicate", effect: "destructive", decision: "allow" });
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });

  it("says whether approvals can actually be given, so the form can refuse to offer a hold", async () => {
    const { body } = await preview("file", { tool: "frobnicate", effect: "read", decision: "allow" });
    // The fixture sets `approvals.mode: cli`, which is reachable.
    expect(body["approvalsReachable"]).toBe(true);
  });

  it("previews against an inline policy but reports it as unwritable", async () => {
    const { status, body } = await preview("inline", { tool: "frobnicate", effect: "read", decision: "allow" });
    expect(status).toBe(200);
    expect((body["writable"] as Record<string, unknown>)["ok"]).toBe(false);
    expect((body["writable"] as Record<string, unknown>)["why"]).toContain("inline");
    // The rule is still shown, because pasting it by hand is the fallback.
    expect(body["yaml"]).toContain("console-frobnicate");
  });
});

describe("writing a classification", () => {
  it("appends the rule and makes the tool reachable", async () => {
    restore();
    const { status, body } = await setRule("file", {
      tool: "frobnicate",
      effect: "read",
      decision: "allow",
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(200);
    expect((body["rule"] as Record<string, unknown>)["id"]).toBe("console-frobnicate");

    const policy = loadPolicy(fileGw.policyPath!);
    const rule = policy.rules.find((r) => r.id === "console-frobnicate")!;
    expect(rule.effect).toBe("read");
    expect(rule.match).toBe("frobnicate");
    expect(body["digest"]).toBe(policyDigest(policy));
  });

  it("records who did it, with both digests, so the gateway's own reload record can be joined to it", async () => {
    restore();
    const before = digestOf(fileGw);
    const { body } = await setRule("file", {
      tool: "flurb",
      effect: "write",
      decision: "approve",
      reason: "it posts to the ledger",
      expectedDigest: before
    });

    const page = queryAuditLog(fileGw.auditPath, { limit: 20 });
    const record = page.records.find((r) => r.rule_id === "policy.tool-rule.set")!;
    expect(record).toBeDefined();
    expect(record.tool).toBe("flurb");
    expect(record.effect).toBe("write");
    expect(record.reason).toContain("tester");
    expect(record.reason).toContain("it posts to the ledger");
    const args = record.args_redacted as Record<string, unknown>;
    expect(args["policy_digest_before"]).toBe(before);
    expect(args["policy_digest_after"]).toBe(body["digest"]);
  });

  it("refuses a digest that no longer matches the file, rather than overwriting it", async () => {
    restore();
    const stale = digestOf(fileGw);
    writeFileSync(fileGw.policyPath!, pristinePolicy.replace("mode: read-only", "mode: approve-writes"), "utf8");
    const edited = readFileSync(fileGw.policyPath!, "utf8");

    const { status, body } = await setRule("file", {
      tool: "frobnicate",
      effect: "read",
      decision: "allow",
      expectedDigest: stale
    });
    expect(status).toBe(409);
    expect(errorOf(body)).toContain("changed since it was read");
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(edited);
    restore();
  });

  it("requires the digest at all, so a client cannot skip the check", async () => {
    restore();
    const { status } = await setRule("file", { tool: "frobnicate", effect: "read", decision: "allow" });
    expect(status).toBe(400);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });
});

describe("what it refuses", () => {
  it("refuses an inline policy and says how to make it writable", async () => {
    const { status, body } = await setRule("inline", {
      tool: "frobnicate",
      effect: "read",
      decision: "allow",
      expectedDigest: "anything"
    });
    expect(status).toBe(422);
    expect(errorOf(body)).toContain("inline");
    expect(errorOf(body)).toContain("own file");
  });

  it("refuses a gateway with policy_writes off", async () => {
    const { status, body } = await setRule("frozen", {
      tool: "frobnicate",
      effect: "read",
      decision: "allow",
      expectedDigest: digestOf(frozenGw)
    });
    expect(status).toBe(422);
    expect(errorOf(body)).toContain("policy_writes");
    expect(loadPolicy(frozenGw.policyPath!).rules.some((r) => r.id === "console-frobnicate")).toBe(false);
  });

  /**
   * The constraint that keeps this from being a general policy editor: it only
   * speaks for a tool nothing has classified.
   */
  it("changes a tool something already classified, which is the point", async () => {
    restore();
    const { status } = await setRule("file", {
      tool: "get_note",
      effect: "read",
      decision: "approve",
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(200);
    const rule = loadPolicy(fileGw.policyPath!).rules.find((r) => r.id === "console-get_note")!;
    expect(rule.decision).toBe("approve");
    restore();
  });

  it("refuses a tool no running gateway is serving, naming what is served", async () => {
    restore();
    const { status, body } = await setRule("file", {
      tool: "not_a_tool",
      effect: "read",
      decision: "allow",
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(404);
    expect(errorOf(body)).toContain("frobnicate");
  });

  it("refuses a glob in place of a tool name", async () => {
    restore();
    const { status } = await setRule("file", {
      tool: "*",
      effect: "read",
      decision: "allow",
      expectedDigest: digestOf(fileGw)
    });
    // Caught as "not a tool this gateway serves" before the glob check, which
    // is the stricter of the two answers.
    expect(status).toBe(404);
  });

  it("accepts argument bounds and writes them", async () => {
    restore();
    const { status } = await setRule("file", {
      tool: "frobnicate",
      effect: "write",
      decision: "allow",
      args: { amount: { max: 5 } },
      unknown_args: "deny",
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(200);
    const rule = loadPolicy(fileGw.policyPath!).rules.find((r) => r.id === "console-frobnicate")!;
    expect(rule.args).toEqual({ amount: { max: 5 } });
    expect(rule.unknown_args).toBe("deny");
    restore();
  });

  /**
   * Limits sent without saying what happens to the inputs they don't mention:
   * the rest is treated the way a call outside the limits is, and with no
   * limits at all it is still let through.
   */
  it("treats inputs the limits don't mention like a call outside them, unless told otherwise", async () => {
    restore();
    const asked = await setRule("file", {
      tool: "frobnicate",
      effect: "write",
      decision: "allow",
      args: { amount: { max: 5 } },
      on_violation: "approve",
      expectedDigest: digestOf(fileGw)
    });
    expect(asked.status).toBe(200);
    const rule = () => loadPolicy(fileGw.policyPath!).rules.find((r) => r.id === "console-frobnicate")!;
    expect(rule().unknown_args).toBe("approve");

    restore();
    await setRule("file", {
      tool: "frobnicate",
      effect: "write",
      decision: "allow",
      expectedDigest: digestOf(fileGw)
    });
    expect(rule().unknown_args).toBe("allow");
    restore();
  });

  /**
   * A regex typed into a browser form would be compiled and run on every call
   * inside the synchronous decision. That is a denial-of-service surface, not
   * a setting.
   */
  it("refuses a regular expression", async () => {
    restore();
    const { status, body } = await setRule("file", {
      tool: "frobnicate",
      effect: "read",
      decision: "allow",
      args: { body: { pattern: "(a+)+$" } },
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(422);
    expect(errorOf(body)).toContain("every call");
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });

  it("refuses the caller naming its own rule id or match", async () => {
    restore();
    for (const extra of [{ id: "allow-reads" }, { match: "*" }]) {
      const { status } = await setRule("file", {
        tool: "frobnicate",
        effect: "read",
        decision: "allow",
        ...extra,
        expectedDigest: digestOf(fileGw)
      });
      expect(status).toBe(422);
    }
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });

  it("refuses to unbound a tool without saying so, and records the refusal", async () => {
    restore();
    const { status, body } = await setRule("file", {
      tool: "create_note",
      effect: "write",
      decision: "allow",
      args: {},
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(422);
    expect(errorOf(body)).toContain("unbounded");
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);

    const page = queryAuditLog(fileGw.auditPath, { limit: 30 });
    expect(page.records.some((r) => r.rule_id === "policy.tool-rule.refused")).toBe(true);
  });

  it("refuses to reverse a written-down refusal without the acknowledgement", async () => {
    restore();
    const { status, body } = await setRule("file", {
      tool: "delete_note",
      effect: "destructive",
      decision: "approve",
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(422);
    expect(errorOf(body)).toContain("never deletes records");

    const ok = await setRule("file", {
      tool: "delete_note",
      effect: "destructive",
      decision: "approve",
      acknowledged: { overrideDeny: "refuse-deletes" },
      expectedDigest: digestOf(fileGw)
    });
    expect(ok.status).toBe(200);
    restore();
  });

  it("still has no general policy writer", async () => {
    const res = await api("/api/v1/servers/file/policy", {
      method: "PUT",
      body: JSON.stringify({ text: "version: 1\n" })
    });
    expect(res.status).toBe(404);
  });
});

describe("carrying bounds, and handing the tool back", () => {
  it("carries the bounds of the rule it displaces", async () => {
    restore();
    const { status, body } = await setRule("file", {
      tool: "create_note",
      effect: "write",
      decision: "approve",
      expectedDigest: digestOf(fileGw)
    });
    expect(status).toBe(200);
    expect(body["carriedFrom"]).toBe("small-notes");

    const rule = loadPolicy(fileGw.policyPath!).rules.find((r) => r.id === "console-create_note")!;
    expect(rule.args).toEqual({ body: { maxLength: 120 } });
    expect(rule.unknown_args).toBe("deny");
    restore();
  });

  it("says what reverting would leave behind, then does it", async () => {
    restore();
    await setRule("file", {
      tool: "get_note",
      effect: "read",
      decision: "deny",
      expectedDigest: digestOf(fileGw)
    });

    const look = await api(`/api/v1/servers/file/policy/tool-rule/get_note/preview-clear`);
    expect(look.status).toBe(200);
    const peek = (await look.json()) as Record<string, unknown>;
    expect((peek["verdict"] as Record<string, unknown>)["ruleId"]).toBe("allow-reads");
    expect(peek["becomesUnclassified"]).toBe(false);

    const res = await api(
      `/api/v1/servers/file/policy/tool-rule/get_note?expectedDigest=${digestOf(fileGw)}`,
      { method: "DELETE" }
    );
    expect(res.status).toBe(200);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);

    const page = queryAuditLog(fileGw.auditPath, { limit: 30 });
    const record = page.records.find((r) => r.rule_id === "policy.tool-rule.clear")!;
    expect(record).toBeDefined();
    // The removed rule survives only in the log.
    expect((record.args_redacted as Record<string, unknown>)["previous"]).toBeTruthy();
  });

  it("warns that reverting would leave a tool unclassified", async () => {
    restore();
    await setRule("file", {
      tool: "frobnicate",
      effect: "read",
      decision: "allow",
      expectedDigest: digestOf(fileGw)
    });
    const res = await api(`/api/v1/servers/file/policy/tool-rule/frobnicate/preview-clear`);
    const peek = (await res.json()) as Record<string, unknown>;
    expect(peek["becomesUnclassified"]).toBe(true);
    restore();
  });

  it("refuses to remove a rule the console did not write", async () => {
    restore();
    const res = await api(
      `/api/v1/servers/file/policy/tool-rule/get_note?expectedDigest=${digestOf(fileGw)}`,
      { method: "DELETE" }
    );
    expect(res.status).toBe(422);
  });
});

describe("the unclassified posture", () => {
  it("turns refusing into holding, and records it", async () => {
    restore();
    const res = await api("/api/v1/servers/file/policy/unclassified", {
      method: "PUT",
      body: JSON.stringify({ value: "approve", expectedDigest: digestOf(fileGw) })
    });
    expect(res.status).toBe(200);
    expect(loadPolicy(fileGw.policyPath!).defaults.on_unclassified).toBe("approve");

    const page = queryAuditLog(fileGw.auditPath, { limit: 20 });
    expect(page.records.some((r) => r.rule_id === "policy.unclassified-posture")).toBe(true);
    restore();
  });

  it("refuses anything but deny and approve", async () => {
    restore();
    const res = await api("/api/v1/servers/file/policy/unclassified", {
      method: "PUT",
      body: JSON.stringify({ value: "allow", expectedDigest: digestOf(fileGw) })
    });
    expect(res.status).toBe(400);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });

  it("refuses on a gateway whose policy may not be written", async () => {
    const res = await api("/api/v1/servers/frozen/policy/unclassified", {
      method: "PUT",
      body: JSON.stringify({ value: "approve", expectedDigest: digestOf(frozenGw) })
    });
    expect(res.status).toBe(422);
  });
});

describe("the transport gates the new routes inherit", () => {
  it("refuses a write with no CSRF header", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/servers/file/policy/tool-rule`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}`, Cookie: cookies },
      body: JSON.stringify({ tool: "frobnicate", effect: "read", decision: "allow", expectedDigest: "x" })
    });
    expect(res.status).toBe(403);
  });

  it("refuses a write with no session", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/servers/file/policy/tool-rule`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ tool: "frobnicate", effect: "read", decision: "allow", expectedDigest: "x" })
    });
    expect(res.status).toBe(401);
  });
});

/**
 * Ending the asking from the queue.
 *
 * Under `on_unclassified: approve` a tool nothing classifies produces a hold
 * per call, and the queue is where someone first meets the gap. The action is
 * deliberately weaker than the Functions page's form: the effect is theirs to
 * pick, the decision is always `approve`, so the tool stops being unclassified
 * and goes on asking. Approving one call must never become a standing
 * permission from a button beside a queue row.
 */
describe("approve, and stop being asked", () => {
  function hold(tool: string, ruleId: string): string {
    const store = new ApprovalStore(fileGw.storePath);
    const row = store.scoped({ component: fileGw.component, tenant: "" }).insertPending({
      id: `apr_${Math.random().toString(16).slice(2, 10)}`,
      created_at: Date.now(),
      expires_at: Date.now() + 300_000,
      tool,
      effect: null,
      binding_hash: "deadbeef",
      args_redacted: "{}",
      reason: "held",
      actor: "agent",
      session: "s1",
      violations: null,
      rule_id: ruleId,
      policy_digest: "x",
      binding_version: 1
    });
    store.close();
    return row.id;
  }

  it("classifies the tool and releases the call, and the rule only ever says approve", async () => {
    restore();
    const id = hold("flurb", "defaults.on_unclassified");
    const res = await api(`/api/v1/servers/file/approvals/${id}/decide`, {
      method: "POST",
      body: JSON.stringify({ state: "granted", note: "", classify: { effect: "write" } })
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["state"]).toBe("granted");
    expect((body["classified"] as Record<string, unknown>)["ruleId"]).toBe("console-flurb");
    expect(body["classifyWarning"]).toBeNull();

    const rule = loadPolicy(fileGw.policyPath!).rules.find((r) => r.id === "console-flurb")!;
    expect(rule.effect).toBe("write");
    // Never `allow`, whatever was asked for.
    expect(rule.decision).toBe("approve");
    restore();
  });

  it("refuses to classify from a call that was held for some other reason", async () => {
    restore();
    const id = hold("flurb", "approve-writes");
    const res = await api(`/api/v1/servers/file/approvals/${id}/decide`, {
      method: "POST",
      body: JSON.stringify({ state: "granted", note: "", classify: { effect: "read" } })
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // The call is still released; only the classification is refused, and said so.
    expect(body["state"]).toBe("granted");
    expect(body["classified"]).toBeNull();
    expect(String(body["classifyWarning"])).toContain("not for want of a classification");
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });

  it("releases the call even when the classification cannot be written", async () => {
    const id = (() => {
      const store = new ApprovalStore(frozenGw.storePath);
      const row = store.scoped({ component: frozenGw.component, tenant: "" }).insertPending({
        id: `apr_${Math.random().toString(16).slice(2, 10)}`,
        created_at: Date.now(),
        expires_at: Date.now() + 300_000,
        tool: "flurb",
        effect: null,
        binding_hash: "deadbeef",
        args_redacted: "{}",
        reason: "held",
        actor: "agent",
        session: "s1",
        violations: null,
        rule_id: "defaults.on_unclassified",
        policy_digest: "x",
        binding_version: 1
      });
      store.close();
      return row.id;
    })();

    const res = await api(`/api/v1/servers/frozen/approvals/${id}/decide`, {
      method: "POST",
      body: JSON.stringify({ state: "granted", note: "", classify: { effect: "read" } })
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["state"]).toBe("granted");
    expect(String(body["classifyWarning"])).toContain("policy_writes");
  });

  it("does not classify when the call is denied", async () => {
    restore();
    const id = hold("flurb", "defaults.on_unclassified");
    const res = await api(`/api/v1/servers/file/approvals/${id}/decide`, {
      method: "POST",
      body: JSON.stringify({ state: "denied", note: "", classify: { effect: "read" } })
    });
    expect(res.status).toBe(200);
    expect(readFileSync(fileGw.policyPath!, "utf8")).toBe(pristinePolicy);
  });
});

/**
 * A console rule carries a *copy* of the bounds it displaced. A copy does not
 * follow the original, so this is the one way the two drift apart — and
 * nothing else would say so.
 */
describe("bounds that have drifted from the rule they were copied from", () => {
  it("says nothing while the copy still matches", async () => {
    restore();
    await setRule("file", {
      tool: "create_note",
      effect: "write",
      decision: "approve",
      expectedDigest: digestOf(fileGw)
    });
    const res = await api(`/api/v1/servers/file/tools/create_note`);
    const tool = (await res.json()) as Record<string, unknown>;
    expect(tool["boundsDrift"]).toBeNull();
    restore();
  });

  it("names every difference once the original is edited by hand", async () => {
    restore();
    await setRule("file", {
      tool: "create_note",
      effect: "write",
      decision: "approve",
      expectedDigest: digestOf(fileGw)
    });
    // Someone tightens the original rule in the file.
    writeFileSync(
      fileGw.policyPath!,
      readFileSync(fileGw.policyPath!, "utf8").replace(
        /- id: small-notes[\s\S]*?body: \{ maxLength: 120 \}/,
        (m) => m.replace("maxLength: 120 }", "maxLength: 80 }").replace("unknown_args: deny", "unknown_args: approve")
      ),
      "utf8"
    );

    const res = await api(`/api/v1/servers/file/tools/create_note`);
    const tool = (await res.json()) as Record<string, unknown>;
    const drift = tool["boundsDrift"] as Record<string, unknown>;
    expect(drift).toBeTruthy();
    expect(drift["ruleId"]).toBe("small-notes");
    const differences = (drift["differences"] as string[]).join(" | ");
    expect(differences).toContain("120");
    expect(differences).toContain("80");
    restore();
  });

  it("says nothing for a rule nobody wrote from the console", async () => {
    restore();
    const res = await api(`/api/v1/servers/file/tools/create_note`);
    const tool = (await res.json()) as Record<string, unknown>;
    expect(tool["consoleRule"]).toBeNull();
    expect(tool["boundsDrift"]).toBeNull();
  });
});
