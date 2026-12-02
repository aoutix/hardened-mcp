import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthorizationServerConfigSchema, type OAuthStore } from "hmcp-core";
import { authenticateClient } from "../src/authz/clients.js";
import {
  BodyTimeout,
  OAuthHttpError,
  clientAddress,
  jsonTooDeep,
  proxyTrust,
  rateLimitKey,
  readForm
} from "../src/authz/http.js";
import { authorizationServerOptions } from "../src/authz/options.js";
import { RateLimiter } from "../src/authz/ratelimit.js";
import { loopbackRedirectMatcher, redirectUriAllowed, redirectUriMatcherFor } from "../src/authz/register.js";
import { EXCHANGE_ERRORS, REFRESH_ERRORS } from "../src/authz/token.js";

/**
 * The parts of the token, registration and revocation endpoints that are
 * easier to pin down directly than over HTTP. authz-token.test.ts drives the
 * same code over real requests.
 */

function fakeRequest(headers: Record<string, string[]>, remoteAddress = "127.0.0.1"): IncomingMessage {
  return { headersDistinct: headers, headers: {}, socket: { remoteAddress } } as unknown as IncomingMessage;
}

/** RFC 6749 appendix B: form-encode, then Basic. */
function basicFor(id: string, secret: string): string {
  const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+");
  return `Basic ${Buffer.from(`${enc(id)}:${enc(secret)}`, "utf8").toString("base64")}`;
}

describe("client authentication, directly", () => {
  it("decodes an id and secret holding ':', '%', '+', spaces and non-ASCII from a Basic header", () => {
    const seen: Array<[string, string | undefined]> = [];
    const store = {
      authenticateClient: (id: string, secret: string | undefined) => {
        seen.push([id, secret]);
        return true;
      }
    };
    const id = "app:1 é%+/";
    const secret = "s3:cr et+%/=ü";
    const result = authenticateClient(fakeRequest({ authorization: [basicFor(id, secret)] }), new Map(), store);
    expect(result).toEqual({ clientId: id, method: "client_secret_basic" });
    expect(seen).toEqual([[id, secret]]);
  });

  it("names the method used, and passes no secret for a public app", () => {
    const seen: Array<string | undefined> = [];
    const store = { authenticateClient: (_: string, secret: string | undefined) => (seen.push(secret), true) };
    expect(authenticateClient(fakeRequest({}), new Map([["client_id", "a"]]), store).method).toBe("none");
    expect(
      authenticateClient(fakeRequest({}), new Map([["client_id", "a"], ["client_secret", "s"]]), store).method
    ).toBe("client_secret_post");
    expect(seen).toEqual([undefined, "s"]);
  });

  it("refuses an empty secret or id in a Basic header", () => {
    const store = { authenticateClient: () => true };
    for (const header of [basicFor("app", ""), basicFor("", "secret")]) {
      expect(() => authenticateClient(fakeRequest({ authorization: [header] }), new Map(), store)).toThrow(OAuthHttpError);
    }
  });
});

describe("the error mapping", () => {
  it("sends every code refusal to the OAuth error RFC 6749, RFC 7636 and RFC 8707 name", () => {
    const codes = Object.fromEntries(Object.entries(EXCHANGE_ERRORS).map(([reason, r]) => [reason, r.error]));
    expect(codes).toEqual({
      verifier_format: "invalid_request",
      unknown_code: "invalid_grant",
      code_reused: "invalid_grant",
      expired: "invalid_grant",
      client_mismatch: "invalid_grant",
      redirect_uri_mismatch: "invalid_grant",
      pkce_mismatch: "invalid_grant",
      revoked: "invalid_grant",
      unknown_client: "invalid_client",
      resource_mismatch: "invalid_target"
    });
  });

  it("sends every refresh refusal to its OAuth error", () => {
    const codes = Object.fromEntries(Object.entries(REFRESH_ERRORS).map(([reason, r]) => [reason, r.error]));
    expect(codes).toEqual({
      unknown: "invalid_grant",
      client_mismatch: "invalid_grant",
      revoked: "invalid_grant",
      refresh_reuse: "invalid_grant",
      expired: "invalid_grant",
      unknown_client: "invalid_client",
      resource_mismatch: "invalid_target",
      invalid_scope: "invalid_scope"
    });
  });
});

