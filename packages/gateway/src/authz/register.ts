import type { IncomingMessage, ServerResponse } from "node:http";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  exactRedirectUriMatch,
  hasUserInfo,
  type AuthorizationServerConfig,
  type OAuthClientAuthMethod,
  type OAuthStore,
  type RedirectUriMatcher
} from "hmcp-core";
import type { ExtraRoute } from "../serve-http.js";
import {
  OAuthHttpError,
  clientAddress,
  oauthEndpoint,
  rateLimitKey,
  rateLimited,
  readJsonObject,
  requirePost,
  sendOAuthJson
} from "./http.js";
import { OAUTH_ENDPOINT_PATHS } from "./metadata.js";
import type { OAuthRateLimiters } from "./ratelimit.js";
import type { OAuthAuditSink } from "./audit.js";

/**
 * POST /oauth/register (RFC 7591, dynamic client registration): an AI app
 * that has never seen this gateway registers itself and gets a `client_id`.
 * Served only when the policy's `authorization_server.dcr.enabled` is on;
 * otherwise the path is the listener's ordinary 404, and the discovery
 * document does not name it.
 *
 * Anyone can call it, so what it accepts is narrow:
 *
 *   - Every `redirect_uris` entry must be on the policy's
 *     `authorization_server.redirect_uris` list, exactly as written there.
 *     This list is what keeps a sign-in from sending its code anywhere the
 *     operator did not choose. With `allow_loopback_redirects` on, an
 *     `http://` address on this machine (127.0.0.1, [::1] or localhost) is
 *     also accepted, at any port and path: a desktop app listens on a port
 *     it picks when it starts (RFC 8252 section 7.3). Anything else is
 *     `invalid_redirect_uri`.
 *   - `token_endpoint_auth_method` is `none`, `client_secret_post` or
 *     `client_secret_basic`. Left out, it is `client_secret_basic`, RFC
 *     7591's default, and a secret is issued.
 *   - `grant_types` only `authorization_code` and `refresh_token`, and must
 *     include the first. Left out, it is both: the apps this is for expect a
 *     refresh token, and the token endpoint gives one only to an app
 *     registered for it. `response_types` only `code`.
 *
 * **Only these fields are kept**, and nothing else an app sends is stored or
 * echoed (`jwks`, `jwks_uri`, `software_statement`, `contacts` and anything
 * unknown are dropped). Every value here may later be shown to a person on
 * the consent page, so each is narrowed first:
 *
 *   - `client_name`: control, format and bidirectional-override characters
 *     removed (so a name cannot reorder or hide what is around it), then at
 *     most 100 characters, else `invalid_client_metadata`. Empty afterwards,
 *     it is dropped. It is still just what the app says it is called.
 *   - `client_uri`, `logo_uri`, `tos_uri`, `policy_uri`: kept only as an
 *     https URL without a user name or password; anything else (javascript:,
 *     data:, file:, http:) is dropped rather than refused.
 *   - `scope`: only `mcp` and `offline_access` are kept; with neither, dropped.
 *
 * The answer is 201 with the client information: `client_id`, the
 * `client_secret` only for an app that uses one (with
 * `client_secret_expires_at: 0`, never expiring), `client_id_issued_at`, and
 * exactly the metadata stored.
 *
 * The store keeps at most `dcr.max_unused_clients` apps that never finished a
 * sign-in. Past that, registration is answered 429 (see `REGISTRATION_FULL`).
 */

export interface RegisterEndpointOptions {
  readonly limiters: Pick<OAuthRateLimiters, "registerPerIp">;
  /** Whether a peer's `X-Forwarded-For` is believed (see `proxyTrust`). */
  readonly believes: (peer: string) => boolean;
  readonly log: (line: string) => void;
  readonly audit: OAuthAuditSink;
  readonly bodyTimeoutMs?: number;
}

const AUTH_METHODS: readonly OAuthClientAuthMethod[] = ["none", "client_secret_post", "client_secret_basic"];
const GRANT_TYPES = ["authorization_code", "refresh_token"];

