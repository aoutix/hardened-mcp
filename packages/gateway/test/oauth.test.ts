import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { EgressDenied, EgressGuard, EgressConfigSchema, SecretStore, type SecretOAuthEntry } from "hmcp-core";
import {
  NoDynamicRegistration,
  SignInProblem,
  begin,
  complete,
  discover,
  egressFetchLike,
  newState,
  oauthTokenSource,
  readCallback,
  register,
  type FetchLike
} from "../src/oauth.js";
import { NeedsSignIn } from "../src/contracts.js";
import { startMockOAuthServer, type MockOAuthServer } from "./fixtures/mock-oauth-server.js";
import { FileSecretStoreDouble } from "./fixtures/oauth-secret-store.js";

/**
 * Signing in to a remote MCP server, end to end against a strict mock: PKCE
 * S256, the resource indicator, single-use codes, rotating refresh tokens.
 *
 * The secrets store is a file-backed double of workstream A's SecretStore,
 * so two instances on one file stand in for two gateway processes.
 */

const REDIRECT = "http://127.0.0.1:7777/oauth/callback";

let mock: MockOAuthServer;
let dir: string;
let fetchFn: FetchLike;

function guardFor(allow: string[]): EgressGuard {
  // Loopback is allowed here only because the mock lives on loopback.
  return new EgressGuard(
    EgressConfigSchema.parse({ allow, methods: ["GET", "POST"], allow_http: true, allow_ip_literals: true, block_private_ips: false })
  );
}

/** Drives the browser half: open the authorize URL, read where it sends us. */
async function authorize(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "manual" });
  expect(res.status).toBe(302);
  return res.headers.get("location")!;
}

async function signIn(store: FileSecretStoreDouble, name = "notes_signin"): Promise<void> {
  const d = await discover(mock.mcpUrl, fetchFn);
  const client = await register(d, REDIRECT, fetchFn);
  const state = newState();
  const b = await begin(d, client, REDIRECT, state);
  const code = readCallback(await authorize(b.authorizeUrl), state);
  await complete({ d, client, code, codeVerifier: b.codeVerifier, redirectUri: REDIRECT, serverUrl: mock.mcpUrl, secretName: name }, store, fetchFn);
}

function expireStored(store: FileSecretStoreDouble, name = "notes_signin"): void {
  store.update(name, (e) => {
    const o = e as SecretOAuthEntry;
    return { ...o, tokens: { ...o.tokens!, expires_at: Date.now() - 1 } };
  });
}

beforeEach(async () => {
  mock = await startMockOAuthServer();
  dir = mkdtempSync(join(tmpdir(), "hmcp-oauth-"));
  fetchFn = egressFetchLike(guardFor([mock.hosts.resource, mock.hosts.auth]));
});

