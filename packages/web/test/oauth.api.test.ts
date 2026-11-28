import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError, type SecretOAuthEntry } from "hmcp-core";
import { createConsoleServer } from "../src/http.js";
import { oauthRoutes } from "../src/routes/oauth.js";
import { OAuthFlows } from "../src/model/oauth-flows.js";
import { startMockOAuthServer, type MockOAuthServer } from "../../gateway/test/fixtures/mock-oauth-server.js";
import { FileSecretStoreDouble } from "../../gateway/test/fixtures/oauth-secret-store.js";

/**
 * Sign-in from the console: start, the provider's page (followed here with a
 * plain fetch), complete, and status -- against the strict mock provider.
 *
 * Loopback is reachable only because the routes are built with the explicit
 * test option; a separate test shows it is refused without it.
 */

const TOKEN = "test-token-oauth-abcdefghijklmn";

let root: string;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";
let mock: MockOAuthServer;
let store: FileSecretStoreDouble;
let skew = 0;
const flows = new OAuthFlows({ now: () => Date.now() + skew });
/** Every response body this suite saw, to check none carries a secret. */
const bodies: string[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-oauth-api-"));
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");
  store = new FileSecretStoreDouble(join(root, "secrets.json"));
  mock = await startMockOAuthServer();

  const make = (p: number) =>
    createConsoleServer({
      routes: oauthRoutes({ registryPath: join(root, "servers.json"), consolePort: p, secrets: store, oauthFlows: flows, oauthAllowLoopbackForTests: true }),
      token: TOKEN,
      uiDir,
      port: p,
      actor: "tester"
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
});

afterAll(async () => {
  await mock.close();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  skew = 0;
  mock.dcr = true;
});

async function api(path: string, method = "GET", body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** The browser half: open the provider's page, return where it sends us. */
async function followAuthorize(authorizeUrl: string): Promise<URL> {
  const res = await fetch(authorizeUrl, { redirect: "manual" });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!);
}

describe("signing in from the console", () => {
  it("start -> provider -> complete -> done, and the sign-in is stored", async () => {
    const start = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "notes_signin", label: "Notes" });
    expect(start.status).toBe(200);
    expect(start.json.hosts).toEqual([mock.hosts.resource, mock.hosts.auth]);
    expect(start.json.provider).toBe("127.0.0.1");
    expect(Buffer.from(start.json.state, "base64url").length).toBe(32);
    const authUrl = new URL(start.json.authorizeUrl);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/oauth/callback`);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("resource")).toBe(mock.mcpUrl);

    expect((await api(`/api/v1/oauth/flows/${start.json.state}`)).json).toEqual({ status: "waiting", secretName: "notes_signin" });
    const verifier = flows.get(start.json.state)!.codeVerifier;
    expect(verifier.length).toBeGreaterThan(40);

    const back = await followAuthorize(start.json.authorizeUrl);
    expect(back.pathname).toBe("/oauth/callback");
    expect(back.searchParams.get("state")).toBe(start.json.state);

    const done = await api("/api/v1/oauth/complete", "POST", { state: back.searchParams.get("state"), code: back.searchParams.get("code") });
    expect(done.json).toEqual({ ok: true, secretName: "notes_signin" });
    expect((await api(`/api/v1/oauth/flows/${start.json.state}`)).json).toEqual({ status: "done", secretName: "notes_signin" });

    const entry = store.get("notes_signin") as SecretOAuthEntry;
    expect(entry.status).toBe("signed-in");
    expect(entry.label).toBe("Notes");
    expect(entry.resource).toBe(mock.mcpUrl);
    // The verifier is gone from memory once used.
    expect(flows.get(start.json.state)!.codeVerifier).toBe("");

    // Single use.
    const again = await api("/api/v1/oauth/complete", "POST", { state: start.json.state, code: back.searchParams.get("code") });
    expect(again.status).toBe(409);

    // Nothing secret in anything the browser received.
    const secrets = [entry.tokens!.access_token, entry.tokens!.refresh_token!, verifier];
    for (const b of bodies) for (const s of secrets) expect(b).not.toContain(s);
  });

  it("reuses the stored registration for the same provider", async () => {
    const clientsBefore = mock.clients.size;
    const start = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "notes_two" });
    expect(start.status).toBe(200);
    expect(mock.clients.size).toBe(clientsBefore);
  });

  it("Cancel on the provider's page becomes plain words", async () => {
    mock.denyNext = true;
    const start = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "notes_cancel" });
    const back = await followAuthorize(start.json.authorizeUrl);
    expect(back.searchParams.get("error")).toBe("access_denied");
    const done = await api("/api/v1/oauth/complete", "POST", { state: start.json.state, error: "access_denied" });
    expect(done.json.ok).toBe(false);
    expect(done.json.problem).toMatch(/said no — you may have pressed Cancel/);
    expect((await api(`/api/v1/oauth/flows/${start.json.state}`)).json.status).toBe("failed");
    expect(store.get("notes_cancel")).toBeUndefined();
  });

  it("a code the provider refuses is a plain-words failure", async () => {
    const start = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "notes_bad" });
    const done = await api("/api/v1/oauth/complete", "POST", { state: start.json.state, code: "code_made_up" });
    expect(done.json).toMatchObject({ ok: false, problem: expect.stringMatching(/didn't accept the sign-in/) });
  });

  it("an unknown state is 404 and an expired one says start again", async () => {
    const unknown = await api("/api/v1/oauth/complete", "POST", { state: "x".repeat(43), code: "c" });
    expect(unknown.status).toBe(404);
    expect((await api(`/api/v1/oauth/flows/${"y".repeat(43)}`)).status).toBe(404);

    const start = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "notes_slow" });
    const back = await followAuthorize(start.json.authorizeUrl);
    skew = 11 * 60 * 1000;
    expect((await api(`/api/v1/oauth/flows/${start.json.state}`)).json).toMatchObject({ status: "expired", problem: "The sign-in took too long and was stopped. Press Sign in again." });
    const done = await api("/api/v1/oauth/complete", "POST", { state: start.json.state, code: back.searchParams.get("code") });
    expect(done.json).toEqual({ ok: false, secretName: "notes_slow", problem: "The sign-in took too long and was stopped. Press Sign in again." });
    expect(store.get("notes_slow")).toBeUndefined();

    // Long after, it is forgotten altogether.
    skew = 25 * 60 * 1000;
    expect((await api(`/api/v1/oauth/flows/${start.json.state}`)).status).toBe(404);
  });

  it("422 no-dynamic-registration, and an app ID skips registration", async () => {
    mock.dcr = false;
    // A registration stored by an earlier sign-in would be reused; start from none.
    for (const s of store.list()) store.delete(s.name);
    const res = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "fresh_provider_name" });
    expect(res.status).toBe(422);
    expect(res.json.error.code).toBe("no-dynamic-registration");
    expect(res.json.error.message).toMatch(/app ID under Advanced/);

    const advanced = await api("/api/v1/oauth/start", "POST", {
      serverUrl: mock.mcpUrl,
      secretName: "with_app_id",
      clientId: "my-app-id",
      clientSecret: "app-secret-never-echoed"
    });
    expect(advanced.status).toBe(200);
    expect(new URL(advanced.json.authorizeUrl).searchParams.get("client_id")).toBe("my-app-id");
    for (const b of bodies) expect(b).not.toContain("app-secret-never-echoed");
  });

  it("refuses to turn a plain locked key into a sign-in", async () => {
    store.set("plain_key", { kind: "value", value: "v", created_at: "", updated_at: "" });
    const res = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "plain_key" });
    expect(res.status).toBe(409);
  });

  it("rejects a bad request in plain words", async () => {
    const res = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "Not Valid!" });
    expect(res.status).toBe(422);
  });
});

describe("without the test option", () => {
  it("refuses a provider on this computer", async () => {
    const routes = oauthRoutes({ registryPath: join(root, "servers.json"), consolePort: 1234, secrets: store });
    const start = routes.find((r) => r.pattern.join("/") === "api/v1/oauth/start")!;
    try {
      await start.handler({ method: "POST", path: "", params: {}, query: new URLSearchParams(), body: { serverUrl: mock.mcpUrl, secretName: "local_one" }, actor: "t" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(422);
    }
  });
});
