import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { SignJWT, exportSPKI, generateKeyPair, type CryptoKey } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HttpError, parsePolicy, readAuditLog } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import {
  RESERVED_ADMIN_SCOPE,
  serveHttp,
  type CallerAuthentication,
  type CallerAuthenticator,
  type ExtraRoute,
  type ServeHttpOptions,
  type ServingHttp
} from "../src/serve-http.js";
import { startMockHttpUpstream, type MockHttpUpstream } from "./fixtures/mock-http-upstream.js";

/**
 * The plug-in points on the gateway's listener: extra routes beside /mcp, and
 * an authenticator consulted before the built-in ways of telling callers
 * apart. Later work (sign-in pages, a token store) plugs in here; this file
 * checks the points themselves, and that leaving them out changes nothing.
 */

const UPSTREAM = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");
/** The policy's own admin scope, deliberately not the reserved one, so the two are tested apart. */
const POLICY_ADMIN_SCOPE = "corp:admin";
const STATIC_TOKEN = "s3cret-token-value";
const ISSUER = "https://issuer.test";
const AUDIENCE = "hmcp-gateway";
const GENERIC_500 = { error: { code: "internal", message: "the gateway failed to handle this request" } };
const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
});

let dir: string;
let gateway: Gateway | undefined;
let serving: ServingHttp | undefined;
let httpUpstream: MockHttpUpstream | undefined;
const clients: Client[] = [];

async function boot(extraPolicy: Record<string, unknown> = {}): Promise<void> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "extensions",
      policy: { version: 1 },
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") },
      ...extraPolicy
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();
}

/**
 * A policy that verifies tenants itself (the JWT path), optionally with an
 * admin surface. Returns the key that signs tokens it accepts.
 */
async function bootVerified(options: { admin?: boolean } = {}): Promise<CryptoKey> {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  await boot({
    tenant: {
      field: "org_id",
      source: {
        kind: "jwt-verified",
        claim: "org_id",
        public_key: await exportSPKI(publicKey as never),
        issuer: ISSUER,
        audience: AUDIENCE
      },
      inject: []
    },
    ...(options.admin ? { admin: { scope: POLICY_ADMIN_SCOPE } } : {})
  });
  return privateKey;
}

function jwt(key: CryptoKey, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key as never);
}

/** A gateway whose one upstream is HTTP and asks for the caller's credential to be passed through. */
async function bootPassthrough(passthrough: Record<string, unknown> = {}): Promise<MockHttpUpstream> {
  httpUpstream = await startMockHttpUpstream();
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "extensions",
      policy: { version: 1 },
      upstreams: [
        {
          name: "notes",
          transport: "http",
          url: httpUpstream.url,
          credential_passthrough: { enabled: true, ...passthrough }
        }
      ]
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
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

async function serve(options: Partial<ServeHttpOptions> = {}): Promise<ServingHttp> {
  serving = await serveHttp(gateway!, { port: 0, log: () => undefined, ...options });
  return serving;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-ext-"));
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  if (serving) await serving.close();
  serving = undefined;
  if (gateway) await gateway.close();
  gateway = undefined;
  if (httpUpstream) await httpUpstream.close();
  httpUpstream = undefined;
  rmSync(dir, { recursive: true, force: true });
});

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
        headers: options.headers ?? {}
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

function initialize(headers: Record<string, string> = {}): Promise<Reply> {
  return call("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: INIT
  });
}

/** A request on an open session, as the caller holding `bearer`. */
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

async function connect(bearer: string): Promise<Client> {
  const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${serving!.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } }
    })
  );
  clients.push(client);
  return client;
}

/** An authenticator that knows a few made-up tokens and nothing else. */
function tokens(table: Record<string, CallerAuthentication>): CallerAuthenticator {
  return async (req) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    return table[token] ?? { kind: "not-mine" };
  };
}

