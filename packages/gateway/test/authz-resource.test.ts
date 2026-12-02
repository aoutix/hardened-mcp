import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { SignJWT, exportSPKI, generateKeyPair } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  AuthorizationServerConfigSchema,
  OAuthStore,
  parsePolicy,
  pkceS256,
  readAuditLog,
  verifyAuditLog,
  type AuthorizationServerConfig,
  type OAuthTokenGrant
} from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { serveHttp, type ServeHttpOptions, type ServingHttp } from "../src/serve-http.js";
import { authorizationServerOptions } from "../src/authz/options.js";
import { oauthActor, oauthAuthenticator, tokenFingerprint } from "../src/authz/verify.js";
import { startMockHttpUpstream, type MockHttpUpstream } from "./fixtures/mock-http-upstream.js";

/**
 * The resource side of the gateway's own sign-in: the discovery documents an
 * app reads to find the sign-in, and the check on /mcp of the tokens the
 * sign-in store issues.
 *
 * The policy here has no `authorization_server` block. These build the
 * routes and the authenticator with `authorizationServerOptions` from a block
 * parsed on its own, and hand them to serveHttp directly, which is exactly
 * what the `serve` command does (the end-to-end sign-in, with the block on,
 * is in authz-signin.test.ts).
 *
 * Tokens are minted the way a real sign-in mints them: a registered app, a
 * sign-in page, a connect code, the code exchanged with its PKCE verifier.
 */

const UPSTREAM = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");
const PUBLIC = "http://localhost:7878";
const RESOURCE = `${PUBLIC}/mcp`;
const METADATA = `${PUBLIC}/.well-known/oauth-protected-resource/mcp`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const WHO = { label: "Asha's laptop", tenant: "", actor: "asha@acme.test" };

const MISSING = `Bearer resource_metadata="${METADATA}", scope="mcp"`;
const INVALID = `Bearer error="invalid_token", resource_metadata="${METADATA}", scope="mcp"`;
const INSUFFICIENT = `Bearer error="insufficient_scope", resource_metadata="${METADATA}", scope="mcp"`;

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
});

let dir: string;
let clock: number;
let store: OAuthStore;
let gateway: Gateway | undefined;
let serving: ServingHttp | undefined;
let httpUpstream: MockHttpUpstream | undefined;
let logs: string[];
const clients: Client[] = [];
const minted: string[] = [];

function block(overrides: Record<string, unknown> = {}): AuthorizationServerConfig {
  return AuthorizationServerConfigSchema.parse({ store_path: join(dir, "oauth.sqlite"), ...overrides });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-authz-resource-"));
  clock = Date.now();
  store = new OAuthStore(join(dir, "oauth.sqlite"), { now: () => clock });
  logs = [];
  minted.length = 0;
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  if (serving) await serving.close();
  serving = undefined;
  if (gateway) await gateway.close();
  gateway = undefined;
  if (httpUpstream) await httpUpstream.close();
  httpUpstream = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const POLICY_BASE = {
  version: 1,
  rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }]
};

async function bootStdio(): Promise<void> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "authz-resource",
      policy: { version: 1 },
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      ...POLICY_BASE,
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();
}

