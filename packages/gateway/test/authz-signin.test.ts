import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  UnauthorizedError,
  discoverAuthorizationServerMetadata,
  refreshAuthorization,
  type OAuthClientProvider
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  OAuthStore,
  pkceS256,
  readAuditLog,
  verifyAuditLog,
  type OAuthClient,
  type OAuthStoreSettings
} from "hmcp-core";
import type { Gateway } from "../src/gateway.js";
import { openGateway } from "../src/open.js";
import { checkAuthorizationServerSetup, serveHttp, type ServingHttp } from "../src/serve-http.js";
import { authorizationServerOptions } from "../src/authz/options.js";
import { redirectUriMatcherFor } from "../src/authz/register.js";
import { gatewayAuditSink } from "../src/authz/audit.js";
import { REFUSAL_RECORDS_PER_HOUR, formTokenFor } from "../src/authz/authorize.js";
import { ConnectionsCommandError, runConnectionsCommand } from "../src/connections-cli.js";

/**
 * The sign-in a person does in a browser: GET /oauth/authorize, the consent
 * page, and the decision it posts. With the policy's authorization_server
 * block on, started the way the `serve` command starts it, over real HTTP.
 *
 * The browser is played by plain HTTP requests that carry the cookie the page
 * sets and post its form. The app is played by the MCP SDK's own client: its
 * transport finds the sign-in from a 401, registers, starts the sign-in, and
 * finishes it with the code the redirect carries.
 */

const UPSTREAM = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");
const PUBLIC = "http://localhost:7878";
const RESOURCE = `${PUBLIC}/mcp`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const FORM = "application/x-www-form-urlencoded";
/** Generous, so only the rate-limit tests meet a limit. */
const ROOMY = {
  token_per_client: { limit: 10_000, window_seconds: 60 },
  token_per_ip: { limit: 10_000, window_seconds: 60 },
  register_per_ip: { limit: 10_000, window_seconds: 60 },
  revoke_per_ip: { limit: 10_000, window_seconds: 60 },
  authorize_per_ip: { limit: 10_000, window_seconds: 60 },
  decision_per_ip: { limit: 10_000, window_seconds: 60 }
};
const WHO = { label: "Asha's laptop", tenant: "", actor: "asha@acme.test" };

let dir: string;
let configPath: string;
let clock: number;
let publicUrl: string;
let store: OAuthStore | undefined;
let gateway: Gateway | undefined;
let serving: ServingHttp | undefined;
let logs: string[];
const clients: Client[] = [];
/** Every secret a test saw: none may ever appear in a log or the audit file. */
const secrets: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-authz-signin-"));
  configPath = join(dir, "gateway.yaml");
  clock = Date.now();
  logs = [];
  secrets.length = 0;
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  if (serving) await serving.close();
  serving = undefined;
  if (gateway) await gateway.close();
  gateway = undefined;
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Writes gateway.yaml and policy.yaml with the block on, then starts it as
 * `serve` does. `trustProxy` lets a test speak for several callers with
 * `X-Forwarded-For` (the test's own connection is loopback, a believed
 * proxy); `storeSettings` reaches store limits the policy does not set.
 */
async function boot(
  url: string = PUBLIC,
  block: Record<string, unknown> = {},
  extra: { trustProxy?: boolean; storeSettings?: Partial<OAuthStoreSettings> } = {}
): Promise<void> {
  publicUrl = url;
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") },
      authorization_server: { store_path: join(dir, "oauth.sqlite"), rate_limits: ROOMY, ...block }
    })
  );
  writeFileSync(
    configPath,
    stringifyYaml({
      version: 1,
      name: "acme-tools",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
  const opened = openGateway(configPath);
  gateway = opened.gateway;
  await gateway.connectUpstreams();
  const as = opened.policy.authorization_server!;
  checkAuthorizationServerSetup(gateway, { publicUrl: url });
  store = extra.storeSettings
    ? new OAuthStore(as.store_path, {
        redirectUriMatcher: redirectUriMatcherFor(as),
        now: () => clock,
        settings: { max_open_sign_ins_per_key: as.max_open_sign_ins_per_ip, ...extra.storeSettings }
      })
    : OAuthStore.fromConfig(as, { cwd: opened.base, redirectUriMatcher: redirectUriMatcherFor(as), now: () => clock });
  const log = (line: string) => logs.push(line);
  serving = await serveHttp(gateway, {
    port: 0,
    publicUrl: url,
    log,
    ...authorizationServerOptions(as, url, store, {
      resourceName: opened.config.name,
      log,
      now: () => clock,
      audit: gatewayAuditSink(gateway),
      trustProxy: extra.trustProxy === true
    })
  });
}

interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

function call(
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: serving!.port,
        path,
        method: options.method ?? "GET",
        headers: { host: new URL(publicUrl).host, ...options.headers }
      },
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

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
});

async function mcpStatus(token: string): Promise<number> {
  const reply = await call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    },
    body: INIT
  });
  return reply.status;
}

function registerApp(metadata: Record<string, unknown> = { client_name: "Claude" }, redirects = [REDIRECT]): OAuthClient {
  const result = store!.registerClient({ kind: "dcr", metadata, redirect_uris: redirects, auth_method: "none" });
  if (!result.ok) throw new Error(result.reason);
  return result.client;
}

/** An authorization request as an app makes it, with whatever is overridden (undefined drops one). */
function authorizePath(clientId: string, overrides: Record<string, string | undefined> = {}): string {
  const params: Record<string, string | undefined> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: pkceS256(randomBytes(32).toString("base64url")),
    code_challenge_method: "S256",
    state: "state-123",
    scope: "mcp",
    resource: `${publicUrl}/mcp`,
    ...overrides
  };
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) query.append(k, v);
  return `/oauth/authorize?${query.toString()}`;
}