const verified = (tenant: string, actor: string, scopes: string[] = []): CallerAuthentication => ({
  kind: "authenticated",
  auth: { token: `tok-${actor}`, clientId: actor, scopes, extra: { tenant, actor } }
});

const jsonRoute = (path: string, originExempt?: boolean): ExtraRoute => ({
  path,
  originExempt,
  handle(_req, res) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ served: path }));
    return true;
  }
});

describe("with no extension options", () => {
  beforeEach(async () => {
    await boot();
    await serve();
  });

  it("answers an unknown path with the same 404", async () => {
    const reply = await call("/.well-known/oauth-protected-resource");
    expect(reply.status).toBe(404);
    expect(JSON.parse(reply.body).error.code).toBe("not-found");
  });

  it("still refuses a web origin it was not told about", async () => {
    const reply = await initialize({ origin: "https://evil.example" });
    expect(reply.status).toBe(403);
    expect(reply.body).toContain("does not accept requests from the web origin");
  });

  it("still lets a loopback caller in without a token", async () => {
    expect((await initialize()).status).toBe(200);
  });
});

describe("extra routes", () => {
  it("are served, with the same security headers as /mcp", async () => {
    await boot();
    await serve({ routes: [jsonRoute("/.well-known/oauth-protected-resource")] });

    const reply = await call("/.well-known/oauth-protected-resource");
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ served: "/.well-known/oauth-protected-resource" });
    expect(reply.headers["x-content-type-options"]).toBe("nosniff");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("sit behind the Host check", async () => {
    await boot();
    await serve({ routes: [jsonRoute("/x")] });
    const reply = await call("/x", { headers: { host: "rebound.example" } });
    expect(reply.status).toBe(403);
  });

  it("fall through to the 404 when the handler declines", async () => {
    await boot();
    await serve({ routes: [{ path: "/maybe", handle: () => false }] });
    expect((await call("/maybe")).status).toBe(404);
  });

  it("are Origin-checked unless they say they are exempt", async () => {
    await boot();
    await serve({ routes: [jsonRoute("/checked"), jsonRoute("/consent", true)] });
    const origin = { origin: "https://claude.ai" };

    expect((await call("/checked", { headers: origin })).status).toBe(403);
    const exempt = await call("/consent", { method: "POST", headers: origin });
    expect(exempt.status).toBe(200);
    // The exemption is the route's, not the origin's: /mcp still refuses it.
    expect((await initialize(origin)).status).toBe(403);
  });

  it("are not behind the static token: a route is public unless it checks", async () => {
    // Metadata pages have to be public, so the static token does not guard routes.
    await boot();
    await serve({ bearerToken: STATIC_TOKEN, routes: [jsonRoute("/public")] });
    expect((await call("/public")).status).toBe(200);
    expect((await initialize()).status).toBe(401);
  });

  it("refuse to start when they collide with the gateway's own paths or each other", async () => {
    await boot();
    for (const path of ["/mcp", "/mcp/extra", "/admin/v1", "/admin/v1/tools"]) {
      await expect(serve({ routes: [jsonRoute(path)] })).rejects.toThrow(/collides with the gateway's own/);
    }
    await expect(serve({ routes: [jsonRoute("/a"), jsonRoute("/a")] })).rejects.toThrow(/two extra routes/);
    for (const path of ["oauth/token", "/oauth/../mcp", "//other-host/x", "/a?b=c"]) {
      await expect(serve({ routes: [jsonRoute(path)] })).rejects.toThrow(/not a plain absolute path/);
    }
  });
});

describe("an authenticator", () => {
  it("hands its caller to the tool handler, so tenant and actor reach the audit log", async () => {
    await boot();
    await serve({ authenticate: tokens({ alice: verified("acme", "oauth:alice") }) });

    const client = await connect("alice");
    await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } });

    const [record] = readAuditLog(join(dir, "audit.jsonl")).filter((r) => r.tool === "notes__get_note");
    expect(record?.tenant).toBe("acme");
    expect(record?.actor).toBe("oauth:alice");
  });

  it("owns the session it opened, like a verified token does", async () => {
    await boot();
    await serve({
      authenticate: tokens({ alice: verified("acme", "oauth:alice"), bob: verified("acme", "oauth:bob") })
    });
    const opened = await initialize({ authorization: "Bearer alice" });
    expect(opened.status).toBe(200);
    const session = opened.headers["mcp-session-id"] as string;

    const ping = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const asBob = await call("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": session,
        "mcp-protocol-version": "2025-06-18",
        authorization: "Bearer bob"
      },
      body: ping
    });
    expect(asBob.status).toBe(404);
  });

  it("can refuse with 401 and its own WWW-Authenticate header", async () => {
    await boot();
    const challenge =
      'Bearer error="invalid_token", resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"';
    await serve({
      authenticate: tokens({
        expired: { kind: "refused", status: 401, message: "the access token has expired", wwwAuthenticate: challenge }
      })
    });

    const reply = await initialize({ authorization: "Bearer expired" });
    expect(reply.status).toBe(401);
    expect(reply.headers["www-authenticate"]).toBe(challenge);
    expect(JSON.parse(reply.body).error).toEqual({ code: "unauthorized", message: "the access token has expired" });
  });

  it("falls through to the static token when the credential is not its own", async () => {
    await boot();
    await serve({ bearerToken: STATIC_TOKEN, authenticate: tokens({ alice: verified("acme", "oauth:alice") }) });

    const missing = await initialize();
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe('Bearer realm="hmcp-gateway"');
    expect((await initialize({ authorization: "Bearer wrong" })).status).toBe(401);
    expect((await initialize({ authorization: `Bearer ${STATIC_TOKEN}` })).status).toBe(200);
    // And its own caller gets in without the static token.
    expect((await initialize({ authorization: "Bearer alice" })).status).toBe(200);
  });

  it("is only consulted for /mcp", async () => {
    await boot();
    let consulted = 0;
    await serve({
      routes: [jsonRoute("/public")],
      authenticate: async () => {
        consulted += 1;
        return { kind: "not-mine" };
      }
    });
    expect((await call("/public")).status).toBe(200);
    expect((await call("/nowhere")).status).toBe(404);
    expect(consulted).toBe(0);
  });

  it("must name a tenant and an actor, or the request fails rather than running unattributed", async () => {
    await boot();
    await serve({
      authenticate: async () =>
        ({ kind: "authenticated", auth: { token: "t", clientId: "c", scopes: [], extra: {} } }) as never
    });
    expect((await initialize()).status).toBe(500);
  });
});

