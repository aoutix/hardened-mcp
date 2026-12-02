import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { ACCESS_TOKEN_PREFIX, normalizeTenantKey, type OAuthStore, type OAuthVerifyFailure } from "hmcp-core";
import type { CallerAuthentication, CallerAuthenticator } from "../serve-http.js";
import type { GatewayAuthExtra } from "../gateway.js";
import { MCP_SCOPE, resourceMetadataUrlOf, resourceOf } from "./metadata.js";

/**
 * Checking the tokens this gateway's own sign-in issued, on every request to
 * /mcp.
 *
 * With the authorization server on, this is the only way in: startup refuses
 * the shared token (HMCP_GATEWAY_TOKEN) and a verified tenant token beside it.
 * So every request is answered here, one of four ways:
 *
 *   - a live `hmcp_at_` token for this gateway's /mcp, carrying the `mcp`
 *     scope: let in, as the connection's tenant and `oauth:<person>`;
 *   - no token: 401, pointing at the discovery document so the app can start
 *     a sign-in. RFC 6750 section 3.1 says to leave out `error=` here;
 *   - more than one Authorization header: 400 `invalid_request`, since which
 *     one counts would otherwise depend on whatever reads the headers;
 *   - any other token (unknown, expired, revoked, issued for another
 *     resource, not one of ours, or not written as `Bearer <token>`): 401
 *     `invalid_token`, pointing at the same document, so the app signs in
 *     again.
 *
 * A token that is not ours is refused here rather than handed on ("not-mine")
 * because nothing behind this would check it: the listener's own fallback is
 * a bare 401 with no `resource_metadata`, which leaves an app holding an old
 * or foreign token with no way to find the sign-in. One answer for every bad
 * token also says nothing about which tokens this gateway issues.
 *
 * Only the header is read (`bearer_methods_supported: ["header"]`): a token
 * in the query string (`?access_token=`) counts as no token, because URLs end
 * up in proxy logs and browser history.
 *
 * A valid token without the `mcp` scope is a 403 `insufficient_scope`
 * (RFC 6750 section 3.1): signing in again with the same app would not help
 * unless it asks for the scope.
 *
 * The token is never logged. A refused `hmcp_` token is logged with an 8-hex
 * fingerprint: an HMAC under a key made fresh for each process, so two log
 * lines about one token can be matched, but the fingerprint cannot be checked
 * against a token (or a database row) by anyone reading the log. Anything
 * else is logged as "-".
 */

export interface OAuthAuthenticatorOptions {
  /** Where refusals are logged. Defaults to stderr. */
  readonly log?: (line: string) => void;
}

/** The longest actor kept, matching the listener's own cap. */
const MAX_ACTOR = 128;

/** Made once per process and never written anywhere. */
const FINGERPRINT_KEY = randomBytes(32);

/** A short name for a token, for the log: an HMAC under this process's own key. Never the token. */
export function tokenFingerprint(token: string): string {
  return createHmac("sha256", FINGERPRINT_KEY).update(token, "utf8").digest("hex").slice(0, 8);
}