describe("loopback redirects", () => {
  const config = (on: boolean) => ({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], allow_loopback_redirects: on });

  it("registration takes any loopback port and path only when the setting is on", () => {
    expect(redirectUriAllowed(config(false), "http://127.0.0.1:5555/cb")).toBe(false);
    expect(redirectUriAllowed(config(true), "http://127.0.0.1:5555/cb")).toBe(true);
    expect(redirectUriAllowed(config(true), "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(redirectUriAllowed(config(true), "http://10.0.0.1:5555/cb")).toBe(false);
  });

  it("the store's check ignores the port of a loopback address, and nothing else (RFC 8252 section 7.3)", () => {
    const registered = ["http://127.0.0.1:5555/cb"];
    expect(loopbackRedirectMatcher(registered, "http://127.0.0.1:6000/cb")).toBe(true);
    expect(loopbackRedirectMatcher(registered, "http://127.0.0.1/cb")).toBe(true);
    expect(loopbackRedirectMatcher(registered, "http://127.0.0.1:6000/other")).toBe(false);
    expect(loopbackRedirectMatcher(registered, "http://127.0.0.1:6000/cb?x=1")).toBe(false);
    expect(loopbackRedirectMatcher(registered, "http://localhost:6000/cb")).toBe(false);
    expect(loopbackRedirectMatcher(registered, "http://[::1]:6000/cb")).toBe(false);
    expect(loopbackRedirectMatcher(["https://claude.ai/cb"], "https://claude.ai/cb")).toBe(true);
    expect(loopbackRedirectMatcher(["https://claude.ai:443/cb"], "https://claude.ai:8443/cb")).toBe(false);
    // Off, the store keeps its exact match.
    expect(redirectUriMatcherFor({ allow_loopback_redirects: false })(registered, "http://127.0.0.1:6000/cb")).toBe(false);
    expect(redirectUriMatcherFor({ allow_loopback_redirects: true })(registered, "http://127.0.0.1:6000/cb")).toBe(true);
  });
});

describe("rate limiting, directly", () => {
  it("refills over the window, and says when the next request will pass", () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 2, windowMs: 60_000 }, () => now);
    expect(limiter.take("a")).toEqual({ ok: true });
    expect(limiter.take("a")).toEqual({ ok: true });
    expect(limiter.take("a")).toEqual({ ok: false, retryAfterSeconds: 30 });
    now += 30_000;
    expect(limiter.take("a")).toEqual({ ok: true });
    expect(limiter.take("b")).toEqual({ ok: true });
  });

  it("keeps a bounded number of buckets: refilled ones go first, then the least recently used", () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 1, windowMs: 60_000 }, () => now, 3);
    for (const key of ["a", "b", "c"]) limiter.take(key);
    limiter.take("a"); // a is now the most recently used
    limiter.take("d");
    expect(limiter.size).toBe(3);
    // b went (oldest), so it starts full; a is still empty.
    expect(limiter.take("a").ok).toBe(false);
    for (let i = 0; i < 1000; i++) limiter.take(`k${i}`);
    expect(limiter.size).toBe(3);
    now += 60_000;
    limiter.take("z");
    expect(limiter.size).toBeLessThanOrEqual(3);
  });

  it("counts an IPv6 caller by its /64, and an IPv4-mapped address as IPv4", () => {
    expect(rateLimitKey("2001:db8:1:2::1")).toBe(rateLimitKey("2001:db8:1:2:ffff::9"));
    expect(rateLimitKey("2001:db8:1:2::1")).not.toBe(rateLimitKey("2001:db8:1:3::1"));
    expect(rateLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(clientAddress(fakeRequest({}, "::ffff:203.0.113.9"), () => false)).toBe("203.0.113.9");
    expect(rateLimitKey("203.0.113.9")).toBe("203.0.113.9");
    expect(clientAddress(fakeRequest({ "x-forwarded-for": ["198.51.100.1, [2001:db8::5]"] }, "127.0.0.1"), () => true)).toBe("2001:db8::5");
  });

  it("counts a NAT64 address (64:ff9b::/96) as the IPv4 address it wraps", () => {
    expect(rateLimitKey("64:ff9b::203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitKey("64:ff9b::cb00:7109")).toBe("203.0.113.9");
  });
});

describe("whose X-Forwarded-For is believed", () => {
  const xff = (peer: string) => fakeRequest({ "x-forwarded-for": ["198.51.100.77"] }, peer);

  it("nobody's without --trust-proxy", () => {
    const believes = proxyTrust({ enabled: false, trustedProxies: ["203.0.113.9"] });
    expect(clientAddress(xff("127.0.0.1"), believes)).toBe("127.0.0.1");
  });

  it("a proxy on loopback or a private network, with --trust-proxy", () => {
    const believes = proxyTrust({ enabled: true });
    for (const peer of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.1.1", "::1", "fd12::5", "fe80::1", "::ffff:10.0.0.9"]) {
      expect(clientAddress(xff(peer), believes), peer).toBe("198.51.100.77");
    }
  });

  it("not a peer on the internet: its header is ignored and it is counted as itself", () => {
    const believes = proxyTrust({ enabled: true });
    for (const peer of ["203.0.113.9", "8.8.8.8", "2001:db8::1", "100.64.0.1", "172.32.0.1"]) {
      expect(clientAddress(xff(peer), believes), peer).toBe(peer);
    }
  });

  it("a listed proxy, by address or range, from authorization_server.trusted_proxies", () => {
    const believes = proxyTrust({ enabled: true, trustedProxies: ["203.0.113.9", "198.18.0.0/15", "2001:db8:1::/48"] });
    expect(clientAddress(xff("203.0.113.9"), believes)).toBe("198.51.100.77");
    expect(clientAddress(xff("198.19.255.1"), believes)).toBe("198.51.100.77");
    expect(clientAddress(xff("2001:db8:1:5::1"), believes)).toBe("198.51.100.77");
    expect(clientAddress(xff("203.0.113.10"), believes)).toBe("203.0.113.10");
    expect(clientAddress(xff("2001:db8:2::1"), believes)).toBe("2001:db8:2::1");
  });

  it("with a list, only the list and loopback: the private network is no longer trusted", () => {
    const believes = proxyTrust({ enabled: true, trustedProxies: ["10.0.0.5"] });
    expect(clientAddress(xff("10.0.0.5"), believes)).toBe("198.51.100.77");
    expect(clientAddress(xff("127.0.0.1"), believes)).toBe("198.51.100.77");
    expect(clientAddress(xff("::1"), believes)).toBe("198.51.100.77");
    for (const peer of ["10.0.0.6", "192.168.1.1", "172.16.0.1", "fd12::5", "fe80::1", "169.254.1.1"]) {
      expect(clientAddress(xff(peer), believes), peer).toBe(peer);
    }
  });
});

describe("reading a body", () => {
  /** A request whose body never finishes: headers say 100 bytes, 11 arrive. */
  function slowRequest(): IncomingMessage & { destroyedCalled: boolean } {
    const req = new EventEmitter() as unknown as IncomingMessage & { destroyedCalled: boolean };
    Object.assign(req, {
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "100" },
      destroyedCalled: false,
      destroy() {
        req.destroyedCalled = true;
        return req;
      },
      pause() {
        return req;
      }
    });
    setTimeout(() => req.emit("data", Buffer.from("grant_type=")), 5);
    return req;
  }

  it("gives up on a body that does not arrive in time, and destroys the request", async () => {
    const req = slowRequest();
    const res = { setHeader() {} } as unknown as ServerResponse;
    await expect(readForm(req, res, 50)).rejects.toBeInstanceOf(BodyTimeout);
    expect(req.destroyedCalled).toBe(true);
  });

  it("measures JSON nesting without recursion, ignoring brackets in strings", () => {
    expect(jsonTooDeep("[".repeat(21) + "]".repeat(21))).toBe(true);
    expect(jsonTooDeep("[".repeat(20) + "]".repeat(20))).toBe(false);
    expect(jsonTooDeep(JSON.stringify({ a: "[[[[[[[[[[[[[[[[[[[[[[[[[[" }))).toBe(false);
    expect(jsonTooDeep(JSON.stringify({ a: 'quote \\" then [[[[[[[[[[[[[[[[[[[[[[[[' }))).toBe(false);
    expect(jsonTooDeep("[".repeat(100_000))).toBe(true);
  });
});

describe("startup", () => {
  const store = {} as unknown as Pick<
    OAuthStore,
    "verifyAccessToken" | "authenticateClient" | "getClient" | "exchangeAuthorizationCode" | "refresh" | "revokeToken" | "registerClient"
  >;
  const config = AuthorizationServerConfigSchema.parse({});

  it("warns once when the public URL is not loopback and --trust-proxy is off", () => {
    const lines: string[] = [];
    authorizationServerOptions(config, "https://gw.example.com", store, { log: (l) => lines.push(l) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("--trust-proxy");
  });

  it("says nothing with --trust-proxy on, or on a loopback URL", () => {
    const lines: string[] = [];
    authorizationServerOptions(config, "https://gw.example.com", store, { log: (l) => lines.push(l), trustProxy: true });
    authorizationServerOptions(config, "http://127.0.0.1:7878", store, { log: (l) => lines.push(l) });
    authorizationServerOptions(config, "http://localhost:7878", store, { log: (l) => lines.push(l) });
    expect(lines).toEqual([]);
  });
});