describe("the admin scope at /mcp", () => {
  it("is refused whatever the authenticator says, when the policy names one", async () => {
    await bootVerified({ admin: true });
    await serve({
      authenticate: tokens({
        agent: verified("acme", "oauth:agent"),
        operator: verified("acme", "oauth:alice", ["mcp", POLICY_ADMIN_SCOPE])
      })
    });

    const refused = await initialize({ authorization: "Bearer operator" });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain(`carries the ${POLICY_ADMIN_SCOPE} scope`);
    // The same authenticator's ordinary caller is let in, so the refusal is the scope's.
    expect((await initialize({ authorization: "Bearer agent" })).status).toBe(200);
  });

  it("includes the reserved scope for an authenticator's callers, with or without an admin block", async () => {
    expect(RESERVED_ADMIN_SCOPE).toBe("hmcp:admin");
    for (const admin of [false, true]) {
      await bootVerified({ admin });
      await serve({
        authenticate: tokens({ operator: verified("acme", "oauth:alice", [RESERVED_ADMIN_SCOPE]) })
      });
      const refused = await initialize({ authorization: "Bearer operator" });
      expect(refused.status).toBe(403);
      expect(refused.body).toContain(`carries the ${RESERVED_ADMIN_SCOPE} scope`);
      await serving!.close();
      serving = undefined;
      await gateway!.close();
      gateway = undefined;
    }
  });

  it("is unchanged on the JWT path: only the policy's own admin scope is refused there", async () => {
    const key = await bootVerified({ admin: true });
    await serve();
    const policyAdmin = await jwt(key, { org_id: "acme", sub: "alice", scope: POLICY_ADMIN_SCOPE });
    const reserved = await jwt(key, { org_id: "acme", sub: "agent", scope: RESERVED_ADMIN_SCOPE });
    expect((await initialize({ authorization: `Bearer ${policyAdmin}` })).status).toBe(403);
    expect((await initialize({ authorization: `Bearer ${reserved}` })).status).toBe(200);
  });
});

