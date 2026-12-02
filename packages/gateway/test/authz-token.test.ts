import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { connect as tcpConnect } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthClientInformationFullSchema, OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  AuthorizationServerConfigSchema,
  OAuthStore,
  parsePolicy,
  pkceS256,
  readAuditLog,
  verifyAuditLog,
  type AuthorizationServerConfig,
  type OAuthStoreSettings
} from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { serveHttp, type ServeHttpOptions, type ServingHttp } from "../src/serve-http.js";
import { authorizationServerOptions, type AuthorizationServerWiringOptions } from "../src/authz/options.js";
import { gatewayAuditSink } from "../src/authz/audit.js";

/**
 * The endpoints an AI app calls from its own servers: POST /oauth/token,
 * /oauth/register and /oauth/revoke, over real HTTP.
 *
 * As in authz-resource.test.ts, the policy has no `authorization_server`
 * block, so the routes are built with `authorizationServerOptions` and handed
 * to serveHttp directly, as the `serve` command does. The sign-in itself (the
 * page and the connect code) is driven through the store here, which is what
 * the page does; authz-signin.test.ts drives the page.
 */

const UPSTREAM = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");
const PUBLIC = "http://localhost:7878";
const RESOURCE = `${PUBLIC}/mcp`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const WHO = { label: "Asha's laptop", tenant: "", actor: "asha@acme.test" };
const FORM = "application/x-www-form-urlencoded";
/** Generous, so only the rate-limit tests meet a limit. */
const ROOMY = {
  token_per_client: { limit: 10_000, window_seconds: 60 },
  token_per_ip: { limit: 10_000, window_seconds: 60 },
  register_per_ip: { limit: 10_000, window_seconds: 60 },
  revoke_per_ip: { limit: 10_000, window_seconds: 60 }
};

let dir: string;
let clock: number;
let store: OAuthStore;
let gateway: Gateway | undefined;
let serving: ServingHttp | undefined;
let logs: string[];
const clients: Client[] = [];
/** Every secret a test saw: none may ever appear in a log or the audit file. */
const secrets: string[] = [];

/** The block, with generous rate limits unless the test names its own (`{}` for the defaults). */
function block(overrides: Record<string, unknown> = {}): AuthorizationServerConfig {
  return AuthorizationServerConfigSchema.parse({ store_path: join(dir, "oauth.sqlite"), rate_limits: ROOMY, ...overrides });
}

function openStore(settings: Partial<OAuthStoreSettings> = {}): void {
  store.close();
  store = new OAuthStore(join(dir, "oauth.sqlite"), { now: () => clock, settings });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-authz-token-"));
  clock = Date.now();
  store = new OAuthStore(join(dir, "oauth.sqlite"), { now: () => clock });
  logs = [];
  secrets.length = 0;
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "authz-token",
      policy: { version: 1 },
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  if (serving) await serving.close();
  serving = undefined;
  if (gateway) await gateway.close();
  gateway = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(
  config: AuthorizationServerConfig = block(),
  wiring: AuthorizationServerWiringOptions = {},
  options: Partial<ServeHttpOptions> = {}
): Promise<ServingHttp> {
  const log = (line: string) => logs.push(line);
  serving = await serveHttp(gateway!, {
    port: 0,
    publicUrl: PUBLIC,
    log,
    ...authorizationServerOptions(config, PUBLIC, store, {
      log,
      now: () => clock,
      audit: gatewayAuditSink(gateway!),
      ...wiring
    }),
    ...options
  });
  return serving;
}

interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  json: () => Record<string, unknown>;
}

function call(
  path: string,
  options: { method?: string; headers?: Record<string, string | string[]>; body?: string; chunks?: string[] } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: serving!.port, path, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (out += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: out,
            headers: res.headers,
            json: () => JSON.parse(out) as Record<string, unknown>
          })
        );
      }
    );
    req.on("error", reject);
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk);
      req.end();
    } else {
      req.end(options.body);
    }
  });
}

function form(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

function post(path: string, body: string, headers: Record<string, string | string[]> = {}): Promise<Reply> {
  return call(path, { method: "POST", headers: { "content-type": FORM, ...headers }, body });
}

function token(params: Record<string, string>, headers: Record<string, string | string[]> = {}): Promise<Reply> {
  return post("/oauth/token", form(params), headers);
}

function revoke(params: Record<string, string>, headers: Record<string, string | string[]> = {}): Promise<Reply> {
  return post("/oauth/revoke", form(params), headers);
}

function register(metadata: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Reply> {
  return call("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(metadata)
  });
}

interface Registered {
  client_id: string;
  client_secret?: string;
}

async function registered(method = "none", redirect_uris = [REDIRECT]): Promise<Registered> {
  const reply = await register({
    redirect_uris,
    client_name: "Claude",
    token_endpoint_auth_method: method,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"]
  });
  expect(reply.status, reply.body).toBe(201);
  const body = reply.json() as unknown as Registered;
  if (body.client_secret) secrets.push(body.client_secret);
  return body;
}

/** A finished sign-in for this app, through the store as the sign-in page will drive it. */
function signedIn(
  client_id: string,
  options: { scopes?: string[]; redirect?: string } = {}
): { code: string; verifier: string; connection: string } {
  const verifier = randomBytes(32).toString("base64url");
  const tx = store.createAuthTx({
    client_id,
    redirect_uri: options.redirect ?? REDIRECT,
    state: "st",
    code_challenge: pkceS256(verifier),
    code_challenge_method: "S256",
    resource: RESOURCE,
    scopes: options.scopes ?? ["mcp", "offline_access"]
  });
  if (!tx.ok) throw new Error(tx.reason);
  const { code: connect } = store.issueConnectCode(WHO);
  const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: connect });
  if (!done.ok) throw new Error(done.reason);
  secrets.push(done.code, verifier, tx.cookie_secret, connect);
  return { code: done.code, verifier, connection: done.connection_id };
}

