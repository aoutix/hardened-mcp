import type { AuthorizationServerConfig, OAuthStore } from "hmcp-core";
import { parsePublicUrl, type CallerAuthenticator, type ExtraRoute } from "../serve-http.js";
import { metadataRoutes } from "./metadata.js";
import type { OAuthAuditSink } from "./audit.js";
import { authorizeRoutes } from "./authorize.js";
import { proxyTrust } from "./http.js";
import { oauthRateLimiters } from "./ratelimit.js";
import { registerRoute } from "./register.js";
import { revokeRoute } from "./revoke.js";
import { tokenRoute } from "./token.js";
import { oauthAuthenticator } from "./verify.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The audit sink, made unable to throw. The endpoints call it after their
 * answer is sent; a failure here is logged, never turned into a 500 or lost
 * grant. (`AuditLog.append` already reports rather than throws; this also
 * covers a sink that does not.)
 */
function safeSink(sink: OAuthAuditSink | undefined, log: (line: string) => void): OAuthAuditSink {
  if (!sink) return () => undefined;
  return (event) => {
    try {
      sink(event);
    } catch (err) {
      log(`[hmcp-gateway] could not write an audit record for ${event.kind}: ${(err as Error).message}`);
    }
  };
}

export interface AuthorizationServerWiringOptions {
  /** What the discovery document calls this gateway (`resource_name`). */
  readonly resourceName?: string;
  /** Where refusals are logged, never with a secret in them. */
  readonly log?: (line: string) => void;
  /**
   * Believe the last `X-Forwarded-For` entry as the caller's address, for the
   * rate limits, when the peer is a proxy on this machine or a private
   * network, or one listed in `authorization_server.trusted_proxies`. The
   * `serve` command passes its `--trust-proxy` flag here.
   */
  readonly trustProxy?: boolean;
  /**
   * Where tokens issued, refreshed and revoked, and apps registered, are
   * recorded. The `serve` command passes `gatewayAuditSink(gateway)`, which
   * writes them to the gateway's audit log. Absent, nothing is recorded.
   */
  readonly audit?: OAuthAuditSink;
  /** How long a request body may take to arrive, in ms. For tests; defaults to 10 s. */
  readonly bodyTimeoutMs?: number;
  /** The rate limits' clock, in epoch ms. For tests. */
  readonly now?: () => number;
}

/** The store operations the routes and the authenticator use. */
export type AuthorizationServerStore = Pick<
  OAuthStore,
  | "verifyAccessToken"
  | "authenticateClient"
  | "getClient"
  | "exchangeAuthorizationCode"
  | "refresh"
  | "revokeToken"
  | "registerClient"
  | "createAuthTx"
  | "getAuthTx"
  | "completeSignIn"
  | "denySignIn"
>;

/**
 * What `serveHttp` needs to serve the policy's authorization server: the
 * extra routes and the authenticator for /mcp. Passed through serveHttp's
 * `routes` and `authenticate` options, so the listener itself knows nothing
 * about OAuth.
 *
 * The discovery documents, the token check on /mcp, the endpoints apps call
 * from their servers (token, revocation, and registration when
 * `dcr.enabled`), and the sign-in page a person sees in a browser
 * (/oauth/authorize and the form it posts; see ./authorize.ts). serveHttp
 * refuses to start with the block on unless it is given these.
 *
 * Apart from the sign-in page's two routes, which answer browsers and check
 * `Origin` themselves, none of these routes is `originExempt`. They are called by an AI app's
 * servers, which send no `Origin`; a request that carries one is a web page,
 * and is refused unless the operator named its origin with --allow-origin.
 * Even then a page could not read the answer: no CORS headers are sent (and a
 * preflight OPTIONS is answered 405). That is deliberate. No browser-based
 * client is in scope, and CORS on endpoints that hand out tokens is a
 * decision of its own. CSRF is not the concern here (nothing is
 * authenticated by a cookie); the refusal simply keeps web pages out.
 *
 * `publicUrl` must be the public URL as given to serveHttp; it is parsed with
 * the same rules, so the issuer and resource here are the ones startup
 * checked.
 */
export function authorizationServerOptions(
  config: Pick<
    AuthorizationServerConfig,
    "dcr" | "cimd" | "redirect_uris" | "allow_loopback_redirects" | "rate_limits" | "trusted_proxies"
  >,
  publicUrl: string | URL,
  store: AuthorizationServerStore,
  options: AuthorizationServerWiringOptions = {}
): { routes: ExtraRoute[]; authenticate: CallerAuthenticator } {
  const url = typeof publicUrl === "string" ? parsePublicUrl(publicUrl) : parsePublicUrl(publicUrl.href);
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const trustProxy = options.trustProxy === true;
  const resourceName = options.resourceName ?? "hardened-mcp gateway";
  /*
   * Said once, at startup: behind a reverse proxy without --trust-proxy,
   * every caller arrives from the proxy's address and they all share one
   * allowance. Not a refusal, since a gateway may face the internet directly.
   */
  if (!trustProxy && !LOOPBACK_HOSTS.has(url.hostname)) {
    log(
      `[hmcp-gateway] --trust-proxy is off, so the sign-in endpoints' rate limits count callers by the ` +
        `address that connects. If a reverse proxy sits in front of ${url.origin}, every caller will share its ` +
        `allowance: start with --trust-proxy.`
    );
  }
  const endpoint = {
    limiters: oauthRateLimiters(config.rate_limits, options.now),
    believes: proxyTrust({ enabled: trustProxy, trustedProxies: config.trusted_proxies }),
    log,
    audit: safeSink(options.audit, log),
    ...(options.bodyTimeoutMs !== undefined ? { bodyTimeoutMs: options.bodyTimeoutMs } : {})
  };
  return {
    routes: [
      ...metadataRoutes(config, url, resourceName),
      ...authorizeRoutes(config, url, store, {
        ...endpoint,
        toolboxName: resourceName,
        ...(options.now ? { now: options.now } : {})
      }),
      tokenRoute(store, endpoint),
      revokeRoute(store, endpoint),
      ...(config.dcr.enabled ? [registerRoute(config, store, endpoint)] : [])
    ],
    authenticate: oauthAuthenticator(store, url, { log })
  };
}
