import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { queryAuditLog, verifyAuditLog } from "hmcp-core";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { publishSurface, tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

const TOKEN = "grants-test-token-0123456789";

let dir: string;
let auditPath: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let fixture: GatewayFixture;

async function boot(auditTarget: string): Promise<void> {
  fixture = writeGatewayFixture(join(dir, "gw"), {
    id: "srv",
    mode: "approve-writes",
    approvalsMode: "cli",
    audit: true,
    rules: [
      "- id: allow-reads",
      '  match: "list_*"',
      "  effect: read",
      "  decision: allow",
      "- id: create-invoice",
      "  match: create_invoice",
      "  effect: write",
      "  decision: approve",
      // A tool that runs inside a bound and waits for a person outside it,
      // which is what a grant's preview has to be honest about.
      "- id: bounded-transfer",
      "  match: transfer_funds",
      "  effect: write",
      "  decision: allow",
      "  on_violation: approve",
      "  args:",
      "    amount:",
      "      max: 500"
    ],
    hashChain: true
  });
  // The audit path is what each case wants to point at, so it is rewritten
  // rather than taken from the fixture's default.
  writeFileSync(fixture.configPath, readFileSync(fixture.configPath, "utf8").replace(fixture.auditPath, auditTarget));

  /*
   * Stand in for a running gateway. The grant preview reads the published
   * surface, so without this it would correctly report that a grant covers
   * nothing -- which is the bug these cases would otherwise hide.
   */
  publishSurface(fixture, [
    tool("create_invoice", {
      effect: "write",
      description: "Create an invoice.",
      rawDescription: "Create an invoice.",
      inputSchema: { type: "object", properties: { amount: { type: "integer" } }, additionalProperties: false }
    }),
    tool("list_invoices", { effect: "read", description: "List invoices.", rawDescription: "List invoices." }),
    tool("transfer_funds", {
      effect: "write",
      description: "Move money.",
      rawDescription: "Move money.",
      inputSchema: { type: "object", properties: { amount: { type: "integer" } }, additionalProperties: false }
    })
  ]);

  const registryPath = join(dir, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [fixture.entry] }));

  const make = (p: number) =>
    createConsoleServer({
      routes: buildRoutes({ registryPath }),
      token: TOKEN,
      uiDir: join(dir, "ui"),
      port: p,
      actor: "reviewer"
    });

  server = make(0);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  server.close();
  server = make(port);
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ token: TOKEN })
  });
  const setCookie = res.headers.getSetCookie();
  cookies = setCookie.map((c) => c.split(";")[0]).join("; ");
  csrf = setCookie.find((c) => c.startsWith("hmcp_csrf="))!.split(";")[0]!.split("=")[1]!;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-grants-"));
  auditPath = join(dir, "audit.jsonl");
  await boot(auditPath);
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
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  return fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
}

const makeGrant = (body: Record<string, unknown>) =>
  api("/api/v1/servers/srv/grants", { method: "POST", body: JSON.stringify(body) });

