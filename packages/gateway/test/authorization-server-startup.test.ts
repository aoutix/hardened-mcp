import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { stringify as stringifyYaml } from "yaml";
import { OAuthStore, parsePolicy, readAuditLog } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema, loadGatewayConfig } from "../src/config.js";
import {
  checkAuthorizationServerSetup,
  httpDeploymentOptions,
  serveHttp,
  type ServeHttpOptions,
  type ServingHttp
} from "../src/serve-http.js";
import { authorizationServerOptions } from "../src/authz/options.js";

/**
 * The settings for the gateway's own authorization server, and the startup
 * refusals that come with them: a setup the server could not run safely is
 * refused before it listens, one it can run starts (given the sign-in routes
 * and the authenticator, as the `serve` command passes them), and a gateway
 * without the block, or with it switched off, starts exactly as before.
 */

const here = dirname(fileURLToPath(import.meta.url));
const UPSTREAM = join(here, "fixtures", "mock-upstream.mjs");
const CLI = resolve(here, "..", "dist", "cli.js");
const TOKEN = "s3cret-token-value-long-enough";
const STDIO_UPSTREAM = { name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] };
const PASSTHROUGH_UPSTREAM = {
  name: "billing",
  transport: "http",
  url: "https://billing.example.com/mcp",
  credential_passthrough: { enabled: true }
};
const JWT_TENANT = {
  field: "org_id",
  source: {
    kind: "jwt-verified",
    claim: "org_id",
    public_key: "-----BEGIN PUBLIC KEY-----\nnot-read-before-the-refusal\n-----END PUBLIC KEY-----",
    issuer: "https://issuer.test",
    audience: "hmcp-gateway"
  }
};

let dir: string;
let gateway: Gateway | undefined;
let serving: ServingHttp | undefined;
let store: OAuthStore | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-authz-config-"));
});

afterEach(async () => {
  if (serving) await serving.close();
  serving = undefined;
  if (gateway) await gateway.close();
  gateway = undefined;
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A gateway that is never connected: serveHttp's refusals need no upstream. */
function makeGateway(extraPolicy: Record<string, unknown> = {}, upstreams: unknown[] = [STDIO_UPSTREAM]): Gateway {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({ version: 1, name: "authz-config", policy: { version: 1 }, upstreams }),
    policy: parsePolicy({
      version: 1,
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") },
      ...extraPolicy
    }),
    cwd: dir
  });
  return gateway;
}

const ON = { authorization_server: {} };
const OFF = { authorization_server: { enabled: false } };

/** Serves, collecting what serveHttp logs. */
async function serve(options: Partial<ServeHttpOptions> = {}): Promise<string[]> {
  const lines: string[] = [];
  serving = await serveHttp(gateway!, { port: 0, log: (line) => lines.push(line), ...options });
  return lines;
}

/**
 * Serves with the sign-in routes and authenticator for the gateway's own
 * block, the way the `serve` command builds them, in the test folder.
 */
async function serveSignIn(publicUrl: string, options: Partial<ServeHttpOptions> = {}): Promise<string[]> {
  const block = gateway!.authorizationServerConfig!;
  store ??= new OAuthStore(join(dir, "oauth.sqlite"));
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  serving = await serveHttp(gateway!, {
    port: 0,
    log,
    publicUrl,
    ...authorizationServerOptions(block, publicUrl, store, { log }),
    ...options
  });
  return lines;
}

/** One request with a chosen Host header; the status says whether the Host check let it through. */
function get(host: string, path = "/nothing-here", headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      { host: "127.0.0.1", port: serving!.port, path, method: "GET", headers: { host, ...headers } },
      (res) => {
        res.resume();
        res.on("end", () => resolvePromise(res.statusCode ?? 0));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
});