function codeParams(client: Registered, signIn: { code: string; verifier: string }, extra: Record<string, string> = {}) {
  return {
    grant_type: "authorization_code",
    code: signIn.code,
    redirect_uri: REDIRECT,
    code_verifier: signIn.verifier,
    client_id: client.client_id,
    ...(client.client_secret ? { client_secret: client.client_secret } : {}),
    ...extra
  };
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

async function tokensFor(client: Registered, scopes?: string[]): Promise<Tokens> {
  const reply = await token(codeParams(client, signedIn(client.client_id, scopes ? { scopes } : {})));
  expect(reply.status, reply.body).toBe(200);
  const body = reply.json() as unknown as Tokens;
  secrets.push(body.access_token, body.refresh_token);
  return body;
}

function refreshParams(client: Registered, refresh_token: string, extra: Record<string, string> = {}) {
  return {
    grant_type: "refresh_token",
    refresh_token,
    client_id: client.client_id,
    ...(client.client_secret ? { client_secret: client.client_secret } : {}),
    ...extra
  };
}

async function connect(bearer: string): Promise<Client> {
  const client = new Client({ name: "claude-ai", version: "0.12.3" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${serving!.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } }
    })
  );
  clients.push(client);
  return client;
}

/** POST initialize to /mcp with this token; just the status. */
async function mcpStatus(bearer: string): Promise<number> {
  const reply = await call("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bearer}`
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
    })
  });
  return reply.status;
}

function basic(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${id}:${secret}`, "utf8").toString("base64")}`;
}

/** An OAuth error response: the status, exactly two fields, and no-store. */
function expectOAuthError(reply: Reply, status: number, error: string): void {
  expect(reply.status, reply.body).toBe(status);
  expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(reply.headers["cache-control"]).toBe("no-store");
  expect(reply.headers["pragma"]).toBe("no-cache");
  const body = reply.json();
  expect(Object.keys(body).sort()).toEqual(["error", "error_description"]);
  expect(body["error"]).toBe(error);
  expect(typeof body["error_description"]).toBe("string");
}

function everythingWritten(): string {
  let audit = "";
  try {
    audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
  } catch {
    /* no records */
  }
  return `${logs.join("\n")}\n${audit}`;
}

// ---------------------------------------------------------------------------

