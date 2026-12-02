import type { IncomingMessage, ServerResponse } from "node:http";
import type { OAuthRevokeResult, OAuthStore } from "hmcp-core";
import type { OAuthAuditSink } from "./audit.js";
import type { ExtraRoute } from "../serve-http.js";
import { authenticateClient } from "./clients.js";
import {
  clientAddress,
  noStore,
  oauthEndpoint,
  rateLimitKey,
  rateLimited,
  readForm,
  refuseRepeated,
  requirePost,
  invalidRequest
} from "./http.js";
import { OAUTH_ENDPOINT_PATHS } from "./metadata.js";
import type { OAuthRateLimiters } from "./ratelimit.js";

/**
 * POST /oauth/revoke (RFC 7009): an app hands back a token it no longer
 * wants, such as when a person disconnects it.
 *
 * The app authenticates exactly as at the token endpoint. Then the answer is
 * 200 whatever the token was: one of this app's (revoked now), one already
 * revoked, one issued to another app (left alone, as section 2.1 asks), or
 * nothing this gateway ever issued. Section 2.2 asks for that, and it means
 * the endpoint cannot be used to test whether a token is live.
 *
 * `token_type_hint` is accepted and ignored: the store finds the token by its
 * hash whatever kind it is, so a wrong hint cannot change the outcome.
 * Revoking a refresh token ends the whole connection; an access token is
 * revoked alone.
 *
 * Only a malformed request (400) or a failed client authentication (401) is
 * refused, besides the rate limit.
 */

export interface RevokeEndpointOptions {
  readonly limiters: Pick<OAuthRateLimiters, "revokePerIp">;
  /** Whether a peer's `X-Forwarded-For` is believed (see `proxyTrust`). */
  readonly believes: (peer: string) => boolean;
  readonly log: (line: string) => void;
  /** Told what was actually revoked, for the audit log. Never told about the rest. */
  readonly audit: OAuthAuditSink;
  readonly bodyTimeoutMs?: number;
}

export function revokeRoute(
  store: Pick<OAuthStore, "authenticateClient" | "revokeToken">,
  options: RevokeEndpointOptions
): ExtraRoute {
  const audit = (r: OAuthRevokeResult) =>
    options.audit({ kind: "token_revoked", revoked: r.revoked, connection: r.connection });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requirePost(req);
    const byIp = options.limiters.revokePerIp.take(rateLimitKey(clientAddress(req, options.believes)));
    if (!byIp.ok) throw rateLimited(byIp.retryAfterSeconds);

    const { params, repeated } = await readForm(req, res, options.bodyTimeoutMs);
    refuseRepeated(repeated);
    let client;
    try {
      client = authenticateClient(req, params, store);
    } catch (err) {
      options.log(`[hmcp-gateway] refused a revocation request (client -, fingerprint -): client authentication failed`);
      throw err;
    }
    const token = params.get("token");
    if (token === undefined) throw invalidRequest("the token parameter is required");
    const revoked = store.revokeToken(token, { clientId: client.clientId });

    noStore(res);
    res.writeHead(200, { "Content-Length": "0" });
    res.end();
    if (revoked) audit(revoked);
  }

  return { path: OAUTH_ENDPOINT_PATHS.revoke, handle: oauthEndpoint(handle) };
}