/** A browser: the cookie the page set, and the page's hidden fields. */
interface Browser {
  cookie?: string;
  tx?: string;
  formToken?: string;
}

function cookieFrom(reply: Reply): string | undefined {
  const raw = reply.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first?.split(";")[0];
}

/** Opens the page the way a browser does, keeping the cookie and reading the form. */
async function openPage(path: string, browser: Browser = {}): Promise<{ reply: Reply; browser: Browser }> {
  const reply = await call(path, browser.cookie ? { headers: { cookie: browser.cookie } } : {});
  const cookie = cookieFrom(reply);
  if (cookie) browser.cookie = cookie;
  const tx = /name="tx" value="([^"]+)"/.exec(reply.body)?.[1];
  const token = /name="form_token" value="([^"]+)"/.exec(reply.body)?.[1];
  if (tx) browser.tx = tx;
  if (token) browser.formToken = token;
  return { reply, browser };
}

/** Posts the page's form, as the browser would from the page itself. */
function decide(
  browser: Browser,
  fields: Record<string, string>,
  headers: Record<string, string> = {}
): Promise<Reply> {
  const body = new URLSearchParams({
    tx: browser.tx ?? "",
    form_token: browser.formToken ?? "",
    ...fields
  }).toString();
  return call("/oauth/authorize/decision", {
    method: "POST",
    headers: {
      "content-type": FORM,
      origin: publicUrl,
      ...(browser.cookie ? { cookie: browser.cookie } : {}),
      ...headers
    },
    body
  });
}

function location(reply: Reply): URL {
  const raw = reply.headers["location"];
  if (typeof raw !== "string") throw new Error(`no redirect (status ${reply.status}): ${reply.body.slice(0, 300)}`);
  return new URL(raw);
}

/** Asserts this is a page, not a redirect, and returns its text. */
function expectPage(reply: Reply, status: number): string {
  expect(reply.status).toBe(status);
  expect(reply.headers["location"]).toBeUndefined();
  expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
  return reply.body;
}

/** Asserts this is an error redirect back to the app, with iss, and returns its parameters. */
function expectErrorRedirect(reply: Reply, error: string, state: string | null = "state-123"): URLSearchParams {
  expect(reply.status).toBe(302);
  const to = location(reply);
  expect(`${to.origin}${to.pathname}`).toBe(REDIRECT);
  expect(to.searchParams.get("error")).toBe(error);
  expect(to.searchParams.get("error_description")).toMatch(/\w/);
  expect(to.searchParams.get("iss")).toBe(publicUrl);
  expect(to.searchParams.get("state")).toBe(state);
  expect(to.searchParams.has("code")).toBe(false);
  return to.searchParams;
}

function everythingWritten(): string {
  let audit = "";
  try {
    audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
  } catch {
    /* no records yet */
  }
  return `${logs.join("\n")}\n${audit}`;
}

function audit() {
  return readAuditLog(join(dir, "audit.jsonl"));
}

/** An app as the MCP SDK sees one: it registers itself and keeps what it is given. */
class TestApp implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier: string | undefined;
  authorizationUrl: URL | undefined;
  readonly stateValue = `st-${randomBytes(8).toString("hex")}`;

  get redirectUrl(): string {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [REDIRECT],
      client_name: "Claude",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"]
    };
  }
  state(): string {
    return this.stateValue;
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.info = info;
  }
  tokens(): OAuthTokens | undefined {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens): void {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    return this.verifier!;
  }
}

function localFetch(): typeof fetch {
  const local = `http://127.0.0.1:${serving!.port}`;
  return ((url: string | URL, init?: RequestInit) => fetch(String(url).replace(PUBLIC, local), init)) as typeof fetch;
}

