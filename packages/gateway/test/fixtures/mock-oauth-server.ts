import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

/**
 * A remote MCP server behind OAuth, the way Notion or Linear run one: a
 * resource server (protected resource metadata + the MCP endpoint, which
 * wants a bearer token) and a separate authorization server (metadata,
 * dynamic client registration, an authorize page that approves by itself,
 * and a token endpoint).
 *
 * The token endpoint is strict where real providers are: PKCE S256 is
 * checked, the `resource` must name this server, codes are single use, and
 * refresh tokens rotate -- each one can be spent exactly once. That last rule
 * is what makes two gateway processes refreshing at once a real race.
 *
 * Shared by the OAuth, live-reload and console tests (workstreams B, C, E).
 */

export interface MockOAuthOptions {
  /** Advertise a registration endpoint. Default true. */
  dcr?: boolean;
  /** Serve protected resource metadata at the RFC 9728 well-known path. Default true; false leaves only the 401 header. */
  prmAtWellKnown?: boolean;
  /** Access token lifetime, seconds. Default 300. */
  accessTtlSeconds?: number;
  /** Omit refresh tokens entirely. Default false. */
  noRefreshTokens?: boolean;
  /** Scopes the resource advertises. */
  scopes?: string[];
}

export interface MockOAuthServer {
  /** The MCP endpoint (needs a bearer token). */
  readonly mcpUrl: string;
  /** The resource server's origin. */
  readonly resourceOrigin: string;
  /** The authorization server's issuer (its origin, no trailing slash). */
  readonly issuer: string;
  readonly hosts: { resource: string; auth: string };
  /** How many refresh_token grants succeeded. */
  readonly refreshes: number;
  /** How many refresh_token grants were refused. */
  readonly refreshRefusals: number;
  /** Every token request's form fields, in order (for asserting what was sent). */
  readonly tokenRequests: Record<string, string>[];
  /** Authorization headers that reached the MCP endpoint. */
  readonly mcpAuth: (string | undefined)[];
  /** Registered clients by id. */
  readonly clients: Map<string, { redirect_uris: string[]; token_endpoint_auth_method: string; client_secret?: string; client_name?: string }>;
  /** Refresh tokens that can still be spent. */
  readonly liveRefreshTokens: ReadonlySet<string>;
  /** Access token lifetime for tokens issued from now on. */
  accessTtlSeconds: number;
  /** Answer the next authorize with error=access_denied (the person pressed Cancel). */
  denyNext: boolean;
  /** Turn dynamic registration on/off at runtime. */
  dcr: boolean;
  /**
   * Fields laid over the authorization server's metadata document, and over
   * the protected resource metadata, for a provider whose details point
   * somewhere they must not ({ token_endpoint: "https://10.0.0.1/token" }).
   * Cleared by setting {} again.
   */
  asMetadataPatch: Record<string, unknown>;
  prmPatch: Record<string, unknown>;
  /** Withdraw every token: refreshes give invalid_grant, the MCP endpoint gives 401. */
  revoke(): void;
  /** Make every issued access token expired now (refresh tokens untouched). */
  expireAccessTokens(): void;
  close(): Promise<void>;
}

const b64url = (buf: Buffer) => buf.toString("base64url");
const token = (prefix: string) => `${prefix}_${b64url(randomBytes(18))}`;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