/** An MCP initialize addressed to `host`, as a reverse proxy would pass it on. */
function post(host: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: serving!.port,
        path: "/mcp",
        method: "POST",
        headers: {
          host,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers
        }
      },
      (res) => {
        res.resume();
        res.on("end", () => resolvePromise(res.statusCode ?? 0));
      }
    );
    req.on("error", reject);
    req.end(INIT);
  });
}

describe("reading --public-url and --trust-proxy", () => {
  it("takes the flag", () => {
    expect(httpDeploymentOptions({ publicUrl: "https://a.example.com" }, {})).toEqual({
      publicUrl: "https://a.example.com",
      trustProxy: false
    });
  });

  it("falls back to HMCP_PUBLIC_URL", () => {
    expect(httpDeploymentOptions({}, { HMCP_PUBLIC_URL: "https://env.example.com" })).toEqual({
      publicUrl: "https://env.example.com",
      trustProxy: false
    });
  });

  it("prefers the flag to the environment", () => {
    expect(
      httpDeploymentOptions({ publicUrl: "https://flag.example.com" }, { HMCP_PUBLIC_URL: "https://env.example.com" })
        .publicUrl
    ).toBe("https://flag.example.com");
  });

  it("treats an empty value as none", () => {
    expect(httpDeploymentOptions({ publicUrl: "" }, { HMCP_PUBLIC_URL: "" })).toEqual({ trustProxy: false });
  });

  it("passes --trust-proxy through, off unless given", () => {
    expect(httpDeploymentOptions({ trustProxy: true }, {}).trustProxy).toBe(true);
    expect(httpDeploymentOptions({ trustProxy: false }, {}).trustProxy).toBe(false);
  });
});