afterEach(async () => {
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the sign-in flow", () => {
  it("discovers, registers, authorizes with S256 + resource, exchanges, and the token opens the MCP server", async () => {
    const d = await discover(mock.mcpUrl, fetchFn);
    expect(d.resource).toBe(mock.mcpUrl);
    expect(d.authorizationServer).toBe(mock.issuer);
    expect(d.metadata.token_endpoint).toBe(`${mock.issuer}/token`);
    expect(d.scopes).toEqual(["notes.read"]);

    const client = await register(d, REDIRECT, fetchFn);
    const registered = mock.clients.get(client.client_id)!;
    expect(registered.client_name).toBe("hardened-mcp");
    expect(registered.token_endpoint_auth_method).toBe("none");
    expect(registered.redirect_uris).toEqual([REDIRECT]);
    expect(client.client_secret).toBeUndefined();

    const state = newState();
    expect(Buffer.from(state, "base64url").length).toBe(32);
    const b = await begin(d, client, REDIRECT, state);
    const authUrl = new URL(b.authorizeUrl);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("resource")).toBe(mock.mcpUrl);
    expect(authUrl.searchParams.get("state")).toBe(state);
    expect(authUrl.searchParams.get("code_verifier")).toBeNull();

    const code = readCallback(await authorize(b.authorizeUrl), state);
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await complete({ d, client, code, codeVerifier: b.codeVerifier, redirectUri: REDIRECT, serverUrl: mock.mcpUrl, secretName: "notes_signin", label: "Notes" }, store, fetchFn);

    const exchange = mock.tokenRequests.at(-1)!;
    expect(exchange["grant_type"]).toBe("authorization_code");
    expect(exchange["resource"]).toBe(mock.mcpUrl);

    const entry = store.get("notes_signin") as SecretOAuthEntry;
    expect(entry.kind).toBe("oauth");
    expect(entry.status).toBe("signed-in");
    expect(entry.label).toBe("Notes");
    expect(entry.tokens!.expires_at).toBeGreaterThan(Date.now() + 200_000); // epoch ms, ~300s out
    expect(entry.tokens!.refresh_token).toBeTruthy();

    const source = oauthTokenSource("notes_signin", store, fetchFn);
    const header = (await source.header())!;
    expect(header).toBe(`Bearer ${entry.tokens!.access_token}`);
    const client2 = new Client({ name: "t", version: "1" });
    await client2.connect(new StreamableHTTPClientTransport(new URL(mock.mcpUrl), { requestInit: { headers: { Authorization: header } } }));
    const tools = await client2.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["get_note"]);
    await client2.close();
  });

  it("refuses a code exchanged with the wrong PKCE verifier", async () => {
    const d = await discover(mock.mcpUrl, fetchFn);
    const client = await register(d, REDIRECT, fetchFn);
    const state = newState();
    const b = await begin(d, client, REDIRECT, state);
    const code = readCallback(await authorize(b.authorizeUrl), state);
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await expect(
      complete({ d, client, code, codeVerifier: `${b.codeVerifier}x`, redirectUri: REDIRECT, serverUrl: mock.mcpUrl, secretName: "s" }, store, fetchFn)
    ).rejects.toMatchObject({ errorCode: "invalid_grant" });
    expect(store.get("s")).toBeUndefined();
    // And the code is spent: the right verifier no longer works either.
    await expect(
      complete({ d, client, code, codeVerifier: b.codeVerifier, redirectUri: REDIRECT, serverUrl: mock.mcpUrl, secretName: "s" }, store, fetchFn)
    ).rejects.toMatchObject({ errorCode: "invalid_grant" });
  });

  it("refuses a callback whose state is not the one sent, and reports Cancel as denied", async () => {
    const d = await discover(mock.mcpUrl, fetchFn);
    const client = await register(d, REDIRECT, fetchFn);
    const state = newState();
    const b = await begin(d, client, REDIRECT, state);
    const back = await authorize(b.authorizeUrl);
    expect(() => readCallback(back, newState())).toThrow(SignInProblem);
    expect(() => readCallback(back.replace(/state=[^&]+/, ""), state)).toThrow(/does not belong/);

    mock.denyNext = true;
    const b2 = await begin(d, client, REDIRECT, state);
    try {
      readCallback(await authorize(b2.authorizeUrl), state);
      expect.unreachable();
    } catch (err) {
      expect((err as SignInProblem).code).toBe("denied");
      expect((err as SignInProblem).oauthError).toBe("access_denied");
    }
  });

  it("finds the metadata through the 401's WWW-Authenticate when the well-known path is missing", async () => {
    await mock.close();
    mock = await startMockOAuthServer({ prmAtWellKnown: false });
    fetchFn = egressFetchLike(guardFor([mock.hosts.resource, mock.hosts.auth]));
    const d = await discover(mock.mcpUrl, fetchFn);
    expect(d.resource).toBe(mock.mcpUrl);
    expect(d.authorizationServer).toBe(mock.issuer);
  });

  it("throws NoDynamicRegistration when the provider has no registration endpoint", async () => {
    mock.dcr = false;
    const d = await discover(mock.mcpUrl, fetchFn);
    await expect(register(d, REDIRECT, fetchFn)).rejects.toBeInstanceOf(NoDynamicRegistration);
  });

  it("says a server without sign-in does not ask for one", async () => {
    const plainServer = createServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", r));
    const port = (plainServer.address() as AddressInfo).port;
    try {
      const f = egressFetchLike(guardFor([`127.0.0.1:${port}`]));
      await expect(discover(`http://127.0.0.1:${port}/mcp`, f)).rejects.toMatchObject({ code: "not-oauth" });
    } finally {
      plainServer.close();
    }
  });
});