describe("what an authenticator may name", () => {
  it("must give the tenant in normalised form, or the request fails with a generic 500", async () => {
    await boot();
    await serve({
      authenticate: tokens({
        spaced: verified(" acme", "oauth:alice"),
        separator: verified("ac\u0000me", "oauth:alice"),
        slash: verified("acme/other", "oauth:alice"),
        decomposed: verified("cafe\u0301", "oauth:alice"),
        fine: verified("acme", "oauth:alice")
      })
    });
    for (const bearer of ["spaced", "separator", "slash", "decomposed"]) {
      const reply = await initialize({ authorization: `Bearer ${bearer}` });
      expect(reply.status).toBe(500);
      expect(JSON.parse(reply.body)).toEqual(GENERIC_500);
    }
    expect((await initialize({ authorization: "Bearer fine" })).status).toBe(200);
  });

  it("has control characters in the actor flattened before it reaches the audit log", async () => {
    await boot();
    await serve({ authenticate: tokens({ alice: verified("acme", "oauth:alice\u0000\n\tadmin") }) });
    const client = await connect("alice");
    await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } });

    const [record] = readAuditLog(join(dir, "audit.jsonl")).filter((r) => r.tool === "notes__get_note");
    expect(record?.actor).toBe("oauth:alice admin");
  });

  it("cannot forge another caller's session through the owner separator", async () => {
    // Owner is tenant + "\u0000" + actor. Without flattening, actor "b\u0000c"
    // in tenant "a" would read the same as actor "c" in tenant "a\u0000b".
    // The second of those is refused outright; the first is flattened.
    await boot();
    await serve({
      authenticate: tokens({
        first: verified("a", "b c"),
        second: verified("a", "b\u0000c"),
        third: verified("a\u0000b", "c")
      })
    });
    const opened = await initialize({ authorization: "Bearer second" });
    expect(opened.status).toBe(200);
    const session = opened.headers["mcp-session-id"] as string;
    // "b\u0000c" became "b c", the same actor as "first": the same caller, so the
    // same session. What matters is that no tenant boundary is crossed.
    expect((await ping(session, "first")).status).toBe(200);
    expect((await ping(session, "third")).status).toBe(500);
  });

  it("must not be empty once flattened", async () => {
    await boot();
    await serve({ authenticate: tokens({ blank: verified("acme", " \u0000 ") }) });
    expect((await initialize({ authorization: "Bearer blank" })).status).toBe(500);
  });
});

describe("an authenticator's token and the upstream", () => {
  it("is never passed through, even to an upstream that asks for the caller's credential", async () => {
    const upstream = await bootPassthrough();
    await serve({ authenticate: tokens({ alice: verified("acme", "oauth:alice") }) });
    const client = await connect("alice");
    const before = upstream.auth.length;
    const result = await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } });

    expect((result as { isError?: boolean }).isError).toBeFalsy();
    const sent = upstream.auth.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((a) => a === undefined)).toBe(true);
    expect(JSON.stringify(upstream.seen)).not.toContain("tok-oauth:alice");
  });

  it("does not count as the caller's credential where one is required", async () => {
    const upstream = await bootPassthrough({ required: true });
    await serve({ authenticate: tokens({ alice: verified("acme", "oauth:alice") }) });
    const client = await connect("alice");
    const result = await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(JSON.stringify(upstream.seen)).not.toContain("tok-oauth:alice");
  });
});

