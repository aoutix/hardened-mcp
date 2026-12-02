import type { IncomingMessage, ServerResponse } from "node:http";
import type { OAuthClient, OAuthExchangeFailure, OAuthRefreshFailure, OAuthStore, OAuthTokenGrant } from "hmcp-core";
import type { ExtraRoute } from "../serve-http.js";
import { authenticateClient } from "./clients.js";
import {
  OAuthHttpError,
  clientAddress,
  invalidClient,
  invalidRequest,
  oauthEndpoint,
  rateLimitKey,
  rateLimited,
  readForm,
  refuseRepeated,
  requirePost,
  sendOAuthJson,
  type OAuthErrorCode,
  type OAuthParams
} from "./http.js";
import type { OAuthAuditSink } from "./audit.js";
import { OAUTH_ENDPOINT_PATHS } from "./metadata.js";
import type { OAuthRateLimiters } from "./ratelimit.js";
import { tokenFingerprint } from "./verify.js";

/**
 * POST /oauth/token: where an app trades the code from a finished sign-in for
 * tokens, and later trades its refresh token for new ones.
 *
 * Two grants, the ones the discovery document advertises:
 *
 *   - `authorization_code`: `code`, `redirect_uri`, `code_verifier` (PKCE),
 *     and `resource` (RFC 8707). All but `resource` are required, and a
 *     missing one is refused before the code is touched, so a malformed
 *     request does not spend it.
 *   - `refresh_token`: `refresh_token`, optionally `scope` (only narrower than
 *     the grant, never wider) and `resource`.
 *
 * **`resource` when the app leaves it out.** The MCP authorization spec
 * says clients SHOULD send it, so one that does not is still following the
 * spec. RFC 8707 lets a client name the resource at the authorization request
 * and leave it out here; the token is then for the resource the code was
 * issued for, which the store kept with the code. One that is present must
 * equal that exactly (else `invalid_target`).
 *
 * **Which grants an app may use.** The ones it registered (`grant_types`; an
 * app whose metadata names none may use both). Any other is
 * `unauthorized_client`. An app not registered for `refresh_token` is given
 * no refresh token.
 *
 * **Rate limits.** Per caller address first, before the body is read. Then,
 * once the app is authenticated, per app: for a confidential app (one with a
 * secret) by its `client_id` alone, since only the holder of the secret can
 * spend that allowance; for a public app by its `client_id` and the caller's
 * address together, since a public `client_id` proves nothing and is shared by
 * every user of that app, and anyone could otherwise use it up for all of them.
 *
 * Every refusal is an OAuth error (RFC 6749 section 5.2) with a fixed
 * description; the specific reason goes to the gateway's log, with the
 * presented code or token named only by its fingerprint.
 */

export interface TokenEndpointOptions {
  readonly limiters: Pick<OAuthRateLimiters, "tokenPerClient" | "tokenPerIp">;
  /** Whether a peer's `X-Forwarded-For` is believed (see `proxyTrust`). */
  readonly believes: (peer: string) => boolean;
  readonly log: (line: string) => void;
  readonly audit: OAuthAuditSink;
  readonly bodyTimeoutMs?: number;
}

type Refusal = { readonly error: OAuthErrorCode; readonly description: string };

const BAD_CODE: Refusal = { error: "invalid_grant", description: "the authorization code is not valid" };
const BAD_REFRESH: Refusal = { error: "invalid_grant", description: "the refresh token is not valid" };
const BAD_CLIENT: Refusal = { error: "invalid_client", description: "client authentication failed" };
const BAD_TARGET: Refusal = {
  error: "invalid_target",
  description: "the resource is not the one this grant was issued for"
};

/**
 * Every way the store can refuse a code, and the OAuth error each becomes.
 * `satisfies` keeps it complete: a new store reason will not compile until it
 * is placed here.
 */
export const EXCHANGE_ERRORS = {
  verifier_format: { error: "invalid_request", description: "the code_verifier is not a valid PKCE verifier" },
  unknown_code: BAD_CODE,
  code_reused: BAD_CODE,
  expired: BAD_CODE,
  client_mismatch: BAD_CODE,
  redirect_uri_mismatch: BAD_CODE,
  pkce_mismatch: BAD_CODE,
  revoked: BAD_CODE,
  unknown_client: BAD_CLIENT,
  resource_mismatch: BAD_TARGET
} as const satisfies Record<OAuthExchangeFailure, Refusal>;

/** Every way the store can refuse a refresh, and the OAuth error each becomes. */
export const REFRESH_ERRORS = {
  unknown: BAD_REFRESH,
  client_mismatch: BAD_REFRESH,
  revoked: BAD_REFRESH,
  refresh_reuse: BAD_REFRESH,
  expired: BAD_REFRESH,
  unknown_client: BAD_CLIENT,
  resource_mismatch: BAD_TARGET,
  invalid_scope: { error: "invalid_scope", description: "the scope asked for is wider than the grant" }
} as const satisfies Record<OAuthRefreshFailure, Refusal>;

const GRANT_TYPES = ["authorization_code", "refresh_token"] as const;
type GrantType = (typeof GRANT_TYPES)[number];