describe("creating a standing grant", () => {
  it("records it in the audit log, and the chain still verifies", async () => {
    const res = await makeGrant({
      tool_match: "create_invoice",
      constraints: { amount: { max: 500 } },
      ttl_seconds: 3600,
      max_uses: 10,
      reason: "month-end run"
    });
    expect(res.status).toBe(200);
    const grant = await res.json();
    expect(grant.id).toMatch(/^sg_/);
    expect(grant.state).toBe("active");
    expect(grant.uses).toBe(0);

    // The user's requirement: every pre-approval is in the audit log.
    const page = queryAuditLog(auditPath, { limit: 10 });
    const record = page.records.find((r) => r.grant_id === grant.id);
    expect(record).toBeDefined();
    expect(record!.rule_id).toBe("standing_grant.create");
    expect(record!.component).toBe("hmcp-web");
    expect(record!.decision).toBe("approve");
    expect(record!.reason).toContain("month-end run");
    expect(record!.args_redacted).toMatchObject({ tool_match: "create_invoice", max_uses: 10 });

    // And the console's append went through AuditLog, so the chain holds.
    expect(verifyAuditLog(auditPath).ok).toBe(true);
  });

  it("refuses an unbounded wildcard with the reason, and writes nothing", async () => {
    const before = queryAuditLog(auditPath, { limit: 200 }).records.length;
    const res = await makeGrant({ tool_match: "*", ttl_seconds: 3600, reason: "everything" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/unbounded wildcard/);
    expect(queryAuditLog(auditPath, { limit: 200 }).records).toHaveLength(before);
  });

  it("refuses a TTL beyond the maximum", async () => {
    const res = await makeGrant({
      tool_match: "create_invoice",
      ttl_seconds: 400 * 86_400,
      max_uses: 1,
      reason: "forever"
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/may not last longer/);
  });

  it("requires a reason", async () => {
    const res = await makeGrant({ tool_match: "create_invoice", ttl_seconds: 60, max_uses: 1 });
    expect(res.status).toBe(422);
  });
});

describe("previewing a grant before creating it", () => {
  it("names the tools it would cover without claiming a use", async () => {
    const res = await api("/api/v1/servers/srv/grants/preview", {
      method: "POST",
      body: JSON.stringify({ tool_match: "create_*", ttl_seconds: 60, max_uses: 1, reason: "preview" })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const covered = body.tools.filter((t: { covers: boolean }) => t.covers).map((t: { name: string }) => t.name);
    expect(covered).toEqual(["create_invoice"]);

    const notCovered = body.tools.find((t: { name: string }) => t.name === "list_invoices");
    expect(notCovered.covers).toBe(false);
    expect(notCovered.why).toContain("does not match");
  });

  /*
   * A grant releases a call held by a rule's bound only when the grant itself
   * bounds that argument. A preview that reported "covers" from the tool name
   * alone therefore promised what the gateway would then refuse: for
   * transfer_funds, whose every call over 500 is held, a grant saying nothing
   * about `amount` releases none of the calls a reviewer is creating it for.
   */
  it("says which of a rule's bounds it would still not release a call for", async () => {
    const res = await api("/api/v1/servers/srv/grants/preview", {
      method: "POST",
      body: JSON.stringify({ tool_match: "transfer_funds", ttl_seconds: 60, max_uses: 5, reason: "preview" })
    });
    expect(res.status).toBe(200);
    const entry = (await res.json()).tools.find((t: { name: string }) => t.name === "transfer_funds");
    expect(entry.covers).toBe(true);
    expect(entry.heldBounds).toEqual(["amount"]);
  });

  it("reports no gap once the grant bounds that argument itself", async () => {
    const res = await api("/api/v1/servers/srv/grants/preview", {
      method: "POST",
      body: JSON.stringify({
        tool_match: "transfer_funds",
        ttl_seconds: 60,
        max_uses: 5,
        reason: "preview",
        constraints: { amount: { max: 5000 } }
      })
    });
    const entry = (await res.json()).tools.find((t: { name: string }) => t.name === "transfer_funds");
    expect(entry.heldBounds).toEqual([]);
    /*
     * And it still covers the tool. A preview has no call in front of it, so
     * checking the grant's bounds against an empty one made every value bound
     * look broken -- "amount is bounded but absent" -- and a carefully
     * bounded grant previewed as covering nothing at all.
     */
    expect(entry.covers).toBe(true);
  });

  it("does not count requiring the argument as bounding it", async () => {
    const res = await api("/api/v1/servers/srv/grants/preview", {
      method: "POST",
      body: JSON.stringify({
        tool_match: "transfer_funds",
        ttl_seconds: 60,
        max_uses: 5,
        reason: "preview",
        constraints: { amount: { required: true } }
      })
    });
    const entry = (await res.json()).tools.find((t: { name: string }) => t.name === "transfer_funds");
    expect(entry.heldBounds).toEqual(["amount"]);
  });

  /*
   * The same mistake, on the page that answers "what could release a call to
   * this tool". A bounded grant listed as covering nothing is an existing
   * permission hidden from the reviewer looking straight at it.
   */
  it("lists a bounded grant as covering the tool it was made for", async () => {
    const made = await makeGrant({
      tool_match: "transfer_funds",
      effect: "write",
      constraints: { amount: { max: 5000 } },
      ttl_seconds: 600,
      max_uses: 5,
      reason: "bounded grant"
    });
    expect(made.status).toBe(200);

    const protection = await (await api("/api/v1/servers/srv/protection")).json();
    const entry = protection.tools.find((t: { name: string }) => t.name === "transfer_funds");
    const listed = entry.standingGrants.find((g: { reason: string }) => g.reason === "bounded grant");
    expect(listed.covers).toBe(true);
  });

  it("writes nothing at all", async () => {
    const before = queryAuditLog(auditPath, { limit: 500 }).records.length;
    const grantsBefore = (await (await api("/api/v1/servers/srv/grants")).json()).length;
    await api("/api/v1/servers/srv/grants/preview", {
      method: "POST",
      body: JSON.stringify({ tool_match: "create_invoice", ttl_seconds: 60, reason: "preview" })
    });
    expect(queryAuditLog(auditPath, { limit: 500 }).records).toHaveLength(before);
    expect((await (await api("/api/v1/servers/srv/grants")).json())).toHaveLength(grantsBefore);
  });
});

describe("revoking a grant", () => {
  it("records the revocation and refuses a second attempt", async () => {
    const grant = await (
      await makeGrant({ tool_match: "create_invoice", ttl_seconds: 600, max_uses: 2, reason: "to revoke" })
    ).json();

    const res = await api(`/api/v1/servers/srv/grants/${grant.id}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    const revoked = await res.json();
    expect(revoked.state).toBe("revoked");
    expect(revoked.revokedBy).toBe("reviewer");
    expect(revoked.warning).toBeNull();

    const record = queryAuditLog(auditPath, { limit: 20 }).records.find(
      (r) => r.grant_id === grant.id && r.rule_id === "standing_grant.revoke"
    );
    expect(record).toBeDefined();
    expect(record!.decision).toBe("deny");
    expect(verifyAuditLog(auditPath).ok).toBe(true);

    // Revoking twice is a conflict, not a silent success.
    expect((await api(`/api/v1/servers/srv/grants/${grant.id}`, { method: "DELETE" })).status).toBe(409);
  });

  it("404s an unknown grant", async () => {
    expect((await api("/api/v1/servers/srv/grants/sg_nope", { method: "DELETE" })).status).toBe(404);
  });
});

describe("the grant is withdrawn if it cannot be audited", () => {
  it("leaves no usable grant behind when the audit append fails", async () => {
    // A second console whose audit path is a directory, so appendStrict throws.
    const unwritable = join(dir, "a-directory");
    mkdirSync(unwritable, { recursive: true });

    const broken = mkdtempSync(join(tmpdir(), "hmcp-grants-bad-"));
    const prevDir = dir;
    const prevServer = server;
    const prevCookies = cookies;
    const prevCsrf = csrf;
    dir = broken;
    closeStores();
    await new Promise<void>((done) => prevServer.close(() => done()));
    await boot(unwritable);

    // The rollback path logs to stderr by design; keep it out of the report.
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const res = await makeGrant({
      tool_match: "create_invoice",
      ttl_seconds: 600,
      max_uses: 1,
      reason: "should not survive"
    });
    stderr.mockRestore();
    expect(res.status).toBe(500);

    // The requirement is that no pre-approval exists unaudited, so a grant
    // that could not be recorded must not be left able to release a call.
    const grants = await (await api("/api/v1/servers/srv/grants")).json();
    expect(grants.every((g: { state: string }) => g.state !== "active")).toBe(true);

    closeStores();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(broken, { recursive: true, force: true });
    dir = prevDir;
    server = prevServer;
    cookies = prevCookies;
    csrf = prevCsrf;
    await boot(auditPath);
  });
});