describe("the egress path", () => {
  it("refuses a host the guard does not allow", async () => {
    const onlyResource = egressFetchLike(guardFor([mock.hosts.resource]));
    await expect(discover(mock.mcpUrl, onlyResource)).rejects.toThrow(/not in egress.allow/);
    await expect(onlyResource(`${mock.issuer}/.well-known/oauth-authorization-server`)).rejects.toBeInstanceOf(EgressDenied);
  });

  it("refuses redirects even when the guard would follow them", async () => {
    const hop = createServer((_req, res) => res.writeHead(302, { location: `${mock.issuer}/token` }).end());
    await new Promise<void>((r) => hop.listen(0, "127.0.0.1", r));
    const port = (hop.address() as AddressInfo).port;
    try {
      const lenient = new EgressGuard(
        EgressConfigSchema.parse({ allow: [`127.0.0.1:${port}`, mock.hosts.auth], methods: ["GET", "POST"], allow_http: true, allow_ip_literals: true, block_private_ips: false, max_redirects: 5 })
      );
      const f = egressFetchLike(lenient);
      await expect(f(`http://127.0.0.1:${port}/x`, { method: "POST", body: new URLSearchParams({ a: "1" }) })).rejects.toMatchObject({ code: "redirect" });
    } finally {
      hop.close();
    }
  });

  it("refuses private addresses with the default protection", async () => {
    const strict = egressFetchLike(new EgressGuard(EgressConfigSchema.parse({ allow: [mock.hosts.auth], methods: ["GET", "POST"], allow_http: true, allow_ip_literals: true })));
    await expect(strict(`${mock.issuer}/.well-known/oauth-authorization-server`)).rejects.toMatchObject({ code: "private-address" });
  });
});