describe("starting with the authorization server on", () => {
  it("refuses with no public URL, and says where to give one", async () => {
    makeGateway(ON);
    await expect(serve()).rejects.toThrow(/no public URL was given.*--public-url https:\/\/.*HMCP_PUBLIC_URL/s);
  });

  it("refuses a public URL that is not https", async () => {
    makeGateway(ON);
    await expect(serve({ publicUrl: "http://gw.example.com" })).rejects.toThrow(
      /"http:\/\/gw\.example\.com" is not https.*give its https:\/\/ address/s
    );
  });

  const MISSING_SIGN_IN = /the policy turns on the authorization server, but serveHttp was not given/;

  for (const url of [
    "http://localhost:7878",
    "http://127.0.0.1:7878",
    "http://[::1]:7878",
    "https://gw.example.com",
    "https://gw.example.com/"
  ]) {
    it(`gets past the address checks with ${url}, and starts with the sign-in routes`, async () => {
      makeGateway(ON);
      await serveSignIn(url);
      expect(serving!.port).toBeGreaterThan(0);
      // /mcp asks for a sign-in; the discovery document is served.
      const host = new URL(url).host;
      expect(await post(host)).toBe(401);
      expect(await get(host, "/.well-known/oauth-authorization-server")).toBe(200);
    });
  }

  const extras: [string, RegExp][] = [
    ["https://gw.example.com/mcp", /has a path;/],
    ["https://gw.example.com/?x=1", /has a query;/],
    ["https://gw.example.com/#top", /has a fragment;/],
    ["https://gw.example.com?", /has a query;/],
    ["https://me:pw@gw.example.com", /has a user name or password;/],
    ["https://gw.example.com/a?b#c", /has a path and a query and a fragment;/]
  ];
  for (const [url, message] of extras) {
    it(`refuses the public URL ${url}`, async () => {
      makeGateway(ON);
      await expect(serve({ publicUrl: url })).rejects.toThrow(message);
      await expect(serve({ publicUrl: url })).rejects.toThrow(/give only the scheme, host and port, written as https:\/\/gw\.example\.com/);
    });
  }

  it("refuses when HMCP_GATEWAY_TOKEN is set", async () => {
    makeGateway(ON);
    await expect(serve({ publicUrl: "https://gw.example.com", bearerToken: TOKEN })).rejects.toThrow(
      /HMCP_GATEWAY_TOKEN is set.*Unset HMCP_GATEWAY_TOKEN, or set authorization_server\.enabled: false/s
    );
  });

  it("refuses a tenant verified from the caller's own token", async () => {
    makeGateway({ ...ON, tenant: JWT_TENANT });
    await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(
      /"jwt-verified".*Remove the tenant block.*authorization_server\.enabled: false/s
    );
  });

  it("refuses an admin block", async () => {
    makeGateway({ ...ON, admin: { scope: "corp:admin" } });
    await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(
      /"admin" block.*Remove the admin block.*authorization_server\.enabled: false/s
    );
  });

  it("refuses an upstream that passes the caller's credential on, and names it", async () => {
    makeGateway(ON, [STDIO_UPSTREAM, PASSTHROUGH_UPSTREAM]);
    await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(
      /credential_passthrough is on for billing.*Turn credential_passthrough off.*authorization_server\.enabled: false/s
    );
  });

  it("starts once every other check passes", async () => {
    makeGateway(ON);
    await serveSignIn("https://gw.example.com", { trustProxy: true });
    expect(await post("gw.example.com")).toBe(401);
  });

  it("refuses without the authenticator for /mcp, so /mcp can never check nobody", async () => {
    makeGateway(ON);
    await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(MISSING_SIGN_IN);
    await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(/its authenticator for \/mcp/);
    const store = new OAuthStore(":memory:");
    try {
      const { routes } = authorizationServerOptions(gateway!.authorizationServerConfig!, "https://gw.example.com", store, {
        log: () => undefined
      });
      await expect(serve({ publicUrl: "https://gw.example.com", routes })).rejects.toThrow(/its authenticator for \/mcp/);
    } finally {
      store.close();
    }
    expect(serving).toBeUndefined();
  });

  it("refuses without the sign-in routes, and names the ones missing", async () => {
    makeGateway(ON);
    const authenticate = async () => ({ kind: "refused" as const, status: 401 as const, message: "sign in" });
    await expect(serve({ publicUrl: "https://gw.example.com", authenticate })).rejects.toThrow(
      /its sign-in routes \(\/oauth\/authorize, \/oauth\/authorize\/decision, \/oauth\/token\)/
    );
    expect(serving).toBeUndefined();
  });

  it("listens beyond loopback with the sign-in as its authentication, without HMCP_GATEWAY_TOKEN", async () => {
    makeGateway(ON);
    await serveSignIn("https://gw.example.com", { host: "0.0.0.0" });
    expect(await post("gw.example.com")).toBe(401);
  });

  it("refuses a plain-http public URL with a bind other machines can reach, before opening anything", async () => {
    makeGateway(ON);
    const message =
      /the public URL http:\/\/localhost:7878 is plain http, which is accepted only on this machine, but the gateway would listen on 0\.0\.0\.0.*Listen on 127\.0\.0\.1/s;
    expect(() => checkAuthorizationServerSetup(gateway!, { publicUrl: "http://localhost:7878", host: "0.0.0.0" })).toThrow(message);
    await expect(serveSignIn("http://localhost:7878", { host: "0.0.0.0" })).rejects.toThrow(message);
    await expect(serveSignIn("http://127.0.0.1:7878", { host: "192.168.1.20" })).rejects.toThrow(/plain http/);
    expect(serving).toBeUndefined();
    // Loopback binds are fine.
    for (const host of ["127.0.0.1", "localhost"]) {
      await serveSignIn("http://localhost:7878", { host });
      await serving!.close();
      serving = undefined;
    }
  });

  for (const source of [
    { kind: "env", name: "TENANT" },
    { kind: "header", name: "x-tenant" },
    { kind: "static", value: "acme" }
  ]) {
    it(`refuses a tenant of kind ${source.kind}, saying to remove the block rather than to use jwt-verified`, async () => {
      makeGateway({ ...ON, tenant: { field: "org_id", required: false, source } });
      const attempt = serve({ publicUrl: "https://gw.example.com" });
      await expect(attempt).rejects.toThrow(
        new RegExp(`tenant\\.source\\.kind "${source.kind}".*Remove the tenant block.*authorization_server\\.enabled: false`, "s")
      );
      await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.not.toThrow(/use kind "jwt-verified"/);
    });
  }

  it("runs the other refusals first, so each still says what is wrong", async () => {
    makeGateway({ ...ON, admin: { scope: "corp:admin" } });
    await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(/"admin" block/);
  });
});