describe("connecting an app, end to end", () => {
  it("goes from a 401 to a recorded tool call, survives a refresh, and ends when the connection is revoked", async () => {
    await boot();
    const fetchFn = localFetch();
    const app = new TestApp();

    // 1. The app calls /mcp, is told to sign in, finds the sign-in, registers, and opens the page.
    const first = new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: app, fetch: fetchFn });
    await expect(new Client({ name: "claude-ai", version: "1" }, { capabilities: {} }).connect(first)).rejects.toBeInstanceOf(
      UnauthorizedError
    );
    expect(app.info?.client_id).toBeTruthy();
    if (app.info && "client_secret" in app.info && app.info.client_secret) secrets.push(app.info.client_secret);
    const asked = app.authorizationUrl!;
    expect(`${asked.origin}${asked.pathname}`).toBe(`${PUBLIC}/oauth/authorize`);
    expect(asked.searchParams.get("client_id")).toBe(app.info!.client_id);
    expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
    expect(asked.searchParams.get("resource")).toBe(RESOURCE);
    expect(asked.searchParams.get("state")).toBe(app.stateValue);

    // 2. The person's browser opens it.
    const { reply: pageReply, browser } = await openPage(`${asked.pathname}${asked.search}`);
    const html = expectPage(pageReply, 200);
    expect(html).toContain("After you allow it, you'll be sent back to <strong>claude.ai</strong>");
    expect(html).toContain("It calls itself “<bdi>Claude</bdi>”. The app chose that name itself; nobody has checked it.");
    expect(html).toContain("It can use the tools this toolbox's rules allow. Every call it makes is recorded.");
    expect(html).toContain("Toolbox: acme-tools");
    expect(browser.cookie).toMatch(/^hmcp_tx=[A-Za-z0-9_-]{43}$/);
    secrets.push(browser.cookie!.slice("hmcp_tx=".length));

    // 3. The operator makes a code for Asha, with the CLI.
    const printed: string[] = [];
    const made = runConnectionsCommand({
      config: configPath,
      action: "code",
      label: "Asha's laptop",
      actor: "asha@acme.test",
      publicUrl: PUBLIC,
      write: (line) => printed.push(line)
    }).code!;
    secrets.push(made.code);
    expect(printed.join("\n")).toContain(`    ${made.code}`);
    expect(printed.join("\n")).toContain(`    ${RESOURCE}`);

    // 4. She types it and chooses Allow: back to the app with the code, the state and iss.
    const allowed = await decide(browser, { decision: "allow", connect_code: made.code.toLowerCase() });
    expect(allowed.status).toBe(303);
    const back = location(allowed);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe(app.stateValue);
    expect(back.searchParams.get("iss")).toBe(PUBLIC);
    const code = back.searchParams.get("code")!;
    expect(code).toMatch(/^hmcp_ac_/);
    secrets.push(code);
    expect(allowed.headers["set-cookie"]).toEqual(["hmcp_tx=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict"]);

    // 5. The app finishes the sign-in, and its calls are recorded as Asha's.
    await first.finishAuth(code);
    const tokens = app.saved!;
    secrets.push(tokens.access_token, tokens.refresh_token!);
    const client = new Client({ name: "claude-ai", version: "1" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: app, fetch: fetchFn }));
    clients.push(client);
    const result = await client.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    expect(result.isError).toBeFalsy();

    const connection = store!.listConnections()[0]!;
    const records = audit();
    const call = records.find((r) => r.tool === "notes__get_note")!;
    expect(call.actor).toBe("oauth:asha@acme.test");
    expect(call.via).toEqual({ connection: connection.id, client_id: app.info!.client_id, label: "Asha's laptop" });
    const signedIn = records.find((r) => r.rule_id === "oauth.signin.allowed")!;
    expect(signedIn).toMatchObject({ actor: "oauth:asha@acme.test", tool: "oauth/authorize", decision: "allow" });
    expect(records.some((r) => r.rule_id === "oauth.connect_code.issued")).toBe(true);
    expect(records.some((r) => r.rule_id === "oauth.token.issued")).toBe(true);

    // 6. A refresh, with the SDK's own function.
    const metadata = await discoverAuthorizationServerMetadata(PUBLIC, { fetchFn });
    expect(metadata?.["authorization_response_iss_parameter_supported"]).toBe(true);
    const renewed = await refreshAuthorization(PUBLIC, {
      metadata,
      clientInformation: app.info!,
      refreshToken: tokens.refresh_token!,
      resource: new URL(RESOURCE),
      fetchFn
    });
    secrets.push(renewed.access_token, renewed.refresh_token!);
    expect(await mcpStatus(renewed.access_token)).toBe(200);

    // 7. The operator revokes the connection with the CLI: /mcp refuses its tokens.
    const listed = runConnectionsCommand({ config: configPath, action: "list", write: () => undefined }).connections!;
    expect(listed.map((c) => c.id)).toEqual([connection.id]);
    expect(runConnectionsCommand({ config: configPath, action: "revoke", id: connection.id, write: () => undefined }).revoked).toBe(1);
    expect(await mcpStatus(renewed.access_token)).toBe(401);
    expect(audit().some((r) => r.rule_id === "oauth.connection.revoked")).toBe(true);

    expect(verifyAuditLog(join(dir, "audit.jsonl")).ok).toBe(true);
    const written = everythingWritten();
    for (const secret of secrets) expect(written).not.toContain(secret);
  }, 30_000);
});