describe("the whole connection, over HTTP", () => {
  it("register, sign in, trade the code, call /mcp, refresh, revoke: then the token is refused", async () => {
    await serve();
    const app = await registered("none");
    expect(app.client_secret).toBeUndefined();

    const tokens = await tokensFor(app);
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "mcp offline_access" });
    expect(Object.keys(tokens).sort()).toEqual(["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    expect(OAuthTokensSchema.safeParse(tokens).success).toBe(true);

    const mcp = await connect(tokens.access_token);
    expect((await mcp.callTool({ name: "notes__get_note", arguments: { id: "1" } })).isError).toBeFalsy();

    const refreshed = await token(refreshParams(app, tokens.refresh_token));
    expect(refreshed.status, refreshed.body).toBe(200);
    const next = refreshed.json() as unknown as Tokens;
    secrets.push(next.access_token, next.refresh_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(await mcpStatus(next.access_token)).toBe(200);

    const gone = await revoke({ token: next.refresh_token, client_id: app.client_id });
    expect(gone.status).toBe(200);
    expect(gone.body).toBe("");
    expect(gone.headers["cache-control"]).toBe("no-store");
    // A refresh token stands for the connection: every token in it is now refused.
    expect(await mcpStatus(next.access_token)).toBe(401);
    expect(await mcpStatus(tokens.access_token)).toBe(401);
    expectOAuthError(await token(refreshParams(app, next.refresh_token)), 400, "invalid_grant");
  });

  it("works with the MCP SDK's own client functions: registerClient, exchangeAuthorization, refreshAuthorization", async () => {
    await serve();
    const local = `http://127.0.0.1:${serving!.port}`;
    const fetchFn = ((url: string | URL, init?: RequestInit) =>
      fetch(String(url).replace(PUBLIC, local), init)) as typeof fetch;
    const metadata = await discoverAuthorizationServerMetadata(PUBLIC, { fetchFn });
    expect(metadata?.registration_endpoint).toBe(`${PUBLIC}/oauth/register`);

    for (const method of ["client_secret_basic", "client_secret_post", "none"]) {
      const info = await registerClient(PUBLIC, {
        metadata,
        clientMetadata: {
          redirect_uris: [REDIRECT],
          client_name: "SDK",
          token_endpoint_auth_method: method,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"]
        },
        fetchFn
      });
      expect(info.token_endpoint_auth_method).toBe(method);
      expect(info.client_secret === undefined).toBe(method === "none");
      if (info.client_secret) secrets.push(info.client_secret);

      const { code, verifier } = signedIn(info.client_id);
      const tokens = await exchangeAuthorization(PUBLIC, {
        metadata,
        clientInformation: info,
        authorizationCode: code,
        codeVerifier: verifier,
        redirectUri: REDIRECT,
        resource: new URL(RESOURCE),
        fetchFn
      });
      secrets.push(tokens.access_token, tokens.refresh_token!);
      expect(tokens.token_type).toBe("Bearer");
      expect(await mcpStatus(tokens.access_token)).toBe(200);

      const again = await refreshAuthorization(PUBLIC, {
        metadata,
        clientInformation: info,
        refreshToken: tokens.refresh_token!,
        resource: new URL(RESOURCE),
        fetchFn
      });
      secrets.push(again.access_token, again.refresh_token!);
      expect(again.refresh_token).not.toBe(tokens.refresh_token);
      expect(await mcpStatus(again.access_token)).toBe(200);

      // Refusals arrive as the SDK's typed errors.
      await expect(
        refreshAuthorization(PUBLIC, { metadata, clientInformation: info, refreshToken: tokens.refresh_token!, fetchFn })
      ).rejects.toBeInstanceOf(InvalidGrantError);
    }

    const info = await registerClient(PUBLIC, {
      metadata,
      clientMetadata: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" },
      fetchFn
    });
    secrets.push(info.client_secret!);
    const { code, verifier } = signedIn(info.client_id);
    await expect(
      exchangeAuthorization(PUBLIC, {
        metadata,
        clientInformation: { ...info, client_secret: "hmcp_cs_wrong" },
        authorizationCode: code,
        codeVerifier: verifier,
        redirectUri: REDIRECT,
        fetchFn
      })
    ).rejects.toBeInstanceOf(InvalidClientError);
    await expect(
      exchangeAuthorization(PUBLIC, {
        metadata,
        clientInformation: info,
        authorizationCode: code,
        codeVerifier: verifier,
        redirectUri: REDIRECT,
        resource: new URL("https://elsewhere.example.com/mcp"),
        fetchFn
      })
    ).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("answers registration with schema-valid client information", async () => {
    await serve();
    const reply = await register({ redirect_uris: [REDIRECT], client_name: "Claude", token_endpoint_auth_method: "client_secret_post" });
    expect(reply.status).toBe(201);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["pragma"]).toBe("no-cache");
    const body = reply.json();
    secrets.push(body["client_secret"] as string);
    expect(OAuthClientInformationFullSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      redirect_uris: [REDIRECT],
      client_name: "Claude",
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_secret_expires_at: 0
    });
    expect(body["client_id"]).toMatch(/^hmcp_client_/);
    expect(body["client_secret"]).toMatch(/^hmcp_cs_/);
    expect(body["client_id_issued_at"]).toBe(Math.floor(clock / 1000));
    expect(store.getClient(body["client_id"] as string)).toMatchObject({ auth_method: "client_secret_post", has_secret: true });
  });

  it("issues a secret when the app names no method, RFC 7591's default client_secret_basic, and none for a public app", async () => {
    await serve();
    const confidential = (await register({ redirect_uris: [REDIRECT] })).json();
    expect(confidential).toMatchObject({ token_endpoint_auth_method: "client_secret_basic", client_secret_expires_at: 0 });
    expect(confidential["client_secret"]).toMatch(/^hmcp_cs_/);
    const pub = (await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" })).json();
    expect(pub).not.toHaveProperty("client_secret");
    expect(pub).not.toHaveProperty("client_secret_expires_at");
  });
});

describe("the token endpoint's errors", () => {
  it("authorization_code: maps every refusal to its OAuth error", async () => {
    await serve();
    const app = await registered("none");
    const other = await registered("none");

    expectOAuthError(await token({ client_id: app.client_id }), 400, "invalid_request");
    expectOAuthError(await token({ grant_type: "password", client_id: app.client_id }), 400, "unsupported_grant_type");
    expectOAuthError(await token({ grant_type: "client_credentials", client_id: app.client_id }), 400, "unsupported_grant_type");

    // Missing or malformed parameters are refused without spending the code.
    const s = signedIn(app.client_id);
    for (const drop of ["code", "redirect_uri", "code_verifier"]) {
      const params: Record<string, string> = codeParams(app, s);
      delete params[drop];
      expectOAuthError(await token(params), 400, "invalid_request");
    }
    expectOAuthError(await token(codeParams(app, s, { code_verifier: "too-short" })), 400, "invalid_request");
    expect((await token(codeParams(app, s))).status).toBe(200);

    // invalid_grant: wrong verifier, then the right one (the code is spent by the first try).
    const p = signedIn(app.client_id);
    expectOAuthError(await token(codeParams(app, p, { code_verifier: randomBytes(32).toString("base64url") })), 400, "invalid_grant");
    expectOAuthError(await token(codeParams(app, p)), 400, "invalid_grant");

    const r = signedIn(app.client_id);
    expectOAuthError(await token(codeParams(app, r, { redirect_uri: "https://claude.com/api/mcp/auth_callback" })), 400, "invalid_grant");

    expectOAuthError(await token(codeParams(app, { code: "hmcp_ac_nothing", verifier: s.verifier })), 400, "invalid_grant");
    expectOAuthError(await token(codeParams(app, { code: "not-ours", verifier: s.verifier })), 400, "invalid_grant");

    const e = signedIn(app.client_id);
    clock += 61_000;
    expectOAuthError(await token(codeParams(app, e)), 400, "invalid_grant");

    // A code issued to one app, presented by another.
    const o = signedIn(app.client_id);
    expectOAuthError(await token(codeParams(other, o)), 400, "invalid_grant");

    // RFC 8707: a resource that is not this gateway's /mcp, or more than one.
    const t = signedIn(app.client_id);
    expectOAuthError(await token(codeParams(app, t, { resource: "https://elsewhere.example.com/mcp" })), 400, "invalid_target");
    const u = signedIn(app.client_id);
    const twice = `${form(codeParams(app, u, { resource: RESOURCE }))}&resource=${encodeURIComponent(RESOURCE)}`;
    expectOAuthError(await post("/oauth/token", twice), 400, "invalid_target");
    // Without `resource`: read as this gateway's /mcp, the only resource there is.
    const v = signedIn(app.client_id);
    expect((await token(codeParams(app, v))).status).toBe(200);
    const w = signedIn(app.client_id);
    expect((await token(codeParams(app, w, { resource: RESOURCE }))).status).toBe(200);
  });

  it("a code presented twice ends the connection it made", async () => {
    await serve();
    const app = await registered("none");
    const s = signedIn(app.client_id);
    const first = await token(codeParams(app, s));
    const tokens = first.json() as unknown as Tokens;
    secrets.push(tokens.access_token, tokens.refresh_token);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    expectOAuthError(await token(codeParams(app, s)), 400, "invalid_grant");
    expect(await mcpStatus(tokens.access_token)).toBe(401);
    expect(logs.some((l) => l.includes("code_reused") && l.includes("revoked"))).toBe(true);
  });

  it("refresh_token: maps every refusal to its OAuth error", async () => {
    await serve();
    const app = await registered("none");
    const other = await registered("none");
    const tokens = await tokensFor(app);

    expectOAuthError(await token({ grant_type: "refresh_token", client_id: app.client_id }), 400, "invalid_request");
    expectOAuthError(await token(refreshParams(app, "hmcp_rt_nothing")), 400, "invalid_grant");
    expectOAuthError(await token(refreshParams(app, tokens.access_token)), 400, "invalid_grant");
    // Another app's token is refused without spending it.
    expectOAuthError(await token(refreshParams(other, tokens.refresh_token)), 400, "invalid_grant");
    expectOAuthError(
      await token(refreshParams(app, tokens.refresh_token, { resource: "https://elsewhere.example.com/mcp" })),
      400,
      "invalid_target"
    );
    // Wider than the grant: refused, not spent.
    expectOAuthError(await token(refreshParams(app, tokens.refresh_token, { scope: "mcp hmcp:admin" })), 400, "invalid_scope");
    // Narrower: granted, and the access token carries only that.
    const narrow = await token(refreshParams(app, tokens.refresh_token, { scope: "mcp", resource: RESOURCE }));
    expect(narrow.status, narrow.body).toBe(200);
    const n = narrow.json() as unknown as Tokens;
    secrets.push(n.access_token, n.refresh_token);
    expect(n.scope).toBe("mcp");
    // An empty scope is the same as none: the whole grant.
    const all = await post("/oauth/token", `${form(refreshParams(app, n.refresh_token))}&scope=`);
    expect(all.status, all.body).toBe(200);
    const a = all.json() as unknown as Tokens;
    secrets.push(a.access_token, a.refresh_token);
    expect(a.scope).toBe("mcp offline_access");

    // Revoked and expired.
    const signIn = signedIn(app.client_id);
    const revoked = (await token(codeParams(app, signIn))).json() as unknown as Tokens;
    secrets.push(revoked.access_token, revoked.refresh_token);
    store.revokeConnection(signIn.connection, "test");
    expectOAuthError(await token(refreshParams(app, revoked.refresh_token)), 400, "invalid_grant");
    clock += 31 * 24 * 3600 * 1000;
    expectOAuthError(await token(refreshParams(app, a.refresh_token)), 400, "invalid_grant");
  });

  it("a refresh token presented twice ends the connection", async () => {
    await serve();
    const app = await registered("client_secret_post");
    const tokens = await tokensFor(app);
    const rotated = await token(refreshParams(app, tokens.refresh_token));
    const next = rotated.json() as unknown as Tokens;
    secrets.push(next.access_token, next.refresh_token);
    expect(await mcpStatus(next.access_token)).toBe(200);

    expectOAuthError(await token(refreshParams(app, tokens.refresh_token)), 400, "invalid_grant");
    expect(await mcpStatus(next.access_token)).toBe(401);
    expectOAuthError(await token(refreshParams(app, next.refresh_token)), 400, "invalid_grant");
    const line = logs.find((l) => l.includes("refresh_reuse"))!;
    expect(line).toMatch(/fingerprint [0-9a-f]{8}\)/);
    expect(line).toContain("revoked");
  });

  it("never repeats what the caller sent", async () => {
    await serve();
    const app = await registered("none");
    const marker = "<script>hello-marker</script>";
    for (const reply of [
      await token({ grant_type: marker, client_id: app.client_id }),
      await token({ grant_type: "authorization_code", client_id: marker }),
      await token(codeParams(app, { code: marker, verifier: marker })),
      await token(refreshParams(app, marker, { scope: marker })),
      await revoke({ token: marker, client_id: marker }),
      await register({ redirect_uris: [`https://${encodeURIComponent(marker)}.example`], client_name: marker })
    ]) {
      expect(reply.body).not.toContain("hello-marker");
    }
    expect(logs.join("\n")).not.toContain("hello-marker");
  });
});

describe("client authentication", () => {
  it("accepts each of the three methods, for the apps registered with them", async () => {
    await serve();
    const pub = await registered("none");
    expect((await token(codeParams(pub, signedIn(pub.client_id)))).status).toBe(200);

    const post_ = await registered("client_secret_post");
    expect((await token(codeParams(post_, signedIn(post_.client_id)))).status).toBe(200);

    const basic_ = await registered("client_secret_basic");
    const s = signedIn(basic_.client_id);
    const reply = await token(
      { grant_type: "authorization_code", code: s.code, redirect_uri: REDIRECT, code_verifier: s.verifier },
      { authorization: basic(basic_.client_id, basic_.client_secret!) }
    );
    expect(reply.status, reply.body).toBe(200);
  });

  it("form-decodes the id and secret in a Basic header (RFC 6749 section 2.3.1)", async () => {
    await serve();
    const app = await registered("client_secret_basic");
    const s = signedIn(app.client_id);
    // Every character percent-encoded: decoded, they are the same id and secret.
    const encodeAll = (v: string) => [...v].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const reply = await token(
      { grant_type: "authorization_code", code: s.code, redirect_uri: REDIRECT, code_verifier: s.verifier },
      { authorization: basic(encodeAll(app.client_id), encodeAll(app.client_secret!)) }
    );
    expect(reply.status, reply.body).toBe(200);
    // Bad percent-encoding is a failed authentication, not a crash.
    expectOAuthError(await token({ grant_type: "refresh_token", refresh_token: "x" }, { authorization: basic("%zz", "y") }), 401, "invalid_client");
  });

  it("refuses two methods at once, and a body client_id that disagrees with the header", async () => {
    await serve();
    const app = await registered("client_secret_basic");
    const s = signedIn(app.client_id);
    const header = { authorization: basic(app.client_id, app.client_secret!) };
    const base = { grant_type: "authorization_code", code: s.code, redirect_uri: REDIRECT, code_verifier: s.verifier };
    expectOAuthError(await token({ ...base, client_secret: app.client_secret! }, header), 400, "invalid_request");
    expectOAuthError(await token({ ...base, client_id: "hmcp_client_someone" }, header), 400, "invalid_request");
    // The same id in both places is fine.
    expect((await token({ ...base, client_id: app.client_id }, header)).status).toBe(200);
  });

  it("answers every failure as invalid_client, 401, with a Basic challenge", async () => {
    await serve();
    const pub = await registered("none");
    const conf = await registered("client_secret_post");
    const cases: Array<[Record<string, string>, Record<string, string | string[]>]> = [
      [{}, {}], // no client at all
      [{ client_id: "hmcp_client_unknown" }, {}],
      [{ client_id: conf.client_id }, {}], // a confidential app without its secret
      [{ client_id: conf.client_id, client_secret: "hmcp_cs_wrong" }, {}],
      [{ client_id: pub.client_id, client_secret: "anything" }, {}], // a public app has no secret
      [{}, { authorization: basic(conf.client_id, "hmcp_cs_wrong") }],
      [{}, { authorization: `Basic ${Buffer.from("no-colon").toString("base64")}` }],
      [{}, { authorization: "Basic !!!" }],
      [{}, { authorization: `Bearer ${"a".repeat(40)}` }]
    ];
    for (const [params, headers] of cases) {
      const reply = await token({ grant_type: "refresh_token", refresh_token: "hmcp_rt_x", ...params }, headers);
      expectOAuthError(reply, 401, "invalid_client");
      expect(reply.headers["www-authenticate"]).toBe('Basic realm="hmcp-gateway", charset="UTF-8"');
    }
  });

  it("refuses two Authorization headers", async () => {
    await serve();
    const app = await registered("client_secret_basic");
    const reply = await token(
      { grant_type: "refresh_token", refresh_token: "hmcp_rt_x" },
      { authorization: [basic(app.client_id, app.client_secret!), basic(app.client_id, app.client_secret!)] }
    );
    expectOAuthError(reply, 400, "invalid_request");
  });
});

describe("what a request must look like", () => {
  it("refuses a parameter given twice", async () => {
    await serve();
    const app = await registered("none");
    const body = `${form({ grant_type: "refresh_token", refresh_token: "hmcp_rt_x", client_id: app.client_id })}&grant_type=refresh_token`;
    expectOAuthError(await post("/oauth/token", body), 400, "invalid_request");
    expectOAuthError(await post("/oauth/revoke", `token=a&token=b&client_id=${app.client_id}`), 400, "invalid_request");
    // Twice with no value counts too.
    expectOAuthError(await post("/oauth/token", `client_id=${app.client_id}&grant_type=refresh_token&refresh_token=x&scope=&scope=`), 400, "invalid_request");
  });

  it("refuses the wrong content type, another charset, and a body that is not valid form encoding", async () => {
    await serve();
    const app = await registered("none");
    const body = form({ grant_type: "refresh_token", refresh_token: "hmcp_rt_x", client_id: app.client_id });
    for (const type of ["application/json", "text/plain", `${FORM}; charset=latin1`, `${FORM}; boundary=x`]) {
      expectOAuthError(await post("/oauth/token", body, { "content-type": type }), 400, "invalid_request");
    }
    expectOAuthError(await call("/oauth/token", { method: "POST", body }), 400, "invalid_request");
    // Accepted spellings: get past the format checks to the grant.
    for (const type of [`${FORM}; charset=UTF-8`, "Application/X-WWW-Form-URLEncoded", `${FORM};charset="utf-8"`]) {
      expectOAuthError(await post("/oauth/token", body, { "content-type": type }), 400, "invalid_grant");
    }
    expectOAuthError(await post("/oauth/token", `${body}&x=%zz`), 400, "invalid_request");
    expectOAuthError(await post("/oauth/token", `${body}&x=%ff`), 400, "invalid_request");
  });

  it("refuses a body over 16 KB, declared or streamed", async () => {
    await serve();
    const big = `grant_type=refresh_token&pad=${"a".repeat(17 * 1024)}`;
    const declared = await post("/oauth/token", big);
    expectOAuthError(declared, 413, "invalid_request");
    expect(declared.headers["connection"]).toBe("close");
    const streamed = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": FORM },
      chunks: [big.slice(0, 9000), big.slice(9000)]
    });
    expectOAuthError(streamed, 413, "invalid_request");
    const json = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "a".repeat(17 * 1024) })
    });
    expectOAuthError(json, 413, "invalid_request");
  });

  it("drops a request whose body does not arrive in time, without answering", async () => {
    await serve(block(), { bodyTimeoutMs: 200 });
    const started = Date.now();
    const outcome = await new Promise<{ data: string; closedAfter: number }>((resolve, reject) => {
      const socket = tcpConnect(serving!.port, "127.0.0.1", () => {
        socket.write(
          `POST /oauth/token HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: ${FORM}\r\nContent-Length: 100\r\n\r\ngrant_type=`
        );
      });
      let data = "";
      socket.on("data", (d) => (data += d.toString()));
      socket.on("close", () => resolve({ data, closedAfter: Date.now() - started }));
      socket.on("error", reject);
      setTimeout(() => reject(new Error("the connection was left open")), 5000).unref();
    });
    expect(outcome.data).toBe("");
    expect(outcome.closedAfter).toBeGreaterThanOrEqual(150);
    expect(outcome.closedAfter).toBeLessThan(3000);
    // The listener is still serving.
    expectOAuthError(await token({}), 400, "invalid_request");
  });

  it("accepts POST only, and offers no CORS preflight", async () => {
    await serve();
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke"]) {
      for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
        const reply = await call(path, { method });
        expect(reply.status, `${method} ${path}`).toBe(405);
        expect(reply.headers["allow"]).toBe("POST");
        expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
      }
    }
  });

  it("keeps the Origin refusal: a web page cannot call these unless its origin is allowed", async () => {
    await serve();
    const app = await registered("none");
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke"]) {
      const reply = await post(path, form({ client_id: app.client_id }), { origin: "https://evil.example" });
      expect(reply.status, path).toBe(403);
    }
  });

  it("serves no registration endpoint when self-registration is off", async () => {
    await serve(block({ dcr: { enabled: false } }));
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(404);
    // The other two are still there.
    expectOAuthError(await token({}), 400, "invalid_request");
  });
});