describe("an authenticator's mistakes", () => {
  it("that throws gives a generic 500", async () => {
    await boot();
    await serve({
      authenticate: async () => {
        throw new Error("the token store is unreachable at db.internal:5432");
      }
    });
    const reply = await initialize();
    expect(reply.status).toBe(500);
    expect(JSON.parse(reply.body)).toEqual(GENERIC_500);
  });

  it("returning an unknown kind gives a 500, not a way in", async () => {
    await boot();
    await serve({ authenticate: async () => ({ kind: "allowed" }) as never });
    const reply = await initialize();
    expect(reply.status).toBe(500);
    expect(JSON.parse(reply.body)).toEqual(GENERIC_500);
  });

  it("refusing with a status other than 400, 401 or 403 gives a 500", async () => {
    await boot();
    for (const status of [200, 302, 500]) {
      await serve({
        authenticate: async () => ({ kind: "refused", status, message: "no" }) as never
      });
      const reply = await initialize();
      expect(reply.status).toBe(500);
      expect(JSON.parse(reply.body)).toEqual(GENERIC_500);
      await serving!.close();
      serving = undefined;
    }
  });

  it("refusing without a WWW-Authenticate value sends no such header", async () => {
    await boot();
    await serve({ authenticate: async () => ({ kind: "refused", status: 403, message: "not for you" }) });
    const reply = await initialize();
    expect(reply.status).toBe(403);
    expect(reply.headers["www-authenticate"]).toBeUndefined();
    expect(JSON.parse(reply.body).error).toEqual({ code: "forbidden", message: "not for you" });
  });
});

describe("when an authenticator does not recognise the caller", () => {
  it("falls through to the JWT check when the policy verifies tokens", async () => {
    const key = await bootVerified();
    await serve({ authenticate: tokens({}) });
    const missing = await initialize();
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe('Bearer realm="hmcp-gateway"');
    const good = await jwt(key, { org_id: "acme", sub: "agent-1" });
    expect((await initialize({ authorization: `Bearer ${good}` })).status).toBe(200);
  });

  it("is refused with 401 on loopback when nothing else could authenticate it", async () => {
    await boot();
    await serve({ authenticate: tokens({ alice: verified("acme", "oauth:alice") }) });
    const reply = await initialize({ authorization: "Bearer someone-else" });
    expect(reply.status).toBe(401);
    expect(reply.headers["www-authenticate"]).toBe('Bearer realm="hmcp-gateway"');
    expect((await initialize()).status).toBe(401);
    expect((await initialize({ authorization: "Bearer alice" })).status).toBe(200);
  });

  it("does not make a non-loopback bind acceptable on its own", async () => {
    await boot();
    await expect(
      serve({ host: "0.0.0.0", allowedHosts: ["gw.internal"], authenticate: tokens({}) })
    ).rejects.toThrow(/HMCP_GATEWAY_TOKEN/);
  });
});

describe("a route that throws", () => {
  it("an HttpError gets that error's status and message", async () => {
    await boot();
    await serve({
      routes: [
        {
          path: "/oauth/token",
          handle() {
            throw new HttpError(413, "too-large", "the request body is too large");
          }
        }
      ]
    });
    const reply = await call("/oauth/token", { method: "POST" });
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body).error).toEqual({ code: "too-large", message: "the request body is too large" });
  });

  it("anything else gets the generic 500", async () => {
    await boot();
    await serve({
      routes: [
        {
          path: "/oauth/token",
          handle() {
            throw new Error("sqlite: database is locked at /var/lib/hmcp/tokens.sqlite");
          }
        }
      ]
    });
    const reply = await call("/oauth/token", { method: "POST" });
    expect(reply.status).toBe(500);
    expect(JSON.parse(reply.body)).toEqual(GENERIC_500);
  });
});