describe("errors before the redirect address is known are pages, never redirects", () => {
  it("covers a missing, unknown, or doubled app, and a missing or unregistered redirect address", async () => {
    await boot();
    const app = registerApp();
    const cases: [string, RegExp][] = [
      [authorizePath(app.client_id, { client_id: undefined }), /This sign-in link is broken/],
      [authorizePath("no-such-app"), /This toolbox does not know that app/],
      [`${authorizePath(app.client_id)}&client_id=${app.client_id}`, /This sign-in link is broken/],
      [authorizePath(app.client_id, { redirect_uri: undefined }), /This sign-in link is broken/],
      [authorizePath(app.client_id, { redirect_uri: "https://evil.example/callback" }), /This sign-in was stopped/],
      [`${authorizePath(app.client_id)}&redirect_uri=${encodeURIComponent(REDIRECT)}`, /This sign-in link is broken/],
      // Even with everything else wrong too: the app is checked first.
      [authorizePath("no-such-app", { response_type: "token", code_challenge: undefined }), /does not know that app/]
    ];
    for (const [path, message] of cases) {
      const reply = await call(path);
      expect(expectPage(reply, 400)).toMatch(message);
      expect(reply.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("says an app named by a web address is not supported yet", async () => {
    await boot();
    const reply = await call(authorizePath("https://claude.ai/oauth/client-metadata.json"));
    expect(expectPage(reply, 400)).toContain(
      "This app identifies itself by a web address, which this version of the toolbox doesn&#39;t support yet."
    );
    // And the discovery document does not offer it.
    const doc = JSON.parse((await call("/.well-known/oauth-authorization-server")).body) as Record<string, unknown>;
    expect(doc).not.toHaveProperty("client_id_metadata_document_supported");
  });

  it("stops at an address the app registered but the policy no longer allows", async () => {
    await boot();
    const app = registerApp({ client_name: "Old" }, ["https://old.example.com/callback"]);
    const reply = await call(authorizePath(app.client_id, { redirect_uri: "https://old.example.com/callback" }));
    expect(expectPage(reply, 400)).toMatch(/This sign-in was stopped/);
  });

  it("answers a page even when the request carries an Origin, and to other methods", async () => {
    await boot();
    const reply = await call(authorizePath("no-such-app"), { headers: { origin: "https://evil.example" } });
    expectPage(reply, 400);
    const post = await call("/oauth/authorize", { method: "POST" });
    expectPage(post, 405);
    expect(post.headers["allow"]).toBe("GET");
    const get = await call("/oauth/authorize/decision");
    expectPage(get, 405);
    expect(get.headers["allow"]).toBe("POST");
  });

  it("accepts any port of a registered loopback address only with allow_loopback_redirects", async () => {
    await boot(PUBLIC, { allow_loopback_redirects: true });
    const app = registerApp({ client_name: "Desktop" }, ["http://127.0.0.1:5555/callback"]);
    const { reply } = await openPage(authorizePath(app.client_id, { redirect_uri: "http://127.0.0.1:6666/callback" }));
    expect(expectPage(reply, 200)).toContain("a program on this computer (<strong>127.0.0.1:6666</strong>)");
    expect(reply.headers["content-security-policy"]).toContain("form-action 'self' http://127.0.0.1:6666;");
    await serving!.close();
    serving = undefined;
    await gateway!.close();
    gateway = undefined;
    store!.close();
    store = undefined;

    await boot(PUBLIC, { allow_loopback_redirects: false });
    const strict = await call(authorizePath(app.client_id, { redirect_uri: "http://127.0.0.1:6666/callback" }));
    expect(expectPage(strict, 400)).toMatch(/This sign-in was stopped/);
  });
});

describe("errors after the redirect address is known go back to the app, with iss", () => {
  it("names each problem with the right error code, and keeps the state", async () => {
    await boot();
    const app = registerApp();
    const cases: [Record<string, string | undefined>, string][] = [
      [{ response_type: undefined }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "too-short" }, "invalid_request"],
      [{ scope: "mcp admin" }, "invalid_scope"],
      [{ scope: "hmcp:admin" }, "invalid_scope"],
      [{ resource: "http://localhost:7878/other" }, "invalid_target"],
      [{ resource: "https://elsewhere.example/mcp" }, "invalid_target"]
    ];
    for (const [overrides, error] of cases) {
      const reply = await call(authorizePath(app.client_id, overrides));
      expectErrorRedirect(reply, error);
      expect(reply.headers["set-cookie"]).toBeUndefined();
    }
    expectErrorRedirect(await call(`${authorizePath(app.client_id)}&scope=mcp`), "invalid_request");
    expectErrorRedirect(await call(`${authorizePath(app.client_id)}&resource=${encodeURIComponent(RESOURCE)}`), "invalid_target");
    // A state too long to keep is not sent back.
    expectErrorRedirect(await call(authorizePath(app.client_id, { state: "x".repeat(513) })), "invalid_request", null);
  });

  it("defaults the scope to mcp, always grants mcp, and leaves out a state the app did not send", async () => {
    await boot();
    const app = registerApp();
    const { browser } = await openPage(authorizePath(app.client_id, { scope: "offline_access", state: undefined }));
    const { code } = store!.issueConnectCode(WHO);
    const back = location(await decide(browser, { decision: "allow", connect_code: code }));
    expect(back.searchParams.has("state")).toBe(false);
    expect(back.searchParams.get("iss")).toBe(PUBLIC);
    expect(store!.listConnections()[0]!.scopes).toEqual(["mcp", "offline_access"]);

    clock += 1_000; // so the newer connection lists first
    const { browser: second } = await openPage(authorizePath(app.client_id, { scope: undefined }));
    const { code: again } = store!.issueConnectCode(WHO);
    await decide(second, { decision: "allow", connect_code: again });
    expect(store!.listConnections()[0]!.scopes).toEqual(["mcp"]);
  });

  it("keeps the app's own query on its redirect address exactly as written", async () => {
    await boot(PUBLIC, { redirect_uris: ["https://app.example.com/cb?tenant=a%20b"] });
    const app = registerApp({ client_name: "Q" }, ["https://app.example.com/cb?tenant=a%20b"]);
    const reply = await call(
      authorizePath(app.client_id, { redirect_uri: "https://app.example.com/cb?tenant=a%20b", response_type: "token" })
    );
    expect(reply.headers["location"]).toMatch(/^https:\/\/app\.example\.com\/cb\?tenant=a%20b&error=unsupported_response_type&/);
  });
});

describe("the decision form", () => {
  async function opened(): Promise<Browser> {
    const app = registerApp();
    return (await openPage(authorizePath(app.client_id))).browser;
  }

  it("refuses a post from another origin, or with none, without using up a try", async () => {
    await boot();
    const browser = await opened();
    const { code } = store!.issueConnectCode(WHO);
    for (const origin of ["https://evil.example", "null", "http://localhost:7879", "http://127.0.0.1:7878"]) {
      expect(expectPage(await decide(browser, { decision: "allow", connect_code: code }, { origin }), 403)).toMatch(
        /This form was not accepted/
      );
    }
    const body = new URLSearchParams({ tx: browser.tx!, form_token: browser.formToken!, decision: "allow", connect_code: code });
    const noOrigin = await call("/oauth/authorize/decision", {
      method: "POST",
      headers: { "content-type": FORM, cookie: browser.cookie! },
      body: body.toString()
    });
    expectPage(noOrigin, 403);
    // Still open, no try used, and the code still works.
    const cookieSecret = browser.cookie!.split("=")[1]!;
    expect(store!.getAuthTx(browser.tx!, cookieSecret)).toMatchObject({ ok: true, tx: { attempts: 0 } });
    expect((await decide(browser, { decision: "allow", connect_code: code })).status).toBe(303);
  });

  it("needs the page's own cookie and form token", async () => {
    await boot();
    const browser = await opened();
    const { code } = store!.issueConnectCode(WHO);
    expect(expectPage(await decide({ ...browser, cookie: undefined }, { decision: "allow", connect_code: code }), 400)).toMatch(
      /This sign-in page has expired/
    );
    // Another sign-in's cookie (as when a second sign-in in this browser replaced it).
    const stranger = `hmcp_tx=${randomBytes(32).toString("base64url")}`;
    expect(expectPage(await decide({ ...browser, cookie: stranger }, { decision: "allow", connect_code: code }), 400)).toMatch(
      /This sign-in page has expired/
    );
    expectPage(await decide({ ...browser, cookie: "hmcp_tx=not-a-secret" }, { decision: "allow", connect_code: code }), 400);
    expectPage(
      await decide({ ...browser, cookie: `${browser.cookie!}; ${browser.cookie!}` }, { decision: "allow", connect_code: code }),
      400
    );
    // The right cookie, a form drawn for another one.
    const otherForm = formTokenFor(randomBytes(32).toString("base64url"));
    expectPage(await decide({ ...browser, formToken: otherForm }, { decision: "allow", connect_code: code }), 400);
    expectPage(await decide({ ...browser, formToken: "" }, { decision: "allow", connect_code: code }), 400);
    // None of that used up a try.
    expect(store!.getAuthTx(browser.tx!, browser.cookie!.split("=")[1]!)).toMatchObject({ ok: true, tx: { attempts: 0 } });
    expect((await decide(browser, { decision: "allow", connect_code: code })).status).toBe(303);
  });

  it("refuses a replayed decision as a page, after Allow and after Deny", async () => {
    await boot();
    const browser = await opened();
    const { code } = store!.issueConnectCode(WHO);
    expect((await decide(browser, { decision: "allow", connect_code: code })).status).toBe(303);
    const { code: another } = store!.issueConnectCode(WHO);
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: another }), 400)).toMatch(
      /This sign-in is already finished/
    );
    expectPage(await decide(browser, { decision: "deny" }), 400);
    expect(store!.listConnections()).toHaveLength(1);
  });

  it("sends Deny back as access_denied with state and iss, records it, and closes the page for good", async () => {
    await boot();
    const browser = await opened();
    const denied = await decide(browser, { decision: "deny", connect_code: "" });
    expect(denied.status).toBe(303);
    const back = location(denied);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("state-123");
    expect(back.searchParams.get("iss")).toBe(PUBLIC);
    expect(denied.headers["set-cookie"]).toEqual(["hmcp_tx=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict"]);
    const record = audit().find((r) => r.rule_id === "oauth.signin.denied")!;
    expect(record).toMatchObject({ decision: "deny", outcome: "denied", tool: "oauth/authorize" });
    // Allowing the same page afterwards does nothing.
    const { code } = store!.issueConnectCode(WHO);
    expectPage(await decide(browser, { decision: "allow", connect_code: code }), 400);
    expect(store!.listConnections()).toHaveLength(0);
  });

  it("says how many tries are left after a wrong code, then locks and sends access_denied", async () => {
    await boot();
    const browser = await opened();
    // An empty box is not a try.
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: "  " }), 400)).toContain(
      "Type the connect code first."
    );
    const { code: used } = store!.issueConnectCode(WHO);
    const other = await opened();
    expect((await decide(other, { decision: "allow", connect_code: used })).status).toBe(303);

    expect(expectPage(await decide(browser, { decision: "allow", connect_code: "ZZZZZ-ZZZZZ-ZZZ" }), 400)).toContain(
      "That code didn&#39;t work. 4 tries left."
    );
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: used }), 400)).toContain(
      "That code has already been used. Each code works once; ask for a new one. 3 tries left."
    );
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: "nope" }), 400)).toContain(
      "That doesn&#39;t look like a connect code."
    );
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: "ZZZZZ-ZZZZZ-ZZY" }), 400)).toContain(
      "1 try left."
    );
    // The page is drawn again with the same form, and the code typed is never echoed.
    const last = await decide(browser, { decision: "allow", connect_code: "ZZZZZ-ZZZZZ-ZZX" });
    expect(last.status).toBe(303);
    const back = location(last);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("state-123");
    expect(back.searchParams.get("iss")).toBe(PUBLIC);
    expect(audit().filter((r) => r.rule_id === "oauth.signin.locked")).toHaveLength(1);

    const { code: good } = store!.issueConnectCode(WHO);
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: good }), 400)).toMatch(
      /This sign-in is already finished|This sign-in page is locked/
    );
  });

  it("refuses one sign-in's id with another sign-in's cookie and form, as a page, using no tries", async () => {
    await boot();
    const a = await opened();
    const b = await opened();
    const { code } = store!.issueConnectCode(WHO);
    const mixed = await decide({ tx: a.tx, cookie: b.cookie, formToken: b.formToken }, { decision: "allow", connect_code: code });
    expect(expectPage(mixed, 400)).toMatch(/This sign-in page has expired/);
    const secretOf = (x: Browser) => x.cookie!.split("=")[1]!;
    expect(store!.getAuthTx(a.tx!, secretOf(a))).toMatchObject({ ok: true, tx: { attempts: 0 } });
    expect(store!.getAuthTx(b.tx!, secretOf(b))).toMatchObject({ ok: true, tx: { attempts: 0 } });
    // The code was not spent, and each still finishes on its own.
    expect((await decide(a, { decision: "allow", connect_code: code })).status).toBe(303);
    expect((await decide(b, { decision: "deny" })).status).toBe(303);
  });

  it("sends every redirect with Referrer-Policy: no-referrer and no-store", async () => {
    await boot();
    const browser = await opened();
    const { code } = store!.issueConnectCode(WHO);
    const allowed = await decide(browser, { decision: "allow", connect_code: code });
    expect(allowed.status).toBe(303);
    const denied = await decide(await opened(), { decision: "deny" });
    expect(denied.status).toBe(303);
    const failed = await call(authorizePath(registerApp().client_id, { response_type: "token" }));
    expect(failed.status).toBe(302);
    for (const reply of [allowed, denied, failed]) {
      expect(reply.headers["referrer-policy"]).toBe("no-referrer");
      expect(reply.headers["cache-control"]).toBe("no-store");
    }
  });

  it("does not echo a typed code back onto the page", async () => {
    await boot();
    const browser = await opened();
    const reply = await decide(browser, { decision: "allow", connect_code: "QQQQQ-QQQQQ-QQQ" });
    expect(reply.body).not.toContain("QQQQQ");
  });

  it("answers an unreadable or oversized form with a page", async () => {
    await boot();
    const browser = await opened();
    const wrongType = await call("/oauth/authorize/decision", {
      method: "POST",
      headers: { "content-type": "application/json", origin: PUBLIC, cookie: browser.cookie! },
      body: "{}"
    });
    expect(expectPage(wrongType, 400)).toMatch(/This form could not be read/);
    const huge = await call("/oauth/authorize/decision", {
      method: "POST",
      headers: { "content-type": FORM, origin: PUBLIC, cookie: browser.cookie! },
      body: `connect_code=${"A".repeat(20_000)}`
    });
    expectPage(huge, 413);
    expectPage(await decide(browser, { decision: "maybe" }), 400);
    expectPage(await decide(browser, { decision: "allow", tx: "x" }, {}), 400);
  });
});