describe("--trust-proxy without the authorization server", () => {
  it("is accepted and changes nothing", async () => {
    makeGateway();
    await serve({ trustProxy: true });
    expect(await get("localhost")).toBe(404);
  });
});

describe("starting without it", () => {
  for (const [label, block] of [
    ["the block absent", {}],
    ["the block switched off", OFF]
  ] as const) {
    describe(`with ${label}`, () => {
      it("starts with everything the authorization server would refuse, and authenticates as before", async () => {
        makeGateway(block, [STDIO_UPSTREAM, PASSTHROUGH_UPSTREAM]);
        const lines = await serve({ bearerToken: TOKEN });
        expect(lines.join("\n")).not.toMatch(/authorization_server/);
        // The static token is still required, which is today's behaviour.
        expect(await get("127.0.0.1", "/mcp")).toBe(401);
      });

      it("starts with an admin block and a verified tenant, as before", async () => {
        makeGateway({ ...block, tenant: JWT_TENANT, admin: { scope: "corp:admin" } });
        await serve();
        expect(await get("127.0.0.1", "/mcp")).toBe(401);
      });

      it("refuses what it refused before, in the same words", async () => {
        makeGateway(block);
        await expect(serve({ host: "0.0.0.0" })).rejects.toThrow(/refusing to listen on 0\.0\.0\.0.*HMCP_GATEWAY_TOKEN/s);
      });

      it("answers only the default hosts when no public URL is given", async () => {
        makeGateway(block);
        await serve();
        expect(await get("localhost")).toBe(404);
        expect(await get("gw.example.com")).toBe(403);
      });
    });
  }
});

describe("a public URL with nothing authenticating /mcp", () => {
  /*
   * The reviewer's case: bound to loopback with no token, and a reverse
   * proxy on the same machine passing the public Host through. Answering to
   * that Host would hand every tool to the internet.
   */
  for (const [label, block] of [
    ["without the block", {}],
    ["with the block off", OFF]
  ] as const) {
    it(`is refused at startup ${label}`, async () => {
      makeGateway(block);
      await expect(serve({ publicUrl: "https://gw.example.com" })).rejects.toThrow(
        /refusing to answer to https:\/\/gw\.example\.com with no way to authenticate callers.*HMCP_GATEWAY_TOKEN.*jwt-verified.*leave out the public URL/s
      );
      expect(serving).toBeUndefined();
    });
  }

  it("is allowed with the static token, and an unauthenticated initialize for that host gets 401", async () => {
    makeGateway();
    await serve({ publicUrl: "https://gw.example.com", bearerToken: TOKEN });
    expect(await post("gw.example.com")).toBe(401);
    expect(await post("gw.example.com", { authorization: `Bearer ${TOKEN}` })).toBe(200);
  });

  it("is allowed with a verified tenant", async () => {
    makeGateway({ tenant: JWT_TENANT });
    await serve({ publicUrl: "https://gw.example.com" });
    expect(await post("gw.example.com")).toBe(401);
  });

  it("is allowed with an authenticate option", async () => {
    makeGateway();
    await serve({
      publicUrl: "https://gw.example.com",
      authenticate: async () => ({ kind: "refused", status: 401, message: "sign in first" })
    });
    expect(await post("gw.example.com")).toBe(401);
  });

  it("is allowed when the public URL is this machine", async () => {
    makeGateway();
    await serve({ publicUrl: "http://localhost:7878" });
    expect(await get("localhost")).toBe(404);
  });
});