/** The metadata fields kept. Everything else is dropped. */
const KEPT_FIELDS = [
  "redirect_uris",
  "token_endpoint_auth_method",
  "grant_types",
  "response_types",
  "client_name",
  "scope",
  "client_uri",
  "logo_uri",
  "tos_uri",
  "policy_uri"
] as const;
const URI_FIELDS = ["client_uri", "logo_uri", "tos_uri", "policy_uri"] as const;
/** The scopes an app may name. The same two the discovery document lists. */
const KNOWN_SCOPES = ["mcp", "offline_access"];
/** The longest `client_name` kept, in characters. */
export const MAX_CLIENT_NAME = 100;
const MAX_URI = 2048;

/** Control, format (bidirectional overrides and isolates among them) and line/paragraph separators. */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** The value as an https URL to keep, or undefined to drop it. */
function httpsUri(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_URI) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || hasUserInfo(value)) return undefined;
  return url.href;
}

/** The hosts a loopback redirect may use, as the policy's redirect check names them. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The URL, when `raw` is a plain `http://` address on this machine written
 * exactly as a parser would write it (no fragment, user name or password), or
 * undefined.
 */
function loopbackRedirect(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return undefined;
  if (url.href !== raw || raw.includes("#") || url.username !== "" || url.password !== "" || hasUserInfo(raw)) {
    return undefined;
  }
  return url;
}

/** True when a self-registering app may use this redirect address. */
export function redirectUriAllowed(
  config: Pick<AuthorizationServerConfig, "redirect_uris" | "allow_loopback_redirects">,
  raw: string
): boolean {
  if (config.redirect_uris.includes(raw)) return true;
  return config.allow_loopback_redirects && loopbackRedirect(raw) !== undefined;
}

/**
 * The store's redirect check when `allow_loopback_redirects` is on: an exact
 * match, or, for a loopback address, the same scheme, host, path and query
 * with any port (RFC 8252 section 7.3). The sign-in page (./authorize.ts) uses it when
 * an app starts a sign-in with a port other than the one it registered.
 */
export function loopbackRedirectMatcher(registered: readonly string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  const p = loopbackRedirect(presented);
  if (!p) return false;
  return registered.some((r) => {
    const u = loopbackRedirect(r);
    return u !== undefined && u.hostname === p.hostname && u.pathname === p.pathname && u.search === p.search;
  });
}

/** The redirect check the store should use for this policy. */
export function redirectUriMatcherFor(
  config: Pick<AuthorizationServerConfig, "allow_loopback_redirects">
): RedirectUriMatcher {
  return config.allow_loopback_redirects ? loopbackRedirectMatcher : exactRedirectUriMatch;
}

/**
 * How long a caller refused by the store's cap is told to wait. Unused apps
 * are removed a day after they registered, at the next registration, so room
 * appears at some point within a day; an hour is a reasonable next try.
 */
const REGISTRATION_FULL_RETRY_SECONDS = 3600;

function badMetadata(description: string): OAuthHttpError {
  return new OAuthHttpError(400, "invalid_client_metadata", description);
}

function badRedirect(): OAuthHttpError {
  return new OAuthHttpError(400, "invalid_redirect_uri", "a redirect URI is not one this gateway allows");
}