describe("what the page shows, and the headers it is sent with", () => {
  it("escapes what an app and a request chose, loads nothing, and cannot be framed", async () => {
    await boot();
    const app = registerApp({
      client_name: `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`,
      logo_uri: "https://cdn.example.com/logo.png"
    });
    const { reply } = await openPage(
      authorizePath(app.client_id, { state: `"><script>alert(3)</script>` })
    );
    const html = expectPage(reply, 200);
    // No element an app's name could have opened; the words survive only as escaped text.
    expect(html).not.toMatch(/<script|<img/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&quot;&#39;&amp;");
    expect(html).not.toContain("cdn.example.com");
    expect(html).not.toContain("alert(3)");

    const nonce = /<style nonce="([^"]+)">/.exec(html)![1]!;
    expect(reply.headers["content-security-policy"]).toBe(
      `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' https://claude.ai; frame-ancestors 'none'; base-uri 'none'`
    );
    expect(reply.headers["x-frame-options"]).toBe("DENY");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["referrer-policy"]).toBe("same-origin");
    expect(reply.headers["x-content-type-options"]).toBe("nosniff");
    expect(reply.headers["set-cookie"]).toEqual([expect.stringMatching(/^hmcp_tx=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/; HttpOnly; SameSite=Strict$/)]);

    // A fresh nonce each time.
    const again = (await openPage(authorizePath(app.client_id))).reply;
    expect(/<style nonce="([^"]+)">/.exec(again.body)![1]).not.toBe(nonce);
  });

  it("sends error pages with the same protections and no form", async () => {
    await boot();
    const reply = await call(authorizePath("no-such-app"));
    expectPage(reply, 400);
    expect(reply.headers["content-security-policy"]).toMatch(
      /^default-src 'none'; style-src 'nonce-[^']+'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'$/
    );
    expect(reply.headers["x-frame-options"]).toBe("DENY");
    expect(reply.headers["referrer-policy"]).toBe("no-referrer");
    expect(reply.body).not.toContain("<form");
  });

  it("uses a __Host- cookie marked Secure behind https, and reads it back", async () => {
    const GW = "https://gw.example.com";
    await boot(GW);
    const app = registerApp();
    const { reply, browser } = await openPage(authorizePath(app.client_id));
    expect(reply.headers["set-cookie"]).toEqual([
      expect.stringMatching(/^__Host-hmcp_tx=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/; HttpOnly; SameSite=Strict; Secure$/)
    ]);
    const { code } = store!.issueConnectCode(WHO);
    const allowed = await decide(browser, { decision: "allow", connect_code: code });
    expect(allowed.status).toBe(303);
    expect(location(allowed).searchParams.get("iss")).toBe(GW);
    expect(allowed.headers["set-cookie"]).toEqual(["__Host-hmcp_tx=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict; Secure"]);
    // The plain-http name is not read behind https.
    const second = (await openPage(authorizePath(app.client_id))).browser;
    const plain = `hmcp_tx=${second.cookie!.split("=")[1]}`;
    expectPage(await decide({ ...second, cookie: plain }, { decision: "deny" }), 400);
  });
});