describe("how the public URL must be written", () => {
  // Without the block: the address feeds the Host allowlist either way.
  const refused: [string, RegExp][] = [
    ["https://x.com\\@evil.com", /has a path; .*written as https:\/\/x\.com$/],
    ["https://@gw.example.com", /has a user name or password; .*written as https:\/\/gw\.example\.com$/],
    ["https://@gw", /has a user name or password; .*written as https:\/\/gw$/],
    ["HTTP://LOCALHOST", /is not written the way it will be compared; .*written as http:\/\/localhost$/],
    ["HTTPS://GW.EXAMPLE.COM", /is not written the way it will be compared; .*written as https:\/\/gw\.example\.com$/],
    ["http://0x7f000001", /written as http:\/\/127\.0\.0\.1$/],
    ["http://127.1", /written as http:\/\/127\.0\.0\.1$/],
    ["http://[0:0::1]", /written as http:\/\/\[::1\]$/],
    ["https://gw.example.com/%2e%2e", /is not written the way it will be compared; .*written as https:\/\/gw\.example\.com$/],
    ["https://gw.example.com/a/%2e%2e", /written as https:\/\/gw\.example\.com$/],
    ["https://*.example.com", /has a wildcard in its host/],
    ["https://gw.example.com ", /written as https:\/\/gw\.example\.com$/],
    ["https:gw.example.com", /written as https:\/\/gw\.example\.com$/],
    ["https://gw.example.com:443", /written as https:\/\/gw\.example\.com$/],
    ["https://gw.example.com//", /has a path; .*written as https:\/\/gw\.example\.com$/],
    ['https://gw"x.example.com', /has a host that is not a DNS name or an IP address/],
    ["https://_gw.example.com", /has a host that is not a DNS name or an IP address/],
    ["https://a$b.example.com", /has a host that is not a DNS name or an IP address/],
    ["https://a{b}.example.com", /has a host that is not a DNS name or an IP address/],
    ["https://gw..example.com", /has a host that is not a DNS name or an IP address/],
    ["https://gw.example.com.", /has a host that is not a DNS name or an IP address/]
  ];
  for (const [url, message] of refused) {
    it(`refuses ${JSON.stringify(url)}`, async () => {
      makeGateway();
      await expect(serve({ publicUrl: url, bearerToken: TOKEN })).rejects.toThrow(message);
      expect(serving).toBeUndefined();
    });
  }

  it("refuses one that is not a URL", async () => {
    makeGateway();
    await expect(serve({ publicUrl: "gw.example.com" })).rejects.toThrow(/is not an absolute http\(s\) URL/);
    await expect(serve({ publicUrl: "ftp://gw.example.com" })).rejects.toThrow(/is not an absolute http\(s\) URL/);
  });

  for (const url of [
    "https://gw.example.com",
    "https://gw.example.com/",
    "https://gw.example.com:8443",
    "https://xn--bcher-kva.example",
    "https://10.0.0.5",
    "https://[2001:db8::1]",
    "http://hmcp_gateway:7878"
  ]) {
    it(`accepts ${url}`, async () => {
      makeGateway();
      await serve({ publicUrl: url, bearerToken: TOKEN });
      expect(serving!.port).toBeGreaterThan(0);
    });
  }
});