export async function startMockOAuthServer(options: MockOAuthOptions = {}): Promise<MockOAuthServer> {
  const rs = createServer();
  const as = createServer();
  const rsPort = await listen(rs);
  const asPort = await listen(as);
  const resourceOrigin = `http://127.0.0.1:${rsPort}`;
  const issuer = `http://127.0.0.1:${asPort}`;
  const mcpUrl = `${resourceOrigin}/mcp`;
  const scopes = options.scopes ?? ["notes.read"];

  const state = {
    dcr: options.dcr ?? true,
    denyNext: false,
    accessTtlSeconds: options.accessTtlSeconds ?? 300,
    refreshes: 0,
    refreshRefusals: 0,
    asMetadataPatch: {} as Record<string, unknown>,
    prmPatch: {} as Record<string, unknown>
  };
  const clients = new Map<string, { redirect_uris: string[]; token_endpoint_auth_method: string; client_secret?: string; client_name?: string }>();
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; resource: string | null }>();
  const access = new Map<string, number>(); // token -> expires at (ms)
  const refresh = new Set<string>();
  const tokenRequests: Record<string, string>[] = [];
  const mcpAuth: (string | undefined)[] = [];

  const issue = (res: ServerResponse) => {
    const a = token("at");
    access.set(a, Date.now() + state.accessTtlSeconds * 1000);
    const body: Record<string, unknown> = { access_token: a, token_type: "Bearer", expires_in: state.accessTtlSeconds, scope: scopes.join(" ") };
    if (!options.noRefreshTokens) {
      const r = token("rt");
      refresh.add(r);
      body["refresh_token"] = r;
    }
    json(res, 200, body);
  };

  /* --------------------------------------------------- authorization server */
  as.on("request", (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", issuer);
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          ...(state.dcr ? { registration_endpoint: `${issuer}/register` } : {}),
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
          scopes_supported: scopes,
          ...state.asMetadataPatch
        });
      }
      if (req.method === "POST" && url.pathname === "/register" && state.dcr) {
        const body = JSON.parse(await readText(req)) as Record<string, unknown>;
        const redirects = body["redirect_uris"];
        if (!Array.isArray(redirects) || redirects.length === 0) {
          return json(res, 400, { error: "invalid_redirect_uri" });
        }
        const id = `client_${b64url(randomBytes(8))}`;
        const method = typeof body["token_endpoint_auth_method"] === "string" ? (body["token_endpoint_auth_method"] as string) : "none";
        const secret = method === "none" ? undefined : token("cs");
        clients.set(id, {
          redirect_uris: redirects as string[],
          token_endpoint_auth_method: method,
          ...(secret ? { client_secret: secret } : {}),
          ...(typeof body["client_name"] === "string" ? { client_name: body["client_name"] as string } : {})
        });
        return json(res, 201, {
          ...body,
          client_id: id,
          ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
          client_id_issued_at: Math.floor(Date.now() / 1000)
        });
      }
      if (req.method === "GET" && url.pathname === "/authorize") {
        const p = url.searchParams;
        const client = clients.get(p.get("client_id") ?? "");
        const redirectUri = p.get("redirect_uri") ?? "";
        // An unknown client or redirect is shown an error page, never redirected.
        if (!client || !client.redirect_uris.includes(redirectUri)) return json(res, 400, { error: "invalid_request" });
        const back = new URL(redirectUri);
        const st = p.get("state");
        if (st) back.searchParams.set("state", st);
        if (state.denyNext) {
          state.denyNext = false;
          back.searchParams.set("error", "access_denied");
        } else if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) {
          back.searchParams.set("error", "invalid_request");
        } else {
          const code = token("code");
          codes.set(code, {
            clientId: p.get("client_id")!,
            redirectUri,
            challenge: p.get("code_challenge")!,
            resource: p.get("resource")
          });
          back.searchParams.set("code", code);
        }
        res.writeHead(302, { location: back.href });
        return res.end();
      }
      if (req.method === "POST" && url.pathname === "/token") {
        const form = Object.fromEntries(new URLSearchParams(await readText(req)));
        tokenRequests.push(form);
        const client = clients.get(form["client_id"] ?? "");
        if (!client) return json(res, 401, { error: "invalid_client" });
        if (client.client_secret && form["client_secret"] !== client.client_secret) return json(res, 401, { error: "invalid_client" });
        if (form["resource"] !== mcpUrl) return json(res, 400, { error: "invalid_target", error_description: "resource must name the MCP server" });

        if (form["grant_type"] === "authorization_code") {
          const entry = codes.get(form["code"] ?? "");
          codes.delete(form["code"] ?? ""); // single use, even when it fails
          if (!entry || entry.clientId !== form["client_id"] || entry.redirectUri !== form["redirect_uri"]) {
            return json(res, 400, { error: "invalid_grant" });
          }
          const expected = b64url(createHash("sha256").update(form["code_verifier"] ?? "").digest());
          if (expected !== entry.challenge) return json(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          if (entry.resource !== mcpUrl) return json(res, 400, { error: "invalid_target" });
          return issue(res);
        }
        if (form["grant_type"] === "refresh_token") {
          const r = form["refresh_token"] ?? "";
          if (!refresh.has(r)) {
            state.refreshRefusals++;
            return json(res, 400, { error: "invalid_grant" });
          }
          refresh.delete(r); // rotation: spent
          state.refreshes++;
          return issue(res);
        }
        return json(res, 400, { error: "unsupported_grant_type" });
      }
      json(res, 404, { error: "not_found" });
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  /* ------------------------------------------------------- resource server */
  const prm = {
    resource: mcpUrl,
    authorization_servers: [issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"]
  };
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const build = () => {
    const server = new McpServer({ name: "mock-oauth-upstream", version: "1.0.0" });
    server.registerTool(
      "get_note",
      { description: "Fetch a note.", inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } },
      ({ id }) => ({ content: [{ type: "text" as const, text: `note ${id}` }] })
    );
    return server;
  };

  rs.on("request", (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", resourceOrigin);
      if (req.method === "GET" && url.pathname === "/prm") return json(res, 200, { ...prm, ...state.prmPatch });
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return (options.prmAtWellKnown ?? true) ? json(res, 200, { ...prm, ...state.prmPatch }) : json(res, 404, { error: "not_found" });
      }
      if (url.pathname !== "/mcp") return json(res, 404, { error: "not_found" });

      const header = req.headers["authorization"];
      mcpAuth.push(header);
      const bearer = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "";
      const expires = access.get(bearer);
      if (expires === undefined || expires < Date.now()) {
        return json(
          res,
          401,
          { error: "invalid_token" },
          { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${resourceOrigin}/prm", scope="${scopes.join(" ")}"` }
        );
      }

      const raw = req.headers["mcp-session-id"];
      const id = Array.isArray(raw) ? raw[0] : raw;
      const existing = id ? sessions.get(id) : undefined;
      if (existing) return existing.handleRequest(req, res);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid: string) => {
          sessions.set(sid, transport);
        }
      });
      await build().connect(transport);
      await transport.handleRequest(req, res);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  return {
    mcpUrl,
    resourceOrigin,
    issuer,
    hosts: { resource: `127.0.0.1:${rsPort}`, auth: `127.0.0.1:${asPort}` },
    get refreshes() {
      return state.refreshes;
    },
    get refreshRefusals() {
      return state.refreshRefusals;
    },
    tokenRequests,
    mcpAuth,
    clients,
    liveRefreshTokens: refresh,
    get accessTtlSeconds() {
      return state.accessTtlSeconds;
    },
    set accessTtlSeconds(v: number) {
      state.accessTtlSeconds = v;
    },
    get denyNext() {
      return state.denyNext;
    },
    set denyNext(v: boolean) {
      state.denyNext = v;
    },
    get dcr() {
      return state.dcr;
    },
    set dcr(v: boolean) {
      state.dcr = v;
    },
    get asMetadataPatch() {
      return state.asMetadataPatch;
    },
    set asMetadataPatch(v: Record<string, unknown>) {
      state.asMetadataPatch = v;
    },
    get prmPatch() {
      return state.prmPatch;
    },
    set prmPatch(v: Record<string, unknown>) {
      state.prmPatch = v;
    },
    revoke() {
      refresh.clear();
      access.clear();
    },
    expireAccessTokens() {
      for (const k of access.keys()) access.set(k, 0);
    },
    close: async () => {
      for (const t of sessions.values()) await t.close().catch(() => undefined);
      await Promise.all(
        [rs, as].map(
          (s) =>
            new Promise<void>((resolve) => {
              s.closeAllConnections();
              s.close(() => resolve());
            })
        )
      );
    }
  };
}