describe("registration", () => {
  it("refuses a redirect URI that is not on the policy's list, even beside one that is", async () => {
    await serve();
    for (const redirect_uris of [
      ["https://evil.example/callback"],
      [REDIRECT, "https://evil.example/callback"],
      [`${REDIRECT}/`],
      [REDIRECT.toUpperCase()],
      [],
      ["not a url"],
      ["javascript:alert(1)"]
    ]) {
      expectOAuthError(await register({ redirect_uris }), 400, "invalid_redirect_uri");
    }
    expectOAuthError(await register({ client_name: "no redirects" }), 400, "invalid_redirect_uri");
    expect(logs.some((l) => l.includes("redirect URI is not on authorization_server.redirect_uris"))).toBe(true);
    // Any address on the list is fine, as is a list the operator wrote.
    expect((await register({ redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] })).status).toBe(201);
  });

  it("takes the operator's own list", async () => {
    await serve(block({ redirect_uris: ["https://app.acme.example/oauth/callback"] }));
    expect((await register({ redirect_uris: ["https://app.acme.example/oauth/callback"] })).status).toBe(201);
    expectOAuthError(await register({ redirect_uris: [REDIRECT] }), 400, "invalid_redirect_uri");
  });

  it("refuses loopback redirects unless allow_loopback_redirects is on, and then takes any port", async () => {
    await serve();
    expectOAuthError(await register({ redirect_uris: ["http://127.0.0.1:53682/callback"] }), 400, "invalid_redirect_uri");
    await serving!.close();
    serving = undefined;

    await serve(block({ allow_loopback_redirects: true }));
    for (const uri of ["http://127.0.0.1:53682/callback", "http://127.0.0.1:1/other", "http://[::1]:8080/cb", "http://localhost:3000/cb"]) {
      expect((await register({ redirect_uris: [uri], token_endpoint_auth_method: "none" })).status, uri).toBe(201);
    }
    for (const uri of [
      "https://127.0.0.1:53682/callback", // loopback redirects are plain http (RFC 8252 section 7.3)
      "http://127.0.0.1:53682/callback#frag",
      "http://user@127.0.0.1:53682/callback",
      "http://127.1:53682/callback", // not written as a parser writes it
      "http://127.0.0.1.nip.io/callback",
      "http://192.168.1.10:8080/callback"
    ]) {
      expectOAuthError(await register({ redirect_uris: [uri] }), 400, "invalid_redirect_uri");
    }
  });

  it("refuses methods, grant types and response types it does not support", async () => {
    await serve();
    for (const metadata of [
      { token_endpoint_auth_method: "private_key_jwt" },
      { token_endpoint_auth_method: "client_secret_jwt" },
      { grant_types: ["client_credentials"] },
      { grant_types: ["authorization_code", "implicit"] },
      { grant_types: ["refresh_token"] },
      { response_types: ["token"] },
      { response_types: [] },
      { client_name: 42 }
    ]) {
      expectOAuthError(await register({ redirect_uris: [REDIRECT], ...metadata }), 400, "invalid_client_metadata");
    }
  });

  it("refuses a body that is not a JSON object, or not sent as JSON", async () => {
    await serve();
    const send = (body: string, type = "application/json") =>
      call("/oauth/register", { method: "POST", headers: { "content-type": type }, body });
    expectOAuthError(await send("{"), 400, "invalid_client_metadata");
    expectOAuthError(await send("[]"), 400, "invalid_client_metadata");
    expectOAuthError(await send("null"), 400, "invalid_client_metadata");
    expectOAuthError(await send(JSON.stringify({ redirect_uris: [REDIRECT] }), FORM), 400, "invalid_client_metadata");
    expect((await send(JSON.stringify({ redirect_uris: [REDIRECT] }), "application/json; charset=utf-8")).status).toBe(201);
  });

  it("keeps only the fields it knows, narrowed, and echoes exactly what it stored", async () => {
    await serve();
    const nested: Record<string, unknown> = {};
    const reply = await register({
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      client_name: "<img src=x onerror=alert(1)>\u202Egnp.exe\u0000\u200B Tool",
      client_uri: "file:///etc/passwd",
      policy_uri: "javascript:alert(1)",
      tos_uri: "http://acme.example/tos",
      logo_uri: "https://user:pw@acme.example/logo.png",
      scope: "mcp hmcp:admin offline_access openid",
      jwks: { keys: [{ kty: "RSA", n: "x".repeat(100), e: "AQAB", extra: nested }] },
      jwks_uri: "https://acme.example/jwks.json",
      software_statement: "eyJhbGciOiJub25lIn0.e30.",
      contacts: ["mallory@example.com"],
      unknown_field: "kept?"
    });
    expect(reply.status, reply.body).toBe(201);
    const body = reply.json();
    const { client_id, client_id_issued_at, ...metadata } = body;
    expect(metadata).toEqual({
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // Control, format and bidi characters gone; the text is otherwise as sent, and is never trusted.
      client_name: "<img src=x onerror=alert(1)>gnp.exe Tool",
      scope: "mcp offline_access"
    });
    expect(typeof client_id_issued_at).toBe("number");
    // What was stored is what was echoed.
    expect(store.getClient(client_id as string)!.metadata).toEqual(metadata);

    const kept = (await register({
      redirect_uris: [REDIRECT],
      client_uri: "https://acme.example/",
      logo_uri: "https://acme.example/logo.png",
      tos_uri: "https://acme.example/tos",
      policy_uri: "https://acme.example/privacy",
      scope: "hmcp:admin"
    })).json();
    expect(kept).toMatchObject({
      client_uri: "https://acme.example/",
      logo_uri: "https://acme.example/logo.png",
      tos_uri: "https://acme.example/tos",
      policy_uri: "https://acme.example/privacy"
    });
    expect(kept).not.toHaveProperty("scope");
  });

  it("refuses a client_name over 100 characters, and drops one that is empty once cleaned", async () => {
    await serve();
    expectOAuthError(await register({ redirect_uris: [REDIRECT], client_name: "a".repeat(101) }), 400, "invalid_client_metadata");
    expect((await register({ redirect_uris: [REDIRECT], client_name: "é".repeat(100) })).status).toBe(201);
    const empty = (await register({ redirect_uris: [REDIRECT], client_name: "\u202E\u2066\u0007" })).json();
    expect(empty).not.toHaveProperty("client_name");
  });

  it("refuses JSON nested past the depth limit with 400, not 500", async () => {
    await serve();
    const deep = (n: number) => `{"redirect_uris":["${REDIRECT}"],"jwks":${"[".repeat(n)}${"]".repeat(n)}}`;
    expectOAuthError(
      await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: deep(5000) }),
      400,
      "invalid_client_metadata"
    );
    // Brackets inside a string do not count.
    const inString = JSON.stringify({ redirect_uris: [REDIRECT], client_name: "[".repeat(50) });
    expect((await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: inString })).status).toBe(201);
  });

  it("gives a refresh token to an app that named no grant_types, and lets it refresh", async () => {
    await serve();
    const reply = await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    expect(reply.json()["grant_types"]).toEqual(["authorization_code", "refresh_token"]);
    const app = reply.json() as unknown as Registered;
    const issued = await token(codeParams(app, signedIn(app.client_id)));
    expect(issued.status, issued.body).toBe(200);
    const body = issued.json() as unknown as Tokens;
    secrets.push(body.access_token, body.refresh_token);
    expect(body.refresh_token).toMatch(/^hmcp_rt_/);
    const refreshed = await token(refreshParams(app, body.refresh_token));
    expect(refreshed.status, refreshed.body).toBe(200);
    const next = refreshed.json() as unknown as Tokens;
    secrets.push(next.access_token, next.refresh_token);
  });

  it("gives no refresh token to an app that did not register for it, and refuses it the refresh grant", async () => {
    await serve();
    const reply = await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code"] });
    const app = reply.json() as unknown as Registered;
    expect(reply.json()["grant_types"]).toEqual(["authorization_code"]);
    const issued = await token(codeParams(app, signedIn(app.client_id)));
    expect(issued.status, issued.body).toBe(200);
    const body = issued.json();
    secrets.push(body["access_token"] as string);
    expect(body).not.toHaveProperty("refresh_token");
    expect(await mcpStatus(body["access_token"] as string)).toBe(200);
    expectOAuthError(await token(refreshParams(app, "hmcp_rt_x")), 400, "unauthorized_client");
  });

  it("answers the store's cap on unused apps with 429 and Retry-After, and tells the operator", async () => {
    openStore({ max_unused_clients: 2 });
    await serve(block({ dcr: { enabled: true, max_unused_clients: 2 } }));
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    const full = await register({ redirect_uris: [REDIRECT] });
    expectOAuthError(full, 429, "temporarily_unavailable");
    expect(full.headers["retry-after"]).toBe("3600");
    expect(logs.some((l) => l.includes("max_unused_clients (2)"))).toBe(true);
  });
});