describe("the public URL and the Host allowlist", () => {
  it("adds the public host to the default hosts, and says so", async () => {
    makeGateway();
    const lines = await serve({ publicUrl: "https://gw.example.com:8443", bearerToken: TOKEN });
    expect(lines).toContain(
      "[hmcp-gateway] also answering to host gw.example.com (from the public URL https://gw.example.com:8443)"
    );
    // 404 is "past the Host check, no such route"; 403 is the Host check refusing.
    expect(await get("gw.example.com")).toBe(404);
    expect(await get("gw.example.com:8443")).toBe(404);
    expect(await get("localhost")).toBe(404);
    expect(await get("other.example.com")).toBe(403);
  });

  it("adds it to hosts given with --allow-host, without bringing the defaults back", async () => {
    makeGateway();
    await serve({ publicUrl: "https://gw.example.com", allowedHosts: ["gw.internal"], bearerToken: TOKEN });
    expect(await get("gw.example.com")).toBe(404);
    expect(await get("gw.internal")).toBe(404);
    expect(await get("localhost")).toBe(403);
  });

  it("says nothing when the host was already answered", async () => {
    makeGateway();
    const lines = await serve({ publicUrl: "http://localhost:7878" });
    expect(lines.join("\n")).not.toMatch(/also answering/);
  });
});

describe("a gateway.yaml change that turns on credential_passthrough", () => {
  async function liveGateway(block: unknown) {
    writeFileSync(
      join(dir, "policy.yaml"),
      stringifyYaml({
        version: 1,
        authorization_server: block,
        approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
        audit: { path: join(dir, "audit.jsonl") }
      })
    );
    const configPath = join(dir, "gateway.yaml");
    const config = (upstreams: unknown[], extra: Record<string, unknown> = {}) =>
      stringifyYaml({ version: 1, name: "authz-live", policy: "./policy.yaml", upstreams, ...extra });
    writeFileSync(configPath, config([STDIO_UPSTREAM]));
    const loaded = loadGatewayConfig(configPath);
    gateway = new Gateway({ config: loaded.config, policy: loaded.policy, cwd: dir, configPath });
    const lines: string[] = [];
    await gateway.connectUpstreamsDegraded((line) => lines.push(line));
    return {
      lines,
      write: (upstreams: unknown[], extra?: Record<string, unknown>) => writeFileSync(configPath, config(upstreams, extra))
    };
  }

  /*
   * serveHttp marks the gateway once it serves sign-in. These mark it
   * themselves, exactly as serveHttp does just before it listens, so they
   * need no listener.
   */
  const REFUSED =
    /gateway\.yaml turns on credential_passthrough for billing, but this gateway serves its own sign-in \(authorization_server\), and a token from that sign-in is never passed on to a server\. The server changes in gateway\.yaml were not applied; the servers already running are unchanged\. Turn credential_passthrough off in gateway\.yaml, or set authorization_server\.enabled: false in the policy and restart the gateway\./;

  it("is not applied while the gateway serves sign-in over HTTP, and says so", async () => {
    const live = await liveGateway({ enabled: true });
    gateway!.markServingSignIn();
    live.write([STDIO_UPSTREAM, PASSTHROUGH_UPSTREAM]);
    await gateway!.reloadConfig();
    expect(gateway!.passthroughUpstreams).toEqual([]);
    expect(gateway!.upstreamStates().map((u) => u.name)).toEqual(["notes"]);
    expect(live.lines.join("\n")).toMatch(REFUSED);
    expect(gateway!.liveStateRow().refusal).toMatch(REFUSED);
  });

  it("does not stop other server changes while it is on", async () => {
    const live = await liveGateway({ enabled: true });
    gateway!.markServingSignIn();
    live.write([STDIO_UPSTREAM, { ...STDIO_UPSTREAM, name: "notes_two" }]);
    await gateway!.reloadConfig();
    expect(gateway!.upstreamStates().map((u) => u.name).sort()).toEqual(["notes", "notes_two"]);
  });

  it("is applied over stdio, where the block is ignored and there is no sign-in to protect", async () => {
    const live = await liveGateway({ enabled: true });
    // A closed local port, so applying it connects nowhere.
    live.write([STDIO_UPSTREAM, { ...PASSTHROUGH_UPSTREAM, url: "http://127.0.0.1:9/mcp" }]);
    await gateway!.reloadConfig();
    expect(gateway!.passthroughUpstreams).toEqual(["billing"]);
    expect(live.lines.join("\n")).not.toMatch(/credential_passthrough/);
    expect(gateway!.liveStateRow().refusal).toBeNull();
  });

  it("is applied when the block is off, even after serveHttp marked the gateway", async () => {
    const live = await liveGateway({ enabled: false });
    gateway!.markServingSignIn();
    live.write([STDIO_UPSTREAM, { ...PASSTHROUGH_UPSTREAM, url: "http://127.0.0.1:9/mcp" }]);
    await gateway!.reloadConfig();
    expect(gateway!.passthroughUpstreams).toEqual(["billing"]);
  });

  it("keeps a restart-only refusal from the same change, and adds its own after it", async () => {
    const live = await liveGateway({ enabled: true });
    gateway!.markServingSignIn();
    // `startup` is read once at startup: a change to it alone would be refused too.
    live.write([STDIO_UPSTREAM, PASSTHROUGH_UPSTREAM], { startup: "strict" });
    await gateway!.reloadConfig();
    const refusal = gateway!.liveStateRow().refusal ?? "";
    expect(refusal).toMatch(/startup/);
    expect(refusal).toMatch(/ Also: gateway\.yaml turns on credential_passthrough for billing/);
    expect(refusal.indexOf("startup")).toBeLessThan(refusal.indexOf("Also:"));
    expect(gateway!.passthroughUpstreams).toEqual([]);
  });
});