/** One HTTP upstream that asks for the caller's credential to be passed through. */
async function bootPassthrough(): Promise<MockHttpUpstream> {
  httpUpstream = await startMockHttpUpstream();
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "authz-resource",
      policy: { version: 1 },
      upstreams: [{ name: "notes", transport: "http", url: httpUpstream.url, credential_passthrough: { enabled: true } }]
    }),
    policy: parsePolicy({
      ...POLICY_BASE,
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") },
      egress: {
        allow: ["127.0.0.1"],
        methods: ["GET", "POST", "DELETE"],
        block_private_ips: false,
        allow_http: true,
        allow_ip_literals: true
      }
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();
  return httpUpstream;
}

/** Serves with the authorization server's routes and authenticator, wired as the CLI wires them. */
async function serve(
  config: AuthorizationServerConfig = block(),
  publicUrl = PUBLIC,
  options: Partial<ServeHttpOptions> = {}
): Promise<ServingHttp> {
  const log = (line: string) => logs.push(line);
  serving = await serveHttp(gateway!, {
    port: 0,
    publicUrl,
    log,
    ...authorizationServerOptions(config, publicUrl, store, { resourceName: "Acme toolbox", log }),
    ...options
  });
  return serving;
}

/** A finished sign-in, through the store, as the sign-in pages will drive it. */
function signIn(
  options: { scopes?: string[]; resource?: string; who?: typeof WHO } = {}
): OAuthTokenGrant & { client_id: string } {
  const reg = store.registerClient({ kind: "dcr", metadata: { client_name: "Claude" }, redirect_uris: [REDIRECT], auth_method: "none" });
  if (!reg.ok) throw new Error(reg.reason);
  const client_id = reg.client.client_id;
  const resource = options.resource ?? RESOURCE;
  const verifier = randomBytes(32).toString("base64url");
  const tx = store.createAuthTx({
    client_id,
    redirect_uri: REDIRECT,
    state: "st",
    code_challenge: pkceS256(verifier),
    code_challenge_method: "S256",
    resource,
    scopes: options.scopes ?? ["mcp"]
  });
  if (!tx.ok) throw new Error(tx.reason);
  const { code: connect } = store.issueConnectCode(options.who ?? WHO);
  const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: connect });
  if (!done.ok) throw new Error(done.reason);
  const grant = store.exchangeAuthorizationCode({
    code: done.code,
    client_id,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    resource
  });
  if (!grant.ok) throw new Error(grant.reason);
  minted.push(grant.access_token, grant.refresh_token, done.code);
  return { ...grant, client_id };
}

interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

function call(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: serving!.port, path, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out, headers: res.headers }));
      }
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

function initialize(headers: Record<string, string> = {}): Promise<Reply> {
  return call("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: INIT
  });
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

/** Everything a person or an upstream could ever read: the logs and the audit file. */
function everythingWritten(): string {
  let audit = "";
  try {
    audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
  } catch {
    /* no records yet */
  }
  return `${logs.join("\n")}\n${audit}`;
}