function refusal(r: Refusal): OAuthHttpError {
  return r.error === "invalid_client" ? invalidClient(r.description) : new OAuthHttpError(400, r.error, r.description);
}

/** The grants an app registered for. Metadata that names none means both. */
function registeredGrants(client: OAuthClient | undefined): readonly string[] {
  const grants = client?.metadata["grant_types"];
  return Array.isArray(grants) ? grants.filter((g): g is string => typeof g === "string") : GRANT_TYPES;
}

function required(params: OAuthParams, name: string): string {
  const value = params.get(name);
  if (value === undefined) throw invalidRequest(`the ${name} parameter is required`);
  return value;
}

/** RFC 6749 section 5.1's success response. */
function sendGrant(res: ServerResponse, grant: OAuthTokenGrant): void {
  sendOAuthJson(res, 200, {
    access_token: grant.access_token,
    token_type: grant.token_type,
    expires_in: grant.expires_in,
    ...(grant.refresh_token !== undefined ? { refresh_token: grant.refresh_token } : {}),
    scope: grant.scopes.join(" ")
  });
}

export function tokenRoute(
  store: Pick<OAuthStore, "authenticateClient" | "getClient" | "exchangeAuthorizationCode" | "refresh">,
  options: TokenEndpointOptions
): ExtraRoute {
  const { limiters, log, audit } = options;

  /** One log line per refusal. Never a secret: a presented code or token appears only as its fingerprint. */
  const refused = (grant: string, client: string, presented: string | undefined, why: string) =>
    log(
      `[hmcp-gateway] refused a token request (grant ${grant}, client ${client}, ` +
        `fingerprint ${presented === undefined ? "-" : tokenFingerprint(presented)}): ${why}`
    );

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requirePost(req);
    const address = rateLimitKey(clientAddress(req, options.believes));
    const byIp = limiters.tokenPerIp.take(address);
    // Not logged: a flood of 429s would otherwise be a flood of log lines.
    if (!byIp.ok) throw rateLimited(byIp.retryAfterSeconds);

    const { params, repeated } = await readForm(req, res, options.bodyTimeoutMs);
    // RFC 8707 lets a client name several resources; this gateway has one.
    if (repeated.has("resource")) throw new OAuthHttpError(400, "invalid_target", "name one resource");
    refuseRepeated(repeated);

    const given = params.get("grant_type");
    if (given === undefined) throw invalidRequest("the grant_type parameter is required");
    if (!(GRANT_TYPES as readonly string[]).includes(given)) {
      throw new OAuthHttpError(400, "unsupported_grant_type", "this grant type is not supported");
    }
    const grantType = given as GrantType;

    let client;
    try {
      client = authenticateClient(req, params, store);
    } catch (err) {
      refused(grantType, "-", undefined, "client authentication failed");
      throw err;
    }
    const byClient = limiters.tokenPerClient.take(
      client.method === "none" ? `${client.clientId}|${address}` : client.clientId
    );
    if (!byClient.ok) throw rateLimited(byClient.retryAfterSeconds);

    if (!registeredGrants(store.getClient(client.clientId)).includes(grantType)) {
      refused(grantType, client.clientId, undefined, "the app did not register for this grant type");
      throw new OAuthHttpError(400, "unauthorized_client", "this app is not registered for this grant type");
    }

    if (grantType === "authorization_code") {
      const code = required(params, "code");
      const redirectUri = required(params, "redirect_uri");
      const verifier = required(params, "code_verifier");
      const result = store.exchangeAuthorizationCode({
        code,
        client_id: client.clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: params.get("resource")
      });
      if (!result.ok) {
        // Recorded only by the replay that ended the connection; later ones get the log line alone.
        if (result.reason === "code_reused" && result.revoked_now) {
          audit({ kind: "code_reused", clientId: client.clientId });
        }
        refused(
          grantType,
          client.clientId,
          code,
          result.reason === "code_reused"
            ? "code_reused: the code was already spent, so its connection has been revoked"
            : result.reason
        );
        throw refusal(EXCHANGE_ERRORS[result.reason]);
      }
      // After the answer: a failing audit log must never cost the app its tokens.
      sendGrant(res, result);
      audit({ kind: "token_issued", connection: result.connection });
      return;
    }

    const refreshToken = required(params, "refresh_token");
    const scope = params.get("scope");
    const result = store.refresh({
      refresh_token: refreshToken,
      client_id: client.clientId,
      resource: params.get("resource"),
      scopes: scope === undefined ? undefined : scope.split(" ")
    });
    if (!result.ok) {
      if (result.reason === "refresh_reuse" && result.revoked_now) {
        audit({ kind: "refresh_reused", clientId: client.clientId });
      }
      refused(
        grantType,
        client.clientId,
        refreshToken,
        result.reason === "refresh_reuse"
          ? "refresh_reuse: a spent refresh token came back, so its connection has been revoked"
          : result.reason
      );
      throw refusal(REFRESH_ERRORS[result.reason]);
    }
    sendGrant(res, result);
    audit({ kind: "token_refreshed", connection: result.connection });
  }

  return { path: OAUTH_ENDPOINT_PATHS.token, handle: oauthEndpoint(handle) };
}