describe("revocation", () => {
  it("revokes an access token alone, and the refresh token still works", async () => {
    await serve();
    const app = await registered("none");
    const tokens = await tokensFor(app);
    // The hint is not trusted: a wrong one changes nothing.
    expect((await revoke({ token: tokens.access_token, token_type_hint: "refresh_token", client_id: app.client_id })).status).toBe(200);
    expect(await mcpStatus(tokens.access_token)).toBe(401);
    expect((await token(refreshParams(app, tokens.refresh_token))).status).toBe(200);
  });

  it("answers 200 for a token it does not know, and leaves another app's token alone", async () => {
    await serve();
    const app = await registered("none");
    const other = await registered("client_secret_basic");
    const tokens = await tokensFor(app);
    expect((await revoke({ token: "hmcp_rt_nothing", client_id: app.client_id })).status).toBe(200);
    expect((await revoke({ token: "garbage", token_type_hint: "whatever", client_id: app.client_id })).status).toBe(200);
    const theirs = await revoke({ token: tokens.refresh_token }, { authorization: basic(other.client_id, other.client_secret!) });
    expect(theirs.status).toBe(200);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
  });

  it("a public app cannot revoke another app's token: 200, and the token is left alone", async () => {
    await serve();
    const victim = await registered("client_secret_post");
    const attacker = await registered("none");
    const tokens = await tokensFor(victim);
    for (const t of [tokens.refresh_token, tokens.access_token]) {
      const reply = await revoke({ token: t, client_id: attacker.client_id });
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("");
    }
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    expect((await token(refreshParams(victim, tokens.refresh_token))).status).toBe(200);
  });

  it("refuses a missing token and a failed client authentication", async () => {
    await serve();
    const app = await registered("client_secret_post");
    expectOAuthError(await revoke({ client_id: app.client_id, client_secret: app.client_secret! }), 400, "invalid_request");
    const reply = await revoke({ token: "x", client_id: app.client_id, client_secret: "hmcp_cs_wrong" });
    expectOAuthError(reply, 401, "invalid_client");
    expect(reply.headers["www-authenticate"]).toMatch(/^Basic /);
    expectOAuthError(await revoke({ token: "x" }), 401, "invalid_client");
  });
});