describe("the rate limits and caps on the sign-in page", () => {
  const from = (address: string) => ({ "x-forwarded-for": address });

  it("limits opening the page and posting the form per address, each on its own, as a page with Retry-After", async () => {
    await boot(PUBLIC, {
      rate_limits: {
        ...ROOMY,
        authorize_per_ip: { limit: 2, window_seconds: 60 },
        decision_per_ip: { limit: 3, window_seconds: 60 }
      }
    });
    const app = registerApp();
    const { browser } = await openPage(authorizePath(app.client_id));
    expect((await call(authorizePath(app.client_id))).status).toBe(200);
    const limited = await call(authorizePath(app.client_id));
    expect(expectPage(limited, 429)).toMatch(/Too many tries/);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // The form has its own allowance.
    for (let i = 0; i < 3; i++) expectPage(await decide(browser, { decision: "allow", connect_code: "" }), 400);
    expectPage(await decide(browser, { decision: "deny" }), 429);
    clock += 60_000;
    expect((await call(authorizePath(app.client_id))).status).toBe(200);
    expect((await decide(browser, { decision: "deny" })).status).toBe(303);
  });

  it("defaults to fewer page opens than form posts", async () => {
    await boot(PUBLIC, { rate_limits: {} });
    const app = registerApp();
    for (let i = 0; i < 20; i++) {
      const { browser } = await openPage(authorizePath(app.client_id));
      expect((await decide(browser, { decision: "deny" })).status).toBe(303);
    }
    expectPage(await call(authorizePath(app.client_id)), 429);
  });

  it("counts the form's limit only after the Origin check, so forged posts cannot use up a visitor's allowance", async () => {
    await boot(PUBLIC, { rate_limits: { ...ROOMY, decision_per_ip: { limit: 1, window_seconds: 60 } } });
    const browser = (await openPage(authorizePath(registerApp().client_id))).browser;
    for (let i = 0; i < 5; i++) {
      expectPage(await decide(browser, { decision: "deny" }, { origin: "https://evil.example" }), 403);
    }
    expect((await decide(browser, { decision: "deny" })).status).toBe(303);
    expectPage(await decide(browser, { decision: "deny" }), 429);
  });

  it("caps the sign-ins one address has open, sends the rest back as temporarily_unavailable, and leaves other addresses alone", async () => {
    await boot(PUBLIC, { max_open_sign_ins_per_ip: 2 }, { trustProxy: true });
    const app = registerApp();
    const opener = (address: string) => call(authorizePath(app.client_id), { headers: from(address) });
    expect((await opener("203.0.113.7")).status).toBe(200);
    const second = await opener("203.0.113.7");
    expect(second.status).toBe(200);
    const refused = await opener("203.0.113.7");
    const params = expectErrorRedirect(refused, "temporarily_unavailable");
    expect(params.get("error_description")).toMatch(/too many sign-ins are open/);
    expect(refused.headers["referrer-policy"]).toBe("no-referrer");
    // Another address, and another IPv6 /64, are not affected.
    expect((await opener("198.51.100.1")).status).toBe(200);
    expect((await opener("2001:db8:1::5")).status).toBe(200);
    // One of the full address's sign-ins finishes, and it can open one again.
    const cookie = cookieFrom(second)!;
    const tx = /name="tx" value="([^"]+)"/.exec(second.body)![1]!;
    const formToken = /name="form_token" value="([^"]+)"/.exec(second.body)![1]!;
    expect((await decide({ cookie, tx, formToken }, { decision: "deny" }, from("203.0.113.7"))).status).toBe(303);
    expect((await opener("203.0.113.7")).status).toBe(200);
  });

  it("sends the overall cap on open sign-ins back as temporarily_unavailable, with iss", async () => {
    await boot(PUBLIC, {}, { trustProxy: true, storeSettings: { max_open_sign_ins: 1 } });
    const app = registerApp();
    expect((await call(authorizePath(app.client_id), { headers: from("203.0.113.7") })).status).toBe(200);
    expectErrorRedirect(await call(authorizePath(app.client_id), { headers: from("198.51.100.1") }), "temporarily_unavailable");
  });

  it("adds at most a few Deny and lockout records per address an hour, and always records a sign-in", async () => {
    await boot(PUBLIC, {}, { trustProxy: true });
    const app = registerApp();
    async function denyFrom(address: string): Promise<void> {
      const reply = await call(authorizePath(app.client_id), { headers: from(address) });
      const browser: Browser = {
        cookie: cookieFrom(reply)!,
        tx: /name="tx" value="([^"]+)"/.exec(reply.body)![1]!,
        formToken: /name="form_token" value="([^"]+)"/.exec(reply.body)![1]!
      };
      expect((await decide(browser, { decision: "deny" }, from(address))).status).toBe(303);
    }
    const denied = () => audit().filter((r) => r.rule_id === "oauth.signin.denied").length;
    for (let i = 0; i < REFUSAL_RECORDS_PER_HOUR + 3; i++) await denyFrom("203.0.113.7");
    expect(denied()).toBe(REFUSAL_RECORDS_PER_HOUR);
    expect(logs.filter((l) => /not added to the audit log/.test(l))).toHaveLength(3);
    // Another address still gets its records.
    await denyFrom("198.51.100.1");
    expect(denied()).toBe(REFUSAL_RECORDS_PER_HOUR + 1);
    // A sign-in from the address over its allowance is recorded all the same.
    const reply = await call(authorizePath(app.client_id), { headers: from("203.0.113.7") });
    const browser: Browser = {
      cookie: cookieFrom(reply)!,
      tx: /name="tx" value="([^"]+)"/.exec(reply.body)![1]!,
      formToken: /name="form_token" value="([^"]+)"/.exec(reply.body)![1]!
    };
    const { code } = store!.issueConnectCode(WHO);
    expect((await decide(browser, { decision: "allow", connect_code: code }, from("203.0.113.7"))).status).toBe(303);
    expect(audit().filter((r) => r.rule_id === "oauth.signin.allowed")).toHaveLength(1);
    // An hour later the allowance is back.
    clock += 3_600_000;
    await denyFrom("203.0.113.7");
    expect(denied()).toBe(REFUSAL_RECORDS_PER_HOUR + 2);
    expect(verifyAuditLog(join(dir, "audit.jsonl")).ok).toBe(true);
  });
});