/** Control characters and runs of whitespace flattened to one space, trimmed. */
function flat(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * `oauth:<person>`, flattened to one line and capped: the person the connect
 * code was made for, as the store keeps it. Only when that is blank does the
 * connection's label stand in, and then its id, so the actor is never just
 * "oauth:". The label also goes into the record as `via.label`.
 */
export function oauthActor(actor: string, label: string, connectionId: string): string {
  const name = flat(actor) || flat(label) || flat(connectionId);
  const full = `oauth:${name}`;
  return full.length > MAX_ACTOR ? `${full.slice(0, MAX_ACTOR - 1)}…` : full;
}

/** RFC 6750 section 2.1: `Bearer`, one or more spaces, then a b64token. */
const BEARER = /^bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

type Presented =
  | { readonly kind: "none" }
  | { readonly kind: "duplicate" }
  | { readonly kind: "malformed" }
  | { readonly kind: "token"; readonly token: string };

/** What the request's Authorization header holds. */
function presented(req: IncomingMessage): Presented {
  const all = req.headersDistinct?.["authorization"];
  if (all && all.length > 1) return { kind: "duplicate" };
  const raw = all?.[0] ?? req.headers.authorization;
  if (raw === undefined || raw.trim() === "") return { kind: "none" };
  const match = BEARER.exec(raw.trim());
  return match ? { kind: "token", token: match[1]! } : { kind: "malformed" };
}

/** An authenticator for /mcp backed by the sign-in store. */
export function oauthAuthenticator(
  store: Pick<OAuthStore, "verifyAccessToken">,
  publicUrl: URL,
  options: OAuthAuthenticatorOptions = {}
): CallerAuthenticator {
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const resource = resourceOf(publicUrl);
  const metadata = resourceMetadataUrlOf(publicUrl);

  const challenge = (error?: "invalid_request" | "invalid_token" | "insufficient_scope") =>
    `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${metadata}", scope="${MCP_SCOPE}"`;

  const signInFirst: CallerAuthentication = {
    kind: "refused",
    status: 401,
    message: "this gateway requires a sign-in; connect this app to it to get a token",
    wwwAuthenticate: challenge()
  };
  const duplicate: CallerAuthentication = {
    kind: "refused",
    status: 400,
    code: "invalid_request",
    message: "send one Authorization header, not several",
    wwwAuthenticate: challenge("invalid_request")
  };
  const invalid: CallerAuthentication = {
    kind: "refused",
    status: 401,
    code: "invalid_token",
    message: "this token is not valid for this gateway; sign in again",
    wwwAuthenticate: challenge("invalid_token")
  };

  /** Logs a refusal. Only a token of ours gets a fingerprint; anything else is "-". */
  const refuse = (req: IncomingMessage, url: URL, fingerprint: string, why: string) => {
    log(`[hmcp-gateway] refused a token (fingerprint ${fingerprint}) on ${req.method} ${url.pathname}: ${why}`);
  };

  return async (req, url) => {
    const given = presented(req);
    switch (given.kind) {
      case "none":
        return signInFirst;
      case "duplicate":
        refuse(req, url, "-", "more than one Authorization header");
        return duplicate;
      case "malformed":
        refuse(req, url, "-", "malformed");
        return invalid;
      case "token":
        break;
    }
    const token = given.token;
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) {
      refuse(req, url, "-", "not-ours");
      return invalid;
    }

    const result = store.verifyAccessToken(token, resource);
    if (!result.ok) {
      refuse(req, url, tokenFingerprint(token), result.reason satisfies OAuthVerifyFailure);
      return invalid;
    }

    if (!result.scopes.includes(MCP_SCOPE)) {
      refuse(req, url, tokenFingerprint(token), `it does not carry the ${MCP_SCOPE} scope`);
      return {
        kind: "refused",
        status: 403,
        code: "insufficient_scope",
        message: `this token does not carry the ${MCP_SCOPE} scope, which /mcp requires`,
        wwwAuthenticate: challenge("insufficient_scope")
      };
    }

    /*
     * The store keeps the tenant as the console wrote it; the listener wants
     * the one spelling `normalizeTenantKey` gives. Stage 1 is single-tenant,
     * so this is "" (no tenant). A value that cannot be normalised is a bad
     * row, not a bad request, and is thrown: a 500, with the reason logged.
     */
    const tenant = normalizeTenantKey(result.tenant);
    const extra: GatewayAuthExtra = {
      tenant,
      actor: oauthActor(result.actor, result.label, result.connectionId),
      connection: result.connectionId,
      client_id: result.clientId,
      label: result.label
    };
    return {
      kind: "authenticated",
      auth: {
        token,
        clientId: result.clientId,
        scopes: result.scopes,
        expiresAt: Math.floor(result.expiresAt / 1000),
        resource: new URL(resource),
        // Spread: an interface has no index signature, and AuthInfo's `extra` wants one.
        extra: { ...extra }
      }
    };
  };
}