describe("the discovery documents", () => {
  const GW = "https://gw.example.com:8443";

  async function get(path: string, headers: Record<string, string> = {}): Promise<Reply> {
    return call(path, { headers: { host: "gw.example.com:8443", ...headers } });
  }

  it("serves the protected resource metadata at the path-aware and root addresses, schema-valid", async () => {
    await bootStdio();
    await serve(block(), GW);
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const reply = await get(path);
      expect(reply.status, path).toBe(200);
      expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(reply.headers["cache-control"]).toBe("public, max-age=300");
      expect(reply.headers["x-content-type-options"]).toBe("nosniff");
      const body = JSON.parse(reply.body) as unknown;
      expect(OAuthProtectedResourceMetadataSchema.safeParse(body).success).toBe(true);
      expect(body).toEqual({
        resource: "https://gw.example.com:8443/mcp",
        authorization_servers: ["https://gw.example.com:8443"],
        scopes_supported: ["mcp"],
        bearer_methods_supported: ["header"],
        resource_name: "Acme toolbox"
      });
    }
  });

  it("serves the authorization server metadata, schema-valid, with the port in every URL", async () => {
    await bootStdio();
    await serve(block(), GW);
    const reply = await get("/.well-known/oauth-authorization-server");
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe("public, max-age=300");
    const body = JSON.parse(reply.body) as unknown;
    expect(OAuthMetadataSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      issuer: GW,
      authorization_endpoint: `${GW}/oauth/authorize`,
      token_endpoint: `${GW}/oauth/token`,
      registration_endpoint: `${GW}/oauth/register`,
      revocation_endpoint: `${GW}/oauth/revoke`,
      scopes_supported: ["mcp", "offline_access"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      // RFC 9207: every redirect back from the sign-in page carries `iss`.
      authorization_response_iss_parameter_supported: true
    });
    // Not offered while the sign-in page cannot fetch metadata documents, even with cimd on.
    expect(body).not.toHaveProperty("client_id_metadata_document_supported");
  });

  it("offers no registration endpoint when self-registration is off, and no metadata documents when those are off", async () => {
    await bootStdio();
    await serve(block({ dcr: { enabled: false }, cimd: { enabled: false } }), GW);
    const body = JSON.parse((await get("/.well-known/oauth-authorization-server")).body) as Record<string, unknown>;
    expect(OAuthMetadataSchema.safeParse(body).success).toBe(true);
    expect(body).not.toHaveProperty("registration_endpoint");
    expect(body).not.toHaveProperty("client_id_metadata_document_supported");
    expect(body["token_endpoint"]).toBe(`${GW}/oauth/token`);
  });

  it("names the public URL whatever Host the request used", async () => {
    await bootStdio();
    await serve(block(), GW);
    const reply = await call("/.well-known/oauth-protected-resource/mcp", { headers: { host: "localhost" } });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ resource: `${GW}/mcp`, authorization_servers: [GW] });
  });

  const ROUTES = [
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server"
  ];

  it("answers HEAD like GET, with no body", async () => {
    await bootStdio();
    await serve(block(), GW);
    for (const path of ROUTES) {
      const reply = await call(path, { method: "HEAD", headers: { host: "gw.example.com" } });
      expect(reply.status, path).toBe(200);
      expect(reply.body).toBe("");
      expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(reply.headers["cache-control"]).toBe("public, max-age=300");
    }
  });

  it("answers nothing but GET and HEAD", async () => {
    await bootStdio();
    await serve(block(), GW);
    for (const path of ROUTES) {
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
        const reply = await call(path, { method, headers: { host: "gw.example.com" } });
        expect(reply.status, `${method} ${path}`).toBe(405);
        expect(reply.headers["allow"]).toBe("GET, HEAD");
        expect(reply.headers["cache-control"]).toBe("no-store");
      }
    }
  });

  it("leaves /.well-known/openid-configuration a 404: this gateway is not an OpenID provider", async () => {
    await bootStdio();
    await serve(block(), GW);
    for (const path of ["/.well-known/openid-configuration", "/.well-known/openid-configuration/mcp", "/mcp/.well-known/openid-configuration"]) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it("keeps the Origin refusal: a browser page cannot fetch them unless its origin is allowed", async () => {
    await bootStdio();
    await serve(block(), GW);
    expect((await get("/.well-known/oauth-authorization-server", { origin: "https://evil.example" })).status).toBe(403);
    await serving!.close();
    serving = undefined;
    await serve(block(), GW, { allowedOrigins: ["https://inspector.example"] });
    expect((await get("/.well-known/oauth-authorization-server", { origin: "https://inspector.example" })).status).toBe(200);
  });

  it("is found by the MCP SDK's own discovery, from the 401 onwards", async () => {
    await bootStdio();
    await serve(block(), GW);
    const local = `http://127.0.0.1:${serving!.port}`;
    const fetchFn = ((url: string | URL, init?: RequestInit) =>
      fetch(String(url).replace(GW, local), init)) as typeof fetch;

    const unauthorized = await fetchFn(`${GW}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: INIT
    });
    expect(unauthorized.status).toBe(401);
    const params = extractWWWAuthenticateParams(unauthorized);
    expect(params.resourceMetadataUrl?.href).toBe(`${GW}/.well-known/oauth-protected-resource/mcp`);
    expect(params.scope).toBe("mcp");
    expect(params.error).toBeUndefined();

    const prm = await discoverOAuthProtectedResourceMetadata(
      new URL(`${GW}/mcp`),
      { resourceMetadataUrl: params.resourceMetadataUrl! },
      fetchFn
    );
    expect(prm.resource).toBe(`${GW}/mcp`);
    // Without the header's hint too: the SDK tries the path-aware address first.
    expect((await discoverOAuthProtectedResourceMetadata(new URL(`${GW}/mcp`), {}, fetchFn)).resource).toBe(`${GW}/mcp`);

    const as = await discoverAuthorizationServerMetadata(prm.authorization_servers![0]!, { fetchFn });
    expect(as?.issuer).toBe(GW);
    expect(as?.token_endpoint).toBe(`${GW}/oauth/token`);
  });
});

describe("a token from the gateway's own sign-in, on /mcp", () => {
  it("lets the call in, and the audit record names the tenant, the oauth: actor and the connection", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    const client = await connect(grant.access_token);
    const result = await client.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    expect(result.isError).toBeFalsy();

    const record = readAuditLog(join(dir, "audit.jsonl")).find((r) => r.tool === "notes__get_note")!;
    expect(record).toMatchObject({
      decision: "allow",
      outcome: "completed",
      // The person the connect code was made for; the connection's name is in `via`.
      actor: "oauth:asha@acme.test",
      tenant: "",
      client: { name: "claude-ai", version: "0.12.3" },
      via: { connection: grant.connection.id, client_id: grant.client_id, label: "Asha's laptop" }
    });
    expect(verifyAuditLog(join(dir, "audit.jsonl"))).toMatchObject({ ok: true });
  });

  it("gives a 200 initialize over raw HTTP too", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    const reply = await initialize({ authorization: `Bearer ${grant.access_token}` });
    expect(reply.status).toBe(200);
    expect(reply.headers["www-authenticate"]).toBeUndefined();
  });

  it("answers a missing token with 401 and the discovery address, without error=", async () => {
    await bootStdio();
    await serve();
    for (const headers of [{}, { authorization: "" }, { authorization: "   " }]) {
      const reply = await initialize(headers);
      expect(reply.status).toBe(401);
      expect(reply.headers["www-authenticate"]).toBe(MISSING);
      expect(JSON.parse(reply.body).error.code).toBe("unauthorized");
    }
    // Nobody to name, so nothing is logged.
    expect(logs.filter((l) => l.includes("refused a token"))).toEqual([]);
  });

  /**
   * Refused with 401 `invalid_token`, logged with the reason. `hmcp_` access
   * tokens are named by their keyed fingerprint; anything else by "-".
   */
  async function refusedWith(token: string, expected: string, reason: RegExp, fingerprinted = true): Promise<void> {
    const reply = await initialize({ authorization: `Bearer ${token}` });
    expect(reply.status).toBe(401);
    expect(reply.headers["www-authenticate"]).toBe(expected);
    expect(JSON.parse(reply.body).error.code).toBe("invalid_token");
    const name = fingerprinted ? tokenFingerprint(token) : "-";
    const line = logs.filter((l) => l.includes(`fingerprint ${name})`)).at(-1);
    expect(line).toMatch(reason);
    expect(line).not.toContain(token);
  }

  it("refuses an unknown token", async () => {
    await bootStdio();
    await serve();
    await refusedWith(`hmcp_at_${randomBytes(32).toString("base64url")}`, INVALID, /POST \/mcp: unknown$/);
  });

  it("refuses an expired token", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    expect((await initialize({ authorization: `Bearer ${grant.access_token}` })).status).toBe(200);
    clock += 3600 * 1000;
    await refusedWith(grant.access_token, INVALID, /: expired$/);
  });

  it("refuses a revoked token, and a connection revoked under an open session", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    const client = await connect(grant.access_token);
    await client.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    store.revokeConnection(grant.connection.id, "test");
    // Checked on every request, so the open session stops working at once.
    await expect(client.callTool({ name: "notes__get_note", arguments: { id: "2" } })).rejects.toThrow();
    await refusedWith(grant.access_token, INVALID, /: revoked$/);
  });

  it("refuses a token issued for another resource", async () => {
    await bootStdio();
    await serve();
    const grant = signIn({ resource: "https://other.example.com/mcp" });
    await refusedWith(grant.access_token, INVALID, /: wrong_resource$/);
  });

  it("refuses a token this gateway did not issue, and a header that is not a bearer token", async () => {
    await bootStdio();
    await serve();
    await refusedWith("eyJhbGciOiJFUzI1NiJ9.e30.c2ln", INVALID, /: not-ours$/, false);
    // The refresh token is ours, but not for /mcp.
    await refusedWith(signIn().refresh_token, INVALID, /: not-ours$/, false);
    const basic = await initialize({ authorization: "Basic dXNlcjpwYXNz" });
    expect(basic.status).toBe(401);
    expect(basic.headers["www-authenticate"]).toBe(INVALID);
    expect(logs.join("\n")).toMatch(/fingerprint -\) on POST \/mcp: malformed/);
    expect(logs.join("\n")).not.toContain("dXNlcjpwYXNz");
  });

  it("refuses a tab after Bearer, which RFC 6750 does not allow, even with a valid token", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    const reply = await initialize({ authorization: `Bearer\t${grant.access_token}` });
    expect(reply.status).toBe(401);
    expect(reply.headers["www-authenticate"]).toBe(INVALID);
    expect(logs.join("\n")).toMatch(/fingerprint -\) on POST \/mcp: malformed/);
    expect(logs.join("\n")).not.toContain(grant.access_token);
  });

  it("ignores a token in the query string: it counts as no token, and is not logged", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    const reply = await call(`/mcp?access_token=${grant.access_token}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: INIT
    });
    expect(reply.status).toBe(401);
    expect(reply.headers["www-authenticate"]).toBe(MISSING);
    expect(everythingWritten()).not.toContain(grant.access_token);
  });

  it("refuses more than one Authorization header with 400 invalid_request, even when both are valid", async () => {
    await bootStdio();
    await serve();
    const grant = signIn();
    for (const pair of [
      [`Bearer ${grant.access_token}`, `Bearer ${grant.access_token}`],
      [`Bearer ${grant.access_token}`, "Bearer someone-elses"]
    ]) {
      // An array sends the header twice, on two lines.
      const reply = await call("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: pair as never },
        body: INIT
      });
      expect(reply.status).toBe(400);
      expect(reply.headers["www-authenticate"]).toBe(
        `Bearer error="invalid_request", resource_metadata="${METADATA}", scope="mcp"`
      );
      expect(JSON.parse(reply.body).error.code).toBe("invalid_request");
    }
    expect(logs.join("\n")).toMatch(/fingerprint -\) on POST \/mcp: more than one Authorization header/);
    expect(logs.join("\n")).not.toContain(grant.access_token);
  });

  it("refuses a token without the mcp scope with 403 insufficient_scope", async () => {
    await bootStdio();
    await serve();
    const grant = signIn({ scopes: ["offline_access"] });
    const reply = await initialize({ authorization: `Bearer ${grant.access_token}` });
    expect(reply.status).toBe(403);
    expect(reply.headers["www-authenticate"]).toBe(INSUFFICIENT);
    expect(JSON.parse(reply.body).error.code).toBe("insufficient_scope");
  });

  it("still refuses the reserved admin scope at /mcp", async () => {
    await bootStdio();
    await serve();
    const grant = signIn({ scopes: ["mcp", "hmcp:admin"] });
    const reply = await initialize({ authorization: `Bearer ${grant.access_token}` });
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body).error.message).toMatch(/hmcp:admin scope, which administers the gateway/);
  });

  it("never passes the token through to an upstream that asks for the caller's credential", async () => {
    const upstream = await bootPassthrough();
    await serve();
    const grant = signIn();
    const client = await connect(grant.access_token);
    const result = await client.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    expect(result.isError).toBeFalsy();
    // The call did reach the upstream...
    expect(upstream.seen.length).toBeGreaterThan(0);
    // ...without the token, in any header.
    expect(JSON.stringify(upstream.seen)).not.toContain(grant.access_token);
    expect(upstream.auth.every((a) => a === undefined || !a.includes("hmcp_"))).toBe(true);
  });

  it("writes no token, code or secret to the logs or the audit file", async () => {
    await bootStdio();
    await serve();
    const good = signIn();
    const client = await connect(good.access_token);
    await client.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    const expired = signIn();
    const revoked = signIn();
    store.revokeConnection(revoked.connection.id, "test");
    await initialize({ authorization: `Bearer ${revoked.access_token}` });
    await initialize({ authorization: `Bearer ${signIn({ resource: "https://other.example.com/mcp" }).access_token}` });
    clock += 3600 * 1000;
    await initialize({ authorization: `Bearer ${expired.access_token}` });
    await initialize({ authorization: `Bearer ${good.access_token}` });

    expect(logs.filter((l) => l.includes("refused a token"))).toHaveLength(4);
    const written = everythingWritten();
    for (const secret of minted) expect(written).not.toContain(secret);
    expect(written).not.toMatch(/hmcp_(?:at|rt|ac)_/);
  });

  /** A ping on an open session, as the holder of `bearer`. */
  function ping(session: string, bearer: string): Promise<Reply> {
    return call("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": session,
        "mcp-protocol-version": "2025-06-18",
        authorization: `Bearer ${bearer}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
    });
  }

  it("keeps a session to its own connection, even against another with the same label", async () => {
    await bootStdio();
    await serve();
    // Two sign-ins for one person with one label: the same tenant and the same actor (oauth:asha@acme.test).
    const first = signIn();
    const second = signIn();
    expect(second.connection.id).not.toBe(first.connection.id);

    const opened = await initialize({ authorization: `Bearer ${first.access_token}` });
    expect(opened.status).toBe(200);
    const session = opened.headers["mcp-session-id"] as string;
    expect(session).toBeTruthy();

    // The other connection is told the session does not exist.
    const borrowed = await ping(session, second.access_token);
    expect(borrowed.status).toBe(404);
    expect(JSON.parse(borrowed.body).error.code).toBe("no-session");
    // A different label is refused the same way.
    const ravi = signIn({ who: { label: "Ravi's phone", tenant: "", actor: "ravi@acme.test" } });
    expect((await ping(session, ravi.access_token)).status).toBe(404);

    // Its own connection keeps using it, with a refreshed token too: same connection, new token.
    expect((await ping(session, first.access_token)).status).toBe(200);
    const refreshed = store.refresh({ refresh_token: first.refresh_token, client_id: first.client_id });
    if (!refreshed.ok) throw new Error(refreshed.reason);
    minted.push(refreshed.access_token, refreshed.refresh_token);
    expect(refreshed.connection.id).toBe(first.connection.id);
    expect((await ping(session, refreshed.access_token)).status).toBe(200);

    // And the second connection's own session works for it, not for the first.
    const other = (await initialize({ authorization: `Bearer ${second.access_token}` })).headers["mcp-session-id"] as string;
    expect((await ping(other, second.access_token)).status).toBe(200);
    expect((await ping(other, refreshed.access_token)).status).toBe(404);
  });
});

describe("a caller verified by the policy's own token check", () => {
  it("gets no via in its audit record: that field is only for the gateway's own sign-in", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    gateway = new Gateway({
      config: GatewayConfigSchema.parse({
        version: 1,
        name: "authz-resource",
        policy: { version: 1 },
        upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
      }),
      policy: parsePolicy({
        ...POLICY_BASE,
        tenant: {
          field: "org_id",
          source: {
            kind: "jwt-verified",
            claim: "org_id",
            public_key: await exportSPKI(publicKey as never),
            issuer: "https://issuer.test",
            audience: "hmcp-gateway"
          },
          inject: []
        },
        approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
        audit: { path: join(dir, "audit.jsonl") }
      }),
      cwd: dir
    });
    await gateway.connectUpstreams();
    serving = await serveHttp(gateway, { port: 0, log: (line) => logs.push(line) });
    const jwt = await new SignJWT({ org_id: "acme", connection: "conn_forged", client_id: "forged" })
      .setProtectedHeader({ alg: "ES256" })
      .setSubject("asha")
      .setIssuer("https://issuer.test")
      .setAudience("hmcp-gateway")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey as never);
    const client = await connect(jwt);
    expect((await client.callTool({ name: "notes__get_note", arguments: { id: "1" } })).isError).toBeFalsy();
    const record = readAuditLog(join(dir, "audit.jsonl")).find((r) => r.tool === "notes__get_note")!;
    expect(record).toMatchObject({ actor: "token:asha", tenant: "acme", outcome: "completed" });
    expect(record).not.toHaveProperty("via");
  });
});

describe("the authenticator on its own", () => {
  const publicUrl = new URL(PUBLIC);

  it("puts the tenant in normalised form, and flattens and caps the actor", async () => {
    const authenticate = oauthAuthenticator(
      {
        verifyAccessToken: () => ({
          ok: true,
          tenant: " acme ",
          actor: "asha\n@acme\u0007",
          label: "Asha's laptop",
          scopes: ["mcp"],
          connectionId: "conn_1",
          clientId: "client_1",
          expiresAt: 2_000_000_000_000
        })
      },
      publicUrl,
      { log: () => undefined }
    );
    const req = { headers: { authorization: "bearer   hmcp_at_x  " }, method: "POST" } as never;
    const outcome = await authenticate(req, new URL(RESOURCE));
    expect(outcome).toMatchObject({
      kind: "authenticated",
      auth: {
        token: "hmcp_at_x",
        clientId: "client_1",
        scopes: ["mcp"],
        expiresAt: 2_000_000_000,
        extra: {
          tenant: "acme",
          actor: "oauth:asha @acme",
          connection: "conn_1",
          client_id: "client_1",
          label: "Asha's laptop"
        }
      }
    });
    if (outcome.kind === "authenticated") expect(outcome.auth.resource?.href).toBe(RESOURCE);
  });

  it("names the person, falls back to the label and then the connection id, and caps a long name", () => {
    expect(oauthActor("asha@acme.test", "Asha's laptop", "conn_abc")).toBe("oauth:asha@acme.test");
    expect(oauthActor(" \n ", "Asha's laptop", "conn_abc")).toBe("oauth:Asha's laptop");
    expect(oauthActor("", "  ", "conn_abc")).toBe("oauth:conn_abc");
    const long = oauthActor("x".repeat(500), "", "conn_abc");
    expect(long).toHaveLength(128);
    expect(long.endsWith("\u2026")).toBe(true);
  });

  it("asks the store about the gateway's own /mcp resource, from the public URL", async () => {
    const asked: string[] = [];
    const authenticate = oauthAuthenticator(
      {
        verifyAccessToken: (_token, resource) => {
          asked.push(resource);
          return { ok: false, reason: "unknown" };
        }
      },
      new URL("https://gw.example.com:8443"),
      { log: () => undefined }
    );
    await authenticate({ headers: { authorization: "Bearer hmcp_at_x" }, method: "POST" } as never, new URL(RESOURCE));
    expect(asked).toEqual(["https://gw.example.com:8443/mcp"]);
  });

  it("fingerprints a token with this process's own key: stable here, unguessable elsewhere", () => {
    const fingerprint = tokenFingerprint("hmcp_at_abc");
    expect(fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(tokenFingerprint("hmcp_at_abc")).toBe(fingerprint);
    expect(tokenFingerprint("hmcp_at_abd")).not.toBe(fingerprint);
    // Not the start of the plain SHA-256, which anyone holding the token or the store's hash could match.
    expect(fingerprint).not.toBe(createHash("sha256").update("hmcp_at_abc").digest("hex").slice(0, 8));
  });
});