describe("a policy reload that changes authorization_server", () => {
  it("is not adopted, and says so on the log and in the audit log", async () => {
    const policyDoc = (block: unknown) => ({
      version: 1,
      rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") },
      ...(block === undefined ? {} : { authorization_server: block })
    });
    const policyPath = join(dir, "policy.yaml");
    writeFileSync(policyPath, stringifyYaml(policyDoc(undefined)));
    const configPath = join(dir, "gateway.yaml");
    writeFileSync(
      configPath,
      stringifyYaml({ version: 1, name: "authz-reload", policy: "./policy.yaml", upstreams: [STDIO_UPSTREAM] })
    );
    const loaded = loadGatewayConfig(configPath);
    gateway = new Gateway({ config: loaded.config, policy: loaded.policy, cwd: dir });

    // Turned on, with a rule change in the same edit: neither is adopted.
    writeFileSync(
      policyPath,
      stringifyYaml({ ...policyDoc({ enabled: true }), rules: [{ id: "other", match: "*", decision: "deny" }] })
    );
    const lines: string[] = [];
    const result = gateway.reloadPolicy((line) => lines.push(line));

    expect(result.kind).toBe("needs-restart");
    if (result.kind !== "needs-restart") return;
    expect(result.fields).toEqual(["authorization_server"]);
    expect(gateway.authorizationServerConfig).toBeUndefined();
    expect(lines.join("\n")).toMatch(/policy change to authorization_server cannot be applied .* Restart to pick it up/);

    const refused = readAuditLog(join(dir, "audit.jsonl")).filter((r) => r.rule_id === "policy.reload-refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatch(/authorization_server/);
    expect(refused[0]!.outcome).toBe("denied");
  });
});

/** Runs the built CLI and returns its exit code and stderr. */
function runCli(
  args: string[],
  env: Record<string, string>,
  options: { closeStdinWhen?: RegExp; stopWhen?: RegExp } = {}
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const childEnv: Record<string, string | undefined> = { ...process.env, HMCP_NOTIFY: "0", ...env };
    if (!("HMCP_GATEWAY_TOKEN" in env)) delete childEnv["HMCP_GATEWAY_TOKEN"];
    if (!("HMCP_PUBLIC_URL" in env)) delete childEnv["HMCP_PUBLIC_URL"];
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d;
      if (options.closeStdinWhen?.test(stderr)) child.stdin.end();
      if (options.stopWhen?.test(stderr)) child.kill("SIGTERM");
    });
    child.stdout.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stderr });
    });
  });
}

