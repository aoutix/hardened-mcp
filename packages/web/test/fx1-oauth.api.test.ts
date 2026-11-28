import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError, SecretStore } from "hmcp-core";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { createConsoleServer, route, type RequestContext } from "../src/http.js";
import { oauthRoutes, type OAuthRouteOptions } from "../src/routes/oauth.js";
import { OAuthFlows } from "../src/model/oauth-flows.js";
import { startMockOAuthServer, type MockOAuthServer } from "../../gateway/test/fixtures/mock-oauth-server.js";

/**
 * /oauth/start, called the way http.ts calls it: which address the sign-in
 * comes back to, a name already used by another server's sign-in, and how a
 * provider on this computer is refused or (by choice) allowed.
 */

const PORT = 7777;
let root: string;
let store: SecretStore;
let mock: MockOAuthServer;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hmcp-fx1-oauth-"));
  store = new SecretStore(join(root, "secrets.json"));
  mock = await startMockOAuthServer();
});
afterAll(async () => {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env["HMCP_OAUTH_ALLOW_LOOPBACK"];
});

function startWith(options: Partial<OAuthRouteOptions> & { flows?: OAuthFlows } = {}) {
  const routes = oauthRoutes({
    registryPath: join(root, "servers.json"),
    consolePort: PORT,
    secrets: store,
    oauthFlows: options.flows ?? new OAuthFlows(),
    ...options
  });
  const route = routes.find((r) => r.pattern.join("/") === "api/v1/oauth/start")!;
  return async (body: Record<string, unknown>, host?: string) => {
    const ctx: RequestContext = {
      method: "POST",
      path: "/api/v1/oauth/start",
      params: {},
      query: new URLSearchParams(),
      body,
      actor: "tester",
      ...(host ? { host } : {})
    };
    try {
      return { ok: true as const, json: (await route.handler(ctx)) as { authorizeUrl: string; state: string } };
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return { ok: false as const, error: err };
    }
  };
}

describe("where the sign-in comes back to", () => {
  it("is the address the browser has the console open at, the same at start and at complete", async () => {
    const flows = new OAuthFlows();
    const start = startWith({ oauthAllowLoopbackForTests: true, flows });
    const viaLocalhost = await start({ serverUrl: mock.mcpUrl, secretName: "via_localhost" }, `localhost:${PORT}`);
    expect(viaLocalhost.ok).toBe(true);
    const json = (viaLocalhost as { json: { authorizeUrl: string; state: string } }).json;
    expect(new URL(json.authorizeUrl).searchParams.get("redirect_uri")).toBe(`http://localhost:${PORT}/oauth/callback`);
    // Complete sends the same one: it is kept with the flow.
    expect(flows.get(json.state)!.redirectUri).toBe(`http://localhost:${PORT}/oauth/callback`);

    const viaIp = await start({ serverUrl: mock.mcpUrl, secretName: "via_ip" }, `127.0.0.1:${PORT}`);
    expect(new URL((viaIp as { json: { authorizeUrl: string } }).json.authorizeUrl).searchParams.get("redirect_uri")).toBe(
      `http://127.0.0.1:${PORT}/oauth/callback`
    );
  });

  it("never follows a host the console does not answer to", async () => {
    const start = startWith({ oauthAllowLoopbackForTests: true });
    for (const host of [`evil.example:${PORT}`, `localhost:${PORT + 1}`, "localhost", undefined]) {
      const r = await start({ serverUrl: mock.mcpUrl, secretName: "via_other" }, host);
      expect(r.ok).toBe(true);
      expect(new URL((r as { json: { authorizeUrl: string } }).json.authorizeUrl).searchParams.get("redirect_uri")).toBe(
        `http://127.0.0.1:${PORT}/oauth/callback`
      );
    }
  });
});