describe("rate limits", () => {
  const limits = (rate_limits: Record<string, unknown>) => block({ rate_limits });

  it("registration: 60 an hour per address by default, then 429 with Retry-After", async () => {
    await serve(limits({}));
    for (let i = 0; i < 60; i++) expect((await register({ redirect_uris: ["https://nope.example/cb"] })).status).toBe(400);
    const limited = await register({ redirect_uris: [REDIRECT] });
    expectOAuthError(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toBe("60");
    clock += 60_000;
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
  });

  it("takes its limits from the policy", async () => {
    await serve(limits({ register_per_ip: { limit: 2, window_seconds: 3600 } }));
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    const limited = await register({ redirect_uris: [REDIRECT] });
    expectOAuthError(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toBe("1800");
  });

  it("token: per address, and per client after authentication", async () => {
    await serve(
      limits({ token_per_ip: { limit: 5, window_seconds: 60 }, token_per_client: { limit: 2, window_seconds: 60 } })
    );
    const a = await registered("none");
    const b = await registered("none");
    const ask = (client: Registered) => token(refreshParams(client, "hmcp_rt_x"));
    expect((await ask(a)).status).toBe(400);
    expect((await ask(a)).status).toBe(400);
    const perClient = await ask(a);
    expectOAuthError(perClient, 429, "too_many_requests");
    expect(perClient.headers["retry-after"]).toBe("30");
    // Another app from the same address is not held back by the first one's limit.
    expect((await ask(b)).status).toBe(400);
    expect((await ask(b)).status).toBe(400);
    // Five requests from this address: the sixth is refused before anything is read.
    const perIp = await token({});
    expectOAuthError(perIp, 429, "too_many_requests");
    expect(perIp.headers["retry-after"]).toBe("12");
    clock += 12_000;
    expectOAuthError(await token({}), 400, "invalid_request");
    // Rate-limited requests are not logged one by one.
    expect(logs.some((l) => /rate/i.test(l))).toBe(false);
  });

  it("a public app's allowance is per address: draining it from one address leaves another alone", async () => {
    await serve(limits({ token_per_client: { limit: 2, window_seconds: 60 } }), { trustProxy: true });
    const pub = await registered("none");
    const from = (ip: string) => token(refreshParams(pub, "hmcp_rt_x"), { "x-forwarded-for": ip });
    expect((await from("198.51.100.1")).status).toBe(400);
    expect((await from("198.51.100.1")).status).toBe(400);
    expect((await from("198.51.100.1")).status).toBe(429);
    // Everyone else using the same public app is unaffected.
    expect((await from("203.0.113.7")).status).toBe(400);
    expect((await from("203.0.113.7")).status).toBe(400);

    // A confidential app's allowance follows the app, wherever it calls from: only it can spend it.
    const conf = await registered("client_secret_post");
    const fromConf = (ip: string) => token(refreshParams(conf, "hmcp_rt_x"), { "x-forwarded-for": ip });
    expect((await fromConf("198.51.100.1")).status).toBe(400);
    expect((await fromConf("203.0.113.7")).status).toBe(400);
    expect((await fromConf("192.0.2.200")).status).toBe(429);
  });

  it("revocation: 60 a minute per address", async () => {
    await serve(limits({}));
    const app = await registered("none");
    for (let i = 0; i < 60; i++) expect((await revoke({ token: "x", client_id: app.client_id })).status).toBe(200);
    const limited = await revoke({ token: "x", client_id: app.client_id });
    expectOAuthError(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toBe("1");
  });

  it("believes X-Forwarded-For's last entry only with trustProxy, from a proxy on loopback", async () => {
    const one = limits({ token_per_ip: { limit: 1, window_seconds: 60 } });
    await serve(one);
    expect((await token({}, { "x-forwarded-for": "1.1.1.1" })).status).toBe(400);
    // Without trustProxy every request is the socket's address, whatever the header says.
    expect((await token({}, { "x-forwarded-for": "2.2.2.2" })).status).toBe(429);
    await serving!.close();
    serving = undefined;

    // The test's own connections come from 127.0.0.1: a proxy on this machine, so believed.
    await serve(one, { trustProxy: true });
    expect((await token({}, { "x-forwarded-for": "1.1.1.1" })).status).toBe(400);
    expect((await token({}, { "x-forwarded-for": "1.1.1.1" })).status).toBe(429);
    expect((await token({}, { "x-forwarded-for": "2.2.2.2" })).status).toBe(400);
    // The caller writes the front of the header; only the proxy's last entry counts.
    expect((await token({}, { "x-forwarded-for": "9.9.9.9, 1.1.1.1" })).status).toBe(429);
    expect((await token({}, { "x-forwarded-for": ["8.8.8.8", "1.1.1.1"] })).status).toBe(429);
    // NAT64: 64:ff9b::101:101 wraps 1.1.1.1, and counts as it.
    expect((await token({}, { "x-forwarded-for": "64:ff9b::101:101" })).status).toBe(429);
    // Not an address: counted as the proxy itself (the socket), which has one request left.
    expect((await token({}, { "x-forwarded-for": "not-an-ip" })).status).toBe(400);
    expect((await token({}, { "x-forwarded-for": "also-not" })).status).toBe(429);
  });
});

describe("the audit log", () => {
  it("records registrations, tokens issued, refreshed and revoked, and reuse, with no secret in any record", async () => {
    await serve();
    const app = await registered("client_secret_post");
    const s = signedIn(app.client_id);
    const first = (await token(codeParams(app, s))).json() as unknown as Tokens;
    secrets.push(first.access_token, first.refresh_token);
    const second = (await token(refreshParams(app, first.refresh_token))).json() as unknown as Tokens;
    secrets.push(second.access_token, second.refresh_token);
    await revoke({ token: second.access_token, client_id: app.client_id, client_secret: app.client_secret! });
    // Nothing revoked, so nothing recorded.
    await revoke({ token: "hmcp_at_never", client_id: app.client_id, client_secret: app.client_secret! });
    expectOAuthError(await token(refreshParams(app, first.refresh_token)), 400, "invalid_grant"); // reuse: the connection ends
    // A second sign-in, whose code is then replayed: that ends its connection too.
    const other = signedIn(app.client_id);
    const otherTokens = (await token(codeParams(app, other))).json() as unknown as Tokens;
    secrets.push(otherTokens.access_token, otherTokens.refresh_token);
    expectOAuthError(await token(codeParams(app, other)), 400, "invalid_grant");
    // Later replays are refused and logged, but end nothing new, so they add no record.
    const logged = logs.length;
    expectOAuthError(await token(refreshParams(app, first.refresh_token)), 400, "invalid_grant");
    expectOAuthError(await token(codeParams(app, other)), 400, "invalid_grant");
    expect(logs.length).toBe(logged + 2);
    // Routine refusals are not recorded.
    await token({ ...codeParams(app, signedIn(app.client_id)), client_secret: "hmcp_cs_wrong" });

    const records = readAuditLog(join(dir, "audit.jsonl")).filter((r) => r.tool.startsWith("oauth/"));
    expect(records.map((r) => [r.tool, r.rule_id, r.decision, r.outcome])).toEqual([
      ["oauth/register", "oauth.client.registered", "allow", "completed"],
      ["oauth/token", "oauth.token.issued", "allow", "completed"],
      ["oauth/token", "oauth.token.refreshed", "allow", "completed"],
      ["oauth/revoke", "oauth.token.revoked", "allow", "completed"],
      ["oauth/token", "oauth.refresh.reused", "deny", "denied"],
      ["oauth/token", "oauth.token.issued", "allow", "completed"],
      ["oauth/token", "oauth.code.reused", "deny", "denied"]
    ]);
    expect(records[0]!.actor).toBe(`oauth-client:${app.client_id}`);
    expect(records[1]).toMatchObject({ actor: `oauth:${WHO.actor}`, tenant: "", via: { connection: s.connection, client_id: app.client_id } });
    expect(records[3]!.reason).toContain("one access token");
    expect(verifyAuditLog(join(dir, "audit.jsonl")).ok).toBe(true);
    const live = store.listConnections().map((c) => c.id);
    expect(live).not.toContain(s.connection);
    expect(live).not.toContain(other.connection);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    for (const secret of secrets) expect(audit).not.toContain(secret);
    expect(audit).not.toMatch(/hmcp_(cs|ac|rt|at)_/);
  });
});

describe("an audit log that fails", () => {
  it("never costs the app its answer", async () => {
    await serve(block(), {
      audit: () => {
        throw new Error("disk full");
      }
    });
    const app = await registered("none");
    const tokens = await tokensFor(app);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    const refreshed = await token(refreshParams(app, tokens.refresh_token));
    expect(refreshed.status).toBe(200);
    expect((await revoke({ token: tokens.access_token, client_id: app.client_id })).status).toBe(200);
    expect(logs.filter((l) => l.includes("could not write an audit record")).length).toBeGreaterThanOrEqual(3);
  });
});

describe("secrets", () => {
  it("are never written to the log or the audit file", async () => {
    await serve();
    const app = await registered("client_secret_post");
    const tokens = await tokensFor(app);
    await connect(tokens.access_token).then((c) => c.callTool({ name: "notes__get_note", arguments: { id: "1" } }));

    // Refusals of every kind, each carrying a secret.
    const s = signedIn(app.client_id);
    await token(codeParams(app, s, { code_verifier: randomBytes(32).toString("base64url") }));
    await token(codeParams(app, s));
    await token({ ...codeParams(app, signedIn(app.client_id)), client_secret: "hmcp_cs_wrong" });
    await token(refreshParams(app, tokens.refresh_token));
    await token(refreshParams(app, tokens.refresh_token));
    await revoke({ token: tokens.access_token, client_id: app.client_id, client_secret: app.client_secret! });
    await mcpStatus(tokens.access_token);

    const written = everythingWritten();
    expect(logs.length).toBeGreaterThan(3);
    for (const secret of secrets) expect(written).not.toContain(secret);
    expect(written).not.toMatch(/hmcp_(cs|ac|rt|at)_/);
  });
});