export function registerRoute(
  config: Pick<AuthorizationServerConfig, "redirect_uris" | "allow_loopback_redirects" | "dcr">,
  store: Pick<OAuthStore, "registerClient">,
  options: RegisterEndpointOptions
): ExtraRoute {
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requirePost(req);
    const byIp = options.limiters.registerPerIp.take(rateLimitKey(clientAddress(req, options.believes)));
    if (!byIp.ok) throw rateLimited(byIp.retryAfterSeconds);

    const body = await readJsonObject(req, res, options.bodyTimeoutMs);
    // Only the kept fields go any further; URLs that are not https are dropped before validation.
    const picked: Record<string, unknown> = {};
    for (const field of KEPT_FIELDS) if (Object.hasOwn(body, field)) picked[field] = body[field];
    const uris: Record<string, string> = {};
    for (const field of URI_FIELDS) {
      const uri = httpsUri(picked[field]);
      delete picked[field];
      if (uri !== undefined) uris[field] = uri;
    }
    if (picked["scope"] !== undefined && typeof picked["scope"] !== "string") delete picked["scope"];
    const parsed = OAuthClientMetadataSchema.safeParse(picked);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "redirect_uris")) throw badRedirect();
      throw badMetadata("the client metadata is not valid");
    }
    const metadata = parsed.data;

    if (metadata.redirect_uris.length === 0) throw badRedirect();
    if (!metadata.redirect_uris.every((uri) => redirectUriAllowed(config, uri))) {
      options.log(`[hmcp-gateway] refused a registration: a redirect URI is not on authorization_server.redirect_uris`);
      throw badRedirect();
    }

    const method = (metadata.token_endpoint_auth_method ?? "client_secret_basic") as OAuthClientAuthMethod;
    if (!AUTH_METHODS.includes(method)) throw badMetadata("token_endpoint_auth_method is not supported");
    const grantTypes = metadata.grant_types ?? ["authorization_code", "refresh_token"];
    if (!grantTypes.every((g) => GRANT_TYPES.includes(g)) || !grantTypes.includes("authorization_code")) {
      throw badMetadata("grant_types may be authorization_code and refresh_token only");
    }
    const responseTypes = metadata.response_types ?? ["code"];
    if (responseTypes.length === 0 || !responseTypes.every((r) => r === "code")) {
      throw badMetadata("response_types may be code only");
    }

    let name: string | undefined;
    if (metadata.client_name !== undefined) {
      name = metadata.client_name.replace(UNSHOWABLE, "").trim();
      if ([...name].length > MAX_CLIENT_NAME) throw badMetadata(`client_name may be at most ${MAX_CLIENT_NAME} characters`);
    }
    const scopes = (metadata.scope ?? "").split(" ").filter((s) => KNOWN_SCOPES.includes(s));
    const scope = [...new Set(scopes)].join(" ");

    const stored = {
      redirect_uris: metadata.redirect_uris,
      token_endpoint_auth_method: method,
      grant_types: grantTypes,
      response_types: responseTypes,
      ...(name ? { client_name: name } : {}),
      ...(scope ? { scope } : {}),
      ...uris
    };
    const result = store.registerClient({
      kind: "dcr",
      metadata: stored,
      redirect_uris: metadata.redirect_uris,
      auth_method: method
    });
    if (!result.ok) {
      switch (result.reason) {
        case "too_many_unused_clients":
          /*
           * 429, not 400. Nothing is wrong with this request, and the same
           * request can succeed later, once unused registrations age out; a
           * 400 would tell a well-behaved client to give up for good. The
           * operator is told, since only they can raise the cap.
           */
          options.log(
            `[hmcp-gateway] refused a registration: the sign-in store already holds ` +
              `authorization_server.dcr.max_unused_clients (${config.dcr.max_unused_clients}) apps that never ` +
              `finished a sign-in. They are removed a day after they registered; raise the setting if real ` +
              `apps are being turned away.`
          );
          throw new OAuthHttpError(
            429,
            "temporarily_unavailable",
            "registration is temporarily unavailable; try again later",
            { "Retry-After": String(REGISTRATION_FULL_RETRY_SECONDS) }
          );
        case "too_large":
          throw badMetadata("the client metadata is too large");
        default:
          // Only a metadata-document registration can fail these ways.
          throw new Error(`the sign-in store refused a self-registration as ${result.reason}`);
      }
    }

    const { client } = result;
    sendOAuthJson(res, 201, {
      ...stored,
      client_id: client.client_id,
      client_id_issued_at: Math.floor(client.created_at / 1000),
      ...(result.client_secret !== undefined
        ? { client_secret: result.client_secret, client_secret_expires_at: 0 }
        : {})
    });
    // After the answer, so a failing audit log cannot lose the app its registration.
    options.audit({ kind: "client_registered", clientId: client.client_id, method });
  }

  return { path: OAUTH_ENDPOINT_PATHS.register, handle: oauthEndpoint(handle) };
}