describe("the serve command", () => {
  function writeFiles(): string {
    writeFileSync(
      join(dir, "policy.yaml"),
      stringifyYaml({
        version: 1,
        // In the test folder: a start that got as far as opening it must not touch the real home folder.
        authorization_server: { store_path: join(dir, "oauth.sqlite") },
        approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
        audit: { path: join(dir, "audit.jsonl") }
      })
    );
    const configPath = join(dir, "gateway.yaml");
    writeFileSync(
      configPath,
      stringifyYaml({ version: 1, name: "authz-cli", policy: "./policy.yaml", upstreams: [STDIO_UPSTREAM] })
    );
    return configPath;
  }

  it("reads HMCP_PUBLIC_URL, and refuses to start on what it says", async () => {
    const config = writeFiles();
    const { code, stderr } = await runCli(["serve", "-c", config, "--http", "0", "--trust-proxy"], {
      HMCP_PUBLIC_URL: "http://gw.example.com"
    });
    expect(code).toBe(1);
    expect(stderr).toMatch(/"http:\/\/gw\.example\.com" is not https/);
  }, 40_000);

  it("prefers --public-url to HMCP_PUBLIC_URL", async () => {
    const config = writeFiles();
    const { code, stderr } = await runCli(
      ["serve", "-c", config, "--http", "0", "--public-url", "https://gw.example.com/sub"],
      { HMCP_PUBLIC_URL: "http://gw.example.com" }
    );
    expect(code).toBe(1);
    expect(stderr).toMatch(/"https:\/\/gw\.example\.com\/sub" has a path/);
  }, 40_000);

  it("only warns over stdio, where there is no sign-in to serve, and names the HTTP-only flags", async () => {
    const config = writeFiles();
    const { code, stderr } = await runCli(
      ["serve", "-c", config, "--public-url", "https://gw.example.com", "--trust-proxy"],
      {},
      { closeStdinWhen: /upstream tools exposed/ }
    );
    expect(stderr).toMatch(
      /authorization_server is on in the policy, but this gateway is serving over stdio, where there is no sign-in to offer, so it is ignored\./
    );
    expect(stderr).toMatch(/ignored over stdio, which serves no HTTP: --public-url, --trust-proxy/);
    expect(code).toBe(0);
  }, 40_000);

  it("serves over HTTP once the settings check out, and says how callers sign in", async () => {
    const config = writeFiles();
    const { code, stderr } = await runCli(
      ["serve", "-c", config, "--http", "0"],
      { HMCP_PUBLIC_URL: "https://gw.example.com" },
      { stopWhen: /upstream tools exposed/ }
    );
    expect(stderr).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);
    expect(stderr).toMatch(
      /callers sign in through this gateway's own sign-in page; add https:\/\/gw\.example\.com\/mcp to claude\.ai or ChatGPT as a custom connector, and make each person a code with: hmcp-gateway connections code --label "<name>"/
    );
    expect(stderr).not.toMatch(/no authentication/);
    expect(existsSync(join(dir, "oauth.sqlite"))).toBe(true);
    // Stopped by SIGTERM, which the command handles by closing down cleanly.
    expect(code).toBe(0);
  }, 40_000);

  it("refuses a setup it cannot run before it opens the sign-in store", async () => {
    const config = writeFiles();
    const { code, stderr } = await runCli(["serve", "-c", config, "--http", "0"], {
      HMCP_PUBLIC_URL: "https://gw.example.com",
      HMCP_GATEWAY_TOKEN: TOKEN
    });
    expect(code).toBe(1);
    expect(stderr).toMatch(/HMCP_GATEWAY_TOKEN is set and the policy turns on the authorization server/);
    // Every refusal runs before the sign-in store is opened, so a refused start leaves none behind.
    expect(existsSync(join(dir, "oauth.sqlite"))).toBe(false);
  }, 40_000);
});