describe("the token source", () => {
  it("refreshes a token about to expire, sending the resource, and saves the rotated refresh token", async () => {
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    mock.accessTtlSeconds = 30; // inside the 60s window: every header() refreshes
    await signIn(store);
    const before = (store.get("notes_signin") as SecretOAuthEntry).tokens!;

    const source = oauthTokenSource("notes_signin", store, fetchFn);
    const header = await source.header();
    expect(mock.refreshes).toBe(1);
    const after = (store.get("notes_signin") as SecretOAuthEntry).tokens!;
    expect(header).toBe(`Bearer ${after.access_token}`);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(mock.liveRefreshTokens.has(after.refresh_token!)).toBe(true);
    expect(mock.tokenRequests.at(-1)!["resource"]).toBe(mock.mcpUrl);
  });

  it("does not refresh a fresh token, and forces one after a 401", async () => {
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await signIn(store);
    const source = oauthTokenSource("notes_signin", store, fetchFn);
    const first = await source.header();
    expect(mock.refreshes).toBe(0);
    mock.expireAccessTokens();
    expect(await source.onUnauthorized()).toBe(true);
    expect(mock.refreshes).toBe(1);
    expect(await source.header()).not.toBe(first);
  });

  it("two processes refreshing at once lose no rotation", async () => {
    const path = join(dir, "secrets.json");
    const a = new FileSecretStoreDouble(path);
    const b = new FileSecretStoreDouble(path);
    await signIn(a);
    const sa = oauthTokenSource("notes_signin", a, fetchFn);
    const sb = oauthTokenSource("notes_signin", b, fetchFn);

    for (let round = 0; round < 5; round++) {
      expireStored(a);
      const [ha, hb] = await Promise.all([sa.header(), sb.header()]);
      const stored = (b.get("notes_signin") as SecretOAuthEntry).tokens!;
      expect(stored.expires_at).toBeGreaterThan(Date.now());
      // The saved refresh token is one the provider will still honour.
      expect(mock.liveRefreshTokens.has(stored.refresh_token!)).toBe(true);
      expect((b.get("notes_signin") as SecretOAuthEntry).status).toBe("signed-in");
      for (const h of [ha, hb]) expect(h).toMatch(/^Bearer at_/);
    }
    // Both asked for a refresh every round, and nobody was signed out.
    expect(mock.refreshes).toBeGreaterThanOrEqual(5);
    // The refresh lock serialises them: the second process re-reads the file
    // and adopts the first one's token, so no refresh token is ever spent twice.
    expect(mock.refreshRefusals).toBe(0);
  });

  it("invalid_grant marks the sign-in as needing a person and throws NeedsSignIn", async () => {
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await signIn(store);
    mock.revoke();
    expireStored(store);
    const source = oauthTokenSource("notes_signin", store, fetchFn, { rotationWaitMs: 100 });
    await expect(source.header()).rejects.toBeInstanceOf(NeedsSignIn);
    const entry = store.get("notes_signin") as SecretOAuthEntry;
    expect(entry.status).toBe("needs-sign-in");
    expect(entry.last_error).toMatch(/invalid_grant/);
    expect(await source.onUnauthorized()).toBe(false);
    // Nothing secret in the reason.
    expect(entry.last_error).not.toContain(entry.tokens!.refresh_token!);
  });

  it("no refresh token means needs-sign-in once the token runs out", async () => {
    await mock.close();
    mock = await startMockOAuthServer({ noRefreshTokens: true });
    fetchFn = egressFetchLike(guardFor([mock.hosts.resource, mock.hosts.auth]));
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await signIn(store);
    expireStored(store);
    await expect(oauthTokenSource("notes_signin", store, fetchFn).header()).rejects.toBeInstanceOf(NeedsSignIn);
    expect((store.get("notes_signin") as SecretOAuthEntry).status).toBe("needs-sign-in");
  });

  it("one refresh writes the keys file exactly once", async () => {
    // Every write changes the file's stamp, and every gateway retries its
    // waiting servers when the stamp moves: a refresh must not write twice.
    const store = new SecretStore(join(dir, "real-secrets.json"));
    mock.accessTtlSeconds = 30;
    await signIn(store as unknown as FileSecretStoreDouble);
    const writes = vi.spyOn(store as unknown as { write: (f: unknown) => void }, "write");
    await oauthTokenSource("notes_signin", store, fetchFn).header();
    expect(mock.refreshes).toBe(1);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("refuses a sign-in saved for another server", async () => {
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await signIn(store);
    const other = new URL("/elsewhere", mock.mcpUrl).href;
    const wrong = oauthTokenSource("notes_signin", store, fetchFn, { expectedUrl: other });
    await expect(wrong.header()).rejects.toThrow(/belongs to another server/);
    await expect(wrong.header()).rejects.toBeInstanceOf(NeedsSignIn);
    expect(await wrong.onUnauthorized()).toBe(false);
    expect(mock.refreshes).toBe(0);

    // The same server, written with a trailing slash, is still the same server.
    const withSlash = mock.mcpUrl.endsWith("/") ? mock.mcpUrl.slice(0, -1) : `${mock.mcpUrl}/`;
    for (const url of [mock.mcpUrl, withSlash]) {
      await expect(oauthTokenSource("notes_signin", store, fetchFn, { expectedUrl: url }).header()).resolves.toMatch(/^Bearer /);
    }
  });

  it("a new sign-in saved during a refresh is kept, not overwritten with the old grant's tokens", async () => {
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await signIn(store);
    expireStored(store);
    const replacement = "at_from_the_new_sign_in";
    const racing: FetchLike = async (url, init) => {
      const body = typeof init?.body === "string" ? init.body : init?.body?.toString() ?? "";
      if (body.includes("grant_type=refresh_token")) {
        // The person signs in again (perhaps to another server) mid-refresh.
        store.update("notes_signin", (e) => {
          const o = e as SecretOAuthEntry;
          return { ...o, tokens: { access_token: replacement, refresh_token: "rt_new", expires_at: Date.now() + 3_600_000 } };
        });
      }
      return fetchFn(url, init);
    };
    const header = await oauthTokenSource("notes_signin", store, racing).header();
    expect(mock.refreshes).toBe(1);
    const stored = (store.get("notes_signin") as SecretOAuthEntry).tokens!;
    expect(stored.access_token).toBe(replacement);
    expect(header).toBe(`Bearer ${replacement}`);
  });

  it("a missing or non-oauth secret needs sign-in", async () => {
    const store = new FileSecretStoreDouble(join(dir, "secrets.json"));
    await expect(oauthTokenSource("nope", store, fetchFn).header()).rejects.toBeInstanceOf(NeedsSignIn);
    store.set("plain", { kind: "value", value: "x", created_at: "", updated_at: "" });
    await expect(oauthTokenSource("plain", store, fetchFn).header()).rejects.toBeInstanceOf(NeedsSignIn);
  });
});

/*
 * R2 P3: every address discovery finds is checked when it is found, not only
 * when it is first used. A provider whose details point inside the network
 * is refused at start, and what the person reads is one plain sentence.
 */
describe("discovery checks every address it finds", () => {
  let m: MockOAuthServer;
  let ff: FetchLike;
  beforeEach(async () => {
    m = await startMockOAuthServer();
    ff = egressFetchLike(guardFor([m.hosts.resource, m.hosts.auth]));
  });
  afterEach(async () => {
    await m.close();
  });

  const refused = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(SignInProblem);
    return err as SignInProblem;
  };

  for (const [field, value] of [
    ["token_endpoint", "https://10.0.0.1/token"],
    ["token_endpoint", "https://169.254.169.254/latest/meta-data"],
    ["registration_endpoint", "https://192.168.1.5/register"],
    ["authorization_endpoint", "https://[fd00::1]/authorize"]
  ] as const) {
    it(`refuses ${field} on a private address (${value})`, async () => {
      m.asMetadataPatch = { [field]: value };
      const err = await refused(discover(m.mcpUrl, ff));
      expect(err.code).toBe("unsafe");
      expect(err.message).not.toMatch(/\[|\{|"code"/);
    });
  }

  it("refuses a resource metadata address on a private address", async () => {
    // Served only through the 401's header: the well-known document is absent.
    const m2 = await startMockOAuthServer({ prmAtWellKnown: false });
    try {
      const plainFetch = egressFetchLike(guardFor([m2.hosts.resource, m2.hosts.auth]));
      const hostile: FetchLike = async (url, init) => {
        const res = await plainFetch(url, init);
        if (res.status !== 401) return res;
        return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://10.1.2.3/prm"' } });
      };
      const err = await refused(discover(m2.mcpUrl, hostile));
      expect(err.code).toBe("unsafe");
    } finally {
      await m2.close();
    }
  });

  it("refuses endpoints on this computer when the server itself is not on it", async () => {
    const calls: string[] = [];
    const fake: FetchLike = async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("oauth-protected-resource")) {
        return Response.json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["http://127.0.0.1:7777/"] });
      }
      return new Response("not found", { status: 404 });
    };
    const err = await refused(discover("https://mcp.example.com/mcp", fake));
    expect(err.code).toBe("unsafe");
    // Refused before the console asked its own computer anything.
    expect(calls.some((c) => c.startsWith("http://127.0.0.1"))).toBe(false);
  });

  it("a malformed metadata document is one plain sentence, with the library's words only in detail", async () => {
    m.asMetadataPatch = { authorization_endpoint: "javascript:alert(1)" };
    const err = await refused(discover(m.mcpUrl, ff));
    expect(err.message).not.toMatch(/\[|\{|"code"|custom|zod/i);
    expect(err.message.length).toBeLessThan(200);
    expect(err.detail).toBeTruthy();
  });

  it("still accepts a provider whose addresses are all on this computer with the server", async () => {
    const d = await discover(m.mcpUrl, ff);
    expect(d.metadata.token_endpoint).toContain("127.0.0.1");
  });
});