describe("hmcp-gateway connections", () => {
  function run(options: Omit<Parameters<typeof runConnectionsCommand>[0], "config" | "write">) {
    const lines: string[] = [];
    const result = runConnectionsCommand({ config: configPath, write: (line) => lines.push(line), ...options });
    return { result, text: lines.join("\n") };
  }

  it("makes a code once, named for the person, defaulting the person to the label", async () => {
    await boot();
    const { result, text } = run({ action: "code", label: "  Team\tbot ", publicUrl: "https://gw.example.com/" });
    const made = result.code!;
    expect(made).toMatchObject({ label: "Team bot", actor: "Team bot", url: "https://gw.example.com/mcp" });
    expect(made.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{3}$/);
    expect(made.expires_at - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(text).toContain("https://gw.example.com/mcp");
    expect(text).toMatch(/It works once, and stops working at \S+ \(in about 10 minutes\)\./);

    const json = run({ action: "code", label: "Asha", actor: "asha@acme.test", json: true });
    expect(JSON.parse(json.text)).toMatchObject({ label: "Asha", actor: "asha@acme.test" });
    expect(json.text).not.toContain("url");

    // Recorded, without the code.
    const issued = audit().filter((r) => r.rule_id === "oauth.connect_code.issued");
    expect(issued).toHaveLength(2);
    expect(JSON.stringify(issued)).not.toContain(made.code);

    // Without --public-url, it says where the URL goes.
    expect(run({ action: "code", label: "x" }).text).toContain("<this gateway's public URL>/mcp");
  });

  it("refuses what it cannot do, before it opens the store", async () => {
    await boot();
    expect(() => run({ action: "code", label: "  " })).toThrow(ConnectionsCommandError);
    expect(() => run({ action: "code", label: "x".repeat(101) })).toThrow(/--label is longer than 100/);
    expect(() => run({ action: "revoke" })).toThrow(/name the connection to revoke/);
    expect(() => run({ action: "revoke", id: "conn_x", all: true })).toThrow(/not both/);
    expect(() => run({ action: "revoke", id: "conn_nope" })).toThrow(/there is no connection "conn_nope"/);
    expect(() => run({ action: "code", label: "x", publicUrl: "https://gw.example.com/path" })).toThrow(/has a path/);
  });

  it("lists and revokes connections, one or all, and records each", async () => {
    await boot();
    const app = registerApp({ client_name: "Claude" });
    for (const who of ["asha@acme.test", "ben@acme.test"]) {
      const { browser } = await openPage(authorizePath(app.client_id));
      const { code } = store!.issueConnectCode({ label: `${who}'s laptop`, tenant: "", actor: who });
      expect((await decide(browser, { decision: "allow", connect_code: code })).status).toBe(303);
    }
    const listed = run({ action: "list" });
    expect(listed.result.connections).toHaveLength(2);
    expect(listed.text).toContain(`app ${app.client_id} (calls itself "Claude")`);
    expect(listed.text).toContain("person: ben@acme.test");

    const target = listed.result.connections!.find((c) => c.actor === "ben@acme.test")!;
    expect(run({ action: "revoke", id: target.id }).result.revoked).toBe(1);
    expect(run({ action: "revoke", id: target.id }).text).toMatch(/already revoked; nothing changed/);
    expect(run({ action: "list" }).result.connections!.map((c) => c.actor)).toEqual(["asha@acme.test"]);
    expect(run({ action: "list", includeRevoked: true }).result.connections).toHaveLength(2);

    const pending = store!.issueConnectCode(WHO);
    const all = run({ action: "revoke", all: true });
    expect(all.result.revoked).toBe(1);
    expect(all.text).toContain("Revoked 1 connection.");
    expect(run({ action: "list" }).text).toBe("No live connections.");
    // An unused code stops working too. (The CLI's store runs on the real clock; catch this one up.)
    clock = Date.now() + 1_000;
    const { browser } = await openPage(authorizePath(app.client_id));
    expect(expectPage(await decide(browser, { decision: "allow", connect_code: pending.code }), 400)).toContain(
      "That code has expired."
    );

    const rules = audit().map((r) => r.rule_id);
    expect(rules.filter((r) => r === "oauth.connection.revoked")).toHaveLength(1);
    expect(rules.filter((r) => r === "oauth.connection.revoked_all")).toHaveLength(1);
  });

  it("refuses a policy without the block, and a code while it is switched off", () => {
    writeFileSync(
      join(dir, "policy.yaml"),
      stringifyYaml({ version: 1, audit: { path: join(dir, "audit.jsonl") } })
    );
    writeFileSync(
      configPath,
      stringifyYaml({
        version: 1,
        name: "x",
        policy: "./policy.yaml",
        upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
      })
    );
    expect(() => run({ action: "list" })).toThrow(/no authorization_server block/);
    writeFileSync(
      join(dir, "policy.yaml"),
      stringifyYaml({
        version: 1,
        audit: { path: join(dir, "audit.jsonl") },
        authorization_server: { enabled: false, store_path: join(dir, "oauth.sqlite") }
      })
    );
    expect(() => run({ action: "code", label: "x" })).toThrow(/authorization_server\.enabled is false/);
    expect(run({ action: "list" }).text).toBe("No live connections.");
  });
});