describe("the Host a route is given", () => {
  it("is the one the browser sent, once the console has checked it", async () => {
    const uiDir = join(root, "ui");
    const server = createConsoleServer({
      routes: [route("GET", "/api/v1/echo-host", (ctx) => ({ host: ctx.host ?? null }))],
      token: "fx1-token-abcdefghijklmnopqrstuvwxyz",
      uiDir,
      port: 0,
      actor: "tester"
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const call = (method: string, path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; text: string; cookies: string[] }>((done, fail) => {
        const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => done({ status: res.statusCode ?? 0, text, cookies: res.headers["set-cookie"] ?? [] }));
        });
        req.on("error", fail);
        req.end(body);
      });
    try {
      const host = `localhost:${port}`;
      const session = await call(
        "POST",
        "/api/v1/session",
        { Host: host, Origin: `http://${host}`, "Content-Type": "application/json" },
        JSON.stringify({ token: "fx1-token-abcdefghijklmnopqrstuvwxyz" })
      );
      expect(session.status).toBe(200);
      const cookie = session.cookies.map((c) => c.split(";")[0]).join("; ");
      const echoed = await call("GET", "/api/v1/echo-host", { Host: host, Cookie: cookie });
      expect(JSON.parse(echoed.text)).toEqual({ host });
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe("a name already used by another server's sign-in", () => {
  it("is refused with 409, naming the clash and suggesting another name", async () => {
    const stamp = new Date().toISOString();
    store.set("team_signin", {
      kind: "oauth",
      created_at: stamp,
      updated_at: stamp,
      server_url: "https://mcp.other.example/mcp",
      authorization_server: "https://auth.other.example",
      metadata: {
        issuer: "https://auth.other.example",
        authorization_endpoint: "https://auth.other.example/authorize",
        token_endpoint: "https://auth.other.example/token"
      },
      client: { client_id: "c", redirect_uris: [`http://127.0.0.1:${PORT}/oauth/callback`] },
      status: "signed-in"
    });
    const start = startWith({ oauthAllowLoopbackForTests: true });
    const r = await start({ serverUrl: mock.mcpUrl, secretName: "team_signin" });
    expect(r.ok).toBe(false);
    const err = (r as { error: HttpError }).error;
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/mcp\.other\.example/);
    expect(err.message).toMatch(/team_signin_2/);
    expect(store.get("team_signin")).toMatchObject({ server_url: "https://mcp.other.example/mcp" });

    // Signing in again to the same server under its own name is fine.
    store.set("mock_signin", { ...(store.get("team_signin") as object), server_url: mock.mcpUrl } as never);
    const again = await start({ serverUrl: mock.mcpUrl, secretName: "mock_signin" });
    expect(again.ok).toBe(true);
  });
});

describe("a sign-in provider on this computer", () => {
  it("is refused by default, in words a person can act on", async () => {
    const start = startWith();
    const r = await start({ serverUrl: mock.mcpUrl, secretName: "local_default" });
    expect(r.ok).toBe(false);
    const message = (r as { error: HttpError }).error.message;
    expect(message).not.toMatch(/egress\./);
    expect(message).toMatch(/http:\/\//);
    expect(message).toMatch(/HMCP_OAUTH_ALLOW_LOOPBACK=1/);
  });

  it("is allowed with HMCP_OAUTH_ALLOW_LOOPBACK=1", async () => {
    process.env["HMCP_OAUTH_ALLOW_LOOPBACK"] = "1";
    const start = startWith();
    const r = await start({ serverUrl: mock.mcpUrl, secretName: "local_allowed" });
    expect(r.ok).toBe(true);
  });

  it("is still refused for other private addresses with HMCP_OAUTH_ALLOW_LOOPBACK=1", async () => {
    process.env["HMCP_OAUTH_ALLOW_LOOPBACK"] = "1";
    const start = startWith();
    for (const serverUrl of ["http://10.0.0.1/mcp", "https://192.168.1.5/mcp", "http://169.254.169.254/latest"]) {
      const r = await start({ serverUrl, secretName: "private_one" });
      expect(r.ok).toBe(false);
      expect((r as { error: HttpError }).error.message).not.toMatch(/egress\./);
    }
  });
});

/*
 * R2 P3: a provider whose details point inside the network is refused at
 * start, before anything is sent there or shown to the person, and the person
 * reads one plain sentence; the technical reason stays in `detail`.
 */
describe("addresses a provider's details point at", () => {
  afterEach(() => {
    mock.asMetadataPatch = {};
    mock.prmPatch = {};
  });

  for (const [field, value] of [
    ["token_endpoint", "https://10.0.0.1/token"],
    ["token_endpoint", "https://169.254.169.254/latest/meta-data/iam"],
    ["registration_endpoint", "https://172.16.0.9/register"],
    ["authorization_endpoint", "https://192.168.0.1/authorize"]
  ] as const) {
    it(`refuses ${field} at ${value} at start, even with HMCP_OAUTH_ALLOW_LOOPBACK=1`, async () => {
      process.env["HMCP_OAUTH_ALLOW_LOOPBACK"] = "1";
      mock.asMetadataPatch = { [field]: value };
      const r = await startWith()({ serverUrl: mock.mcpUrl, secretName: "hostile_one" });
      expect(r.ok).toBe(false);
      const error = (r as { error: HttpError }).error;
      expect(error.status).toBe(422);
      expect(error.message).toMatch(/private network/);
      expect(error.message).not.toMatch(/egress\.|\[|\{/);
      expect(JSON.stringify(error.detail)).toMatch(/unsafe/);
    });
  }

  it("a malformed metadata document is one plain sentence, the library's words only in detail", async () => {
    process.env["HMCP_OAUTH_ALLOW_LOOPBACK"] = "1";
    mock.asMetadataPatch = { authorization_endpoint: "javascript:alert(1)" };
    const r = await startWith()({ serverUrl: mock.mcpUrl, secretName: "malformed_one" });
    expect(r.ok).toBe(false);
    const error = (r as { error: HttpError }).error;
    expect(error.message).not.toMatch(/\[|\{|"code"|custom/);
    expect(JSON.stringify(error.detail)).toMatch(/javascript/);
  });

  it("a request the console can't read is one plain sentence too", async () => {
    const r = await startWith()({ serverUrl: mock.mcpUrl, secretName: "Not Valid!" });
    expect(r.ok).toBe(false);
    const error = (r as { error: HttpError }).error;
    expect(error.message).not.toMatch(/regex|Invalid|\[|\{/);
  });

  it("still signs in when every address is with the server on this computer and the opt-in is set", async () => {
    process.env["HMCP_OAUTH_ALLOW_LOOPBACK"] = "1";
    const r = await startWith()({ serverUrl: mock.mcpUrl, secretName: "fine_one" });
    expect(r.ok).toBe(true);
  });
});
