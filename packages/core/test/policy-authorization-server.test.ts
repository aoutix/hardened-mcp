import { describe, expect, it } from "vitest";
import { PolicyError, parsePolicy, policyDigest } from "../src/index.js";

/**
 * The `authorization_server` block: the settings for the gateway's own OAuth
 * server. Only the settings exist so far; these check what a policy file may
 * say, and that leaving the block out changes nothing.
 */

function withBlock(block: unknown) {
  return parsePolicy({ version: 1, authorization_server: block });
}

/** The messages a block fails with, joined, for matching. */
function failure(block: unknown): string {
  try {
    withBlock(block);
  } catch (err) {
    expect(err).toBeInstanceOf(PolicyError);
    return (err as PolicyError).message;
  }
  throw new Error("the block was accepted");
}

describe("the authorization_server block", () => {
  it("is absent unless written, so a policy without it parses and digests as before", () => {
    const policy = parsePolicy({ version: 1 });
    expect("authorization_server" in policy).toBe(false);
    expect(policy.authorization_server).toBeUndefined();
    // The digest the console compares is untouched by the schema growing a field.
    expect(policyDigest(policy)).toBe(policyDigest(parsePolicy({ version: 1 })));
  });

  it("fills every default when it is present, enabled included", () => {
    expect(withBlock({}).authorization_server).toEqual({
      enabled: true,
      store_path: "~/.hmcp/oauth-server.sqlite",
      sign_in: "connect-code",
      redirect_uris: [
        "https://claude.ai/api/mcp/auth_callback",
        "https://claude.com/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect"
      ],
      allow_loopback_redirects: false,
      dcr: { enabled: true, max_unused_clients: 500 },
      cimd: { enabled: true, allow_hosts: ["claude.ai", "claude.com", "chatgpt.com"] },
      access_token_seconds: 3600,
      refresh_idle_days: 30,
      connection_max_days: 90,
      rate_limits: {
        token_per_client: { limit: 60, window_seconds: 60 },
        token_per_ip: { limit: 120, window_seconds: 60 },
        register_per_ip: { limit: 60, window_seconds: 3600 },
        revoke_per_ip: { limit: 60, window_seconds: 60 },
        authorize_per_ip: { limit: 20, window_seconds: 60 },
        decision_per_ip: { limit: 60, window_seconds: 60 }
      },
      max_open_sign_ins_per_ip: 10,
      trusted_proxies: []
    });
  });

  it("takes rate limits and trusted proxies, within bounds", () => {
    const as = withBlock({
      rate_limits: { register_per_ip: { limit: 600, window_seconds: 3600 } },
      trusted_proxies: ["10.1.2.3", "10.0.0.0/8", "2001:db8::/32", "fd00::1"]
    }).authorization_server!;
    expect(as.rate_limits.register_per_ip).toEqual({ limit: 600, window_seconds: 3600 });
    expect(as.rate_limits.token_per_ip).toEqual({ limit: 120, window_seconds: 60 });
    const signIn = withBlock({ rate_limits: { authorize_per_ip: { limit: 10, window_seconds: 60 } } });
    expect(signIn.authorization_server!.rate_limits.authorize_per_ip).toEqual({ limit: 10, window_seconds: 60 });
    expect(as.trusted_proxies).toEqual(["10.1.2.3", "10.0.0.0/8", "2001:db8::/32", "fd00::1"]);
    for (const bad of [
      { rate_limits: { token_per_ip: { limit: 0, window_seconds: 60 } } },
      { rate_limits: { token_per_ip: { limit: 10, window_seconds: 0 } } },
      { rate_limits: { token_per_ip: { limit: 10, window_seconds: 100_000 } } },
      { rate_limits: { token_per_ip: { limit: 10 } } },
      { rate_limits: { token_per_ip: { limit: 10, window_seconds: 60, burst: 5 } } },
      { rate_limits: { consent_per_ip: { limit: 10, window_seconds: 60 } } },
      { trusted_proxies: ["proxy.example.com"] },
      { trusted_proxies: ["10.0.0.0/33"] },
      { trusted_proxies: ["2001:db8::/129"] },
      { trusted_proxies: ["10.0.0.0/x"] }
    ]) {
      expect(() => withBlock(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("keeps the block and switches it off with enabled: false", () => {
    expect(withBlock({ enabled: false }).authorization_server?.enabled).toBe(false);
  });

  it("fills a partly written dcr or cimd block", () => {
    const as = withBlock({ dcr: { enabled: false }, cimd: { allow_hosts: ["example.com"] } }).authorization_server!;
    expect(as.dcr).toEqual({ enabled: false, max_unused_clients: 500 });
    expect(as.cimd).toEqual({ enabled: true, allow_hosts: ["example.com"] });
  });

  it("accepts public names that only contain a local-network word", () => {
    const hosts = ["lan.example.com", "corp.example.com", "home.arpa.example.com", "corporate.com", "plan.dev"];
    expect(withBlock({ cimd: { allow_hosts: hosts } }).authorization_server!.cimd.allow_hosts).toEqual(hosts);
  });

  it("accepts https redirects, and http only to this machine", () => {
    const uris = [
      "https://app.example.com/callback?x=1",
      "http://localhost:3000/cb",
      "http://127.0.0.1:8080/cb",
      "http://[::1]:9000/cb"
    ];
    expect(withBlock({ redirect_uris: uris }).authorization_server!.redirect_uris).toEqual(uris);
    expect(withBlock({ redirect_uris: [] }).authorization_server!.redirect_uris).toEqual([]);
  });

  it("accepts the bounds of every number exactly", () => {
    const low = withBlock({ access_token_seconds: 300, refresh_idle_days: 1, connection_max_days: 1 });
    const high = withBlock({ access_token_seconds: 86_400, refresh_idle_days: 90, connection_max_days: 365 });
    expect(low.authorization_server!.access_token_seconds).toBe(300);
    expect(high.authorization_server!.connection_max_days).toBe(365);
  });

  describe("refuses", () => {
    it("a field it does not know, here or in dcr or cimd", () => {
      expect(failure({ enable: true })).toMatch(/authorization_server: .*enable/i);
      expect(failure({ dcr: { max_clients: 5 } })).toMatch(/authorization_server\.dcr/);
      expect(failure({ cimd: { hosts: [] } })).toMatch(/authorization_server\.cimd/);
    });

    it("a sign-in other than connect-code", () => {
      expect(failure({ sign_in: "password" })).toMatch(/authorization_server\.sign_in/);
    });

    it("an empty store path", () => {
      expect(failure({ store_path: "" })).toMatch(/authorization_server\.store_path/);
    });

    const badRedirects: [string, RegExp][] = [
      ["claude.ai/api/mcp/auth_callback", /is not an absolute URL/],
      ["https://claude.ai/cb#frag", /has a fragment/],
      ["https://claude.ai/cb#", /has a fragment/],
      ["http://claude.ai/cb", /uses http on a host other than this machine/],
      ["http://10.0.0.5/cb", /uses http on a host other than this machine/],
      ["ftp://claude.ai/cb", /uses ftp: where https: is required/],
      ["javascript:alert(1)", /uses javascript: where https: is required/],
      ["https:/claude.ai/cb", /write it as https:\/\/claude\.ai\/cb$/m],
      ["https:claude.ai/cb", /write it as https:\/\/claude\.ai\/cb$/m],
      ["https://user:pw@claude.ai/cb", /carries a user name or password/],
      ["https://@claude.ai/cb", /carries a user name or password/],
      ["https://:@claude.ai/cb", /carries a user name or password/],
      ["https://x.com\\@evil.com/cb", /write it as https:\/\/x\.com\/@evil\.com\/cb$/m],
      ["https://*.claude.ai/cb", /has a wildcard in its host/],
      ["HTTP://LOCALHOST/cb", /write it as http:\/\/localhost\/cb$/m],
      ["HTTPS://CLAUDE.AI/cb", /write it as https:\/\/claude\.ai\/cb$/m],
      ["http://0x7f000001/cb", /write it as http:\/\/127\.0\.0\.1\/cb$/m],
      ["http://127.1/cb", /write it as http:\/\/127\.0\.0\.1\/cb$/m],
      ["http://[0:0::1]/cb", /write it as http:\/\/\[::1\]\/cb$/m],
      ["https://claude.ai/api/%2e%2e/cb", /write it as https:\/\/claude\.ai\/cb$/m],
      ["https://claude.ai/cb ", /write it as https:\/\/claude\.ai\/cb$/m],
      [" https://claude.ai/cb", /write it as https:\/\/claude\.ai\/cb$/m],
      ["https://claude.ai:443/cb", /write it as https:\/\/claude\.ai\/cb$/m],
      ["https://claude.ai", /write it as https:\/\/claude\.ai\/$/m]
    ];
    for (const [uri, message] of badRedirects) {
      it(`the redirect URI ${uri}`, () => {
        const text = failure({ redirect_uris: ["https://ok.example.com/cb", uri] });
        expect(text).toMatch(/authorization_server\.redirect_uris\.1/);
        expect(text).toMatch(message);
      });
    }

    const badHosts: [string, RegExp][] = [
      ["https://claude.ai", /has a scheme/],
      ["claude.ai:443", /has a port/],
      ["*.claude.ai", /has a wildcard/],
      ["1.2.3.4", /is an IP address/],
      ["::1", /is an IP address/],
      ["[::1]", /is an IP address/],
      ["10.0.0.300", /is an IP address/],
      ["Claude.AI", /is not a plain DNS name/],
      ["claude.ai/path", /is not a plain DNS name/],
      ["claude..ai", /is not a plain DNS name/],
      ["claude.ai.", /is not a plain DNS name/],
      ["-claude.ai", /is not a plain DNS name/],
      ["", /is not a plain DNS name/],
      ["localhost", /is a single-label name/],
      ["intranet", /is a single-label name/],
      ["app.localhost", /is a local-network name/],
      ["printer.local", /is a local-network name/],
      ["db.corp.internal", /is a local-network name/],
      ["router.home.arpa", /is a local-network name/],
      ["home.arpa", /is a local-network name/],
      ["nas.lan", /is a local-network name/],
      ["wiki.corp", /is a local-network name/]
    ];
    for (const [host, message] of badHosts) {
      it(`the metadata host ${JSON.stringify(host)}`, () => {
        const text = failure({ cimd: { allow_hosts: ["claude.ai", host] } });
        expect(text).toMatch(/authorization_server\.cimd\.allow_hosts\.1/);
        expect(text).toMatch(message);
      });
    }

    const badNumbers: [string, unknown][] = [
      ["access_token_seconds", 299],
      ["access_token_seconds", 86_401],
      ["access_token_seconds", 3600.5],
      ["access_token_seconds", "3600"],
      ["refresh_idle_days", 0],
      ["refresh_idle_days", 91],
      ["refresh_idle_days", 1.5],
      ["connection_max_days", 0],
      ["connection_max_days", 366],
      ["connection_max_days", 2.5]
    ];
    for (const [field, value] of badNumbers) {
      it(`${field}: ${JSON.stringify(value)}`, () => {
        expect(failure({ [field]: value })).toMatch(new RegExp(`authorization_server\\.${field}`));
      });
    }

    it("a dcr client limit that is not a positive whole number", () => {
      expect(failure({ dcr: { max_unused_clients: 0 } })).toMatch(/authorization_server\.dcr\.max_unused_clients/);
      expect(failure({ dcr: { max_unused_clients: 1.5 } })).toMatch(/authorization_server\.dcr\.max_unused_clients/);
    });

    it("a refresh idle limit longer than the whole connection may last", () => {
      expect(failure({ refresh_idle_days: 30, connection_max_days: 10 })).toMatch(
        /authorization_server\.refresh_idle_days: refresh_idle_days \(30\) is longer than connection_max_days \(10\)/
      );
      // The default connection length (90) counts too.
      expect(failure({ connection_max_days: 20 })).toMatch(/refresh_idle_days \(30\) is longer than connection_max_days \(20\)/);
      expect(withBlock({ refresh_idle_days: 10, connection_max_days: 10 }).authorization_server!.refresh_idle_days).toBe(10);
    });

    it("a block that is not an object", () => {
      expect(failure(true)).toMatch(/authorization_server/);
    });
  });
});
