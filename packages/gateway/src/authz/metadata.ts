import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthorizationServerConfig } from "hmcp-core";
import type { ExtraRoute } from "../serve-http.js";

/**
 * The discovery documents that tell an AI app how to sign in to this gateway.
 *
 * An app that calls /mcp without a token is answered 401 with a
 * `WWW-Authenticate` header naming the first document below. From there it
 * learns which authorization server to use (this gateway, at its public URL),
 * fetches that server's own document, and from it the sign-in, token,
 * registration and revocation addresses. Two standards, one each:
 *
 *   - RFC 9728, OAuth 2.0 Protected Resource Metadata: what /mcp is, and who
 *     issues tokens for it.
 *   - RFC 8414, OAuth 2.0 Authorization Server Metadata: what that issuer
 *     supports and where its endpoints are.
 *
 * Every URL in them is built from the configured public URL, never from the
 * request: a request's Host header is chosen by whoever sends it, and a
 * document that echoed it back would tell an app to sign in somewhere else.
 *
 * Not served, on purpose: `/.well-known/openid-configuration`. That is the
 * OpenID Connect version of the second document, and it promises things this
 * gateway does not do (ID tokens, a userinfo endpoint, signing keys). The MCP
 * SDK's client tries it only after `/.well-known/oauth-authorization-server`
 * fails, and treats a 404 there as "try the next one", so leaving it to the
 * listener's ordinary 404 costs nothing and claims nothing.
 */

/** The one protected resource: the MCP endpoint. */
export const MCP_PATH = "/mcp";

/** RFC 9728's document, at its root form and at the path-aware form for /mcp (section 3.1). */
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
export const PROTECTED_RESOURCE_METADATA_MCP_PATH = `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`;
/** RFC 8414's document. The issuer has no path, so this is its only form. */
export const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";

/** Where the authorization server's endpoints live. */
export const OAUTH_ENDPOINT_PATHS = {
  authorize: "/oauth/authorize",
  /** Where the sign-in page posts the person's choice. Not in the discovery document: only the page uses it. */
  decision: "/oauth/authorize/decision",
  token: "/oauth/token",
  register: "/oauth/register",
  revoke: "/oauth/revoke"
} as const;

/** The scope an agent's token must carry to use /mcp. */
export const MCP_SCOPE = "mcp";
/** Asked for by an app that wants a refresh token; granted alongside `mcp`. */
export const OFFLINE_ACCESS_SCOPE = "offline_access";

/**
 * How long a client or proxy may keep a document. Short, because what they
 * say changes on a restart with a different policy (registration on or off),
 * and a stale copy would send apps to an endpoint that is no longer there.
 */
export const METADATA_CACHE_CONTROL = "public, max-age=300";

const CLIENT_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];

/** The issuer: the public URL's origin, with no trailing slash. One spelling everywhere. */
export function issuerOf(publicUrl: URL): string {
  return publicUrl.origin;
}

/** The resource every token is issued for and checked against. */
export function resourceOf(publicUrl: URL): string {
  return `${publicUrl.origin}${MCP_PATH}`;
}

/** The address of the protected resource document, as the 401's header names it. */
export function resourceMetadataUrlOf(publicUrl: URL): string {
  return `${publicUrl.origin}${PROTECTED_RESOURCE_METADATA_MCP_PATH}`;
}

/** RFC 9728 Protected Resource Metadata for /mcp. */
export function protectedResourceMetadata(publicUrl: URL, resourceName: string): Record<string, unknown> {
  return {
    resource: resourceOf(publicUrl),
    authorization_servers: [issuerOf(publicUrl)],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: resourceName
  };
}

/**
 * RFC 8414 Authorization Server Metadata for this gateway's own sign-in.
 *
 * `cimdServed` says whether the sign-in page can actually accept an app named
 * by a metadata document (an https `client_id`). It cannot yet: fetching
 * those documents is a later change. Until it can, the document does not
 * offer it, even with `cimd.enabled` on, because an app that sees the offer
 * may prefer it over registering, and would then meet a page saying it is not
 * supported. The later change passes true.
 */
export function authorizationServerMetadata(
  config: Pick<AuthorizationServerConfig, "dcr" | "cimd">,
  publicUrl: URL,
  cimdServed = false
): Record<string, unknown> {
  const at = (path: string) => `${publicUrl.origin}${path}`;
  return {
    issuer: issuerOf(publicUrl),
    authorization_endpoint: at(OAUTH_ENDPOINT_PATHS.authorize),
    token_endpoint: at(OAUTH_ENDPOINT_PATHS.token),
    // Absent, not null, when apps may not register themselves: its presence is the offer.
    ...(config.dcr.enabled ? { registration_endpoint: at(OAUTH_ENDPOINT_PATHS.register) } : {}),
    revocation_endpoint: at(OAUTH_ENDPOINT_PATHS.revoke),
    scopes_supported: [MCP_SCOPE, OFFLINE_ACCESS_SCOPE],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
    // draft-ietf-oauth-client-id-metadata-document: an app may be named by an https URL it serves.
    ...(config.cimd.enabled && cimdServed ? { client_id_metadata_document_supported: true } : {}),
    /*
     * RFC 9207: every redirect from the sign-in page back to the app, success
     * or error, carries `iss`, so an app talking to several authorization
     * servers can tell which one answered (a defence against mix-up attacks).
     */
    authorization_response_iss_parameter_supported: true
  };
}

/**
 * One document as a route answering GET and HEAD (Node sends no body for
 * HEAD), and 405 to anything else.
 *
 * Not `originExempt`. Only a browser sends `Origin`, and a page could not
 * read the answer anyway: this gateway sends no CORS headers on any route.
 * The AI apps this is for (claude.ai, ChatGPT) fetch these from their own
 * servers, which send no `Origin`. An operator who wants a browser-based
 * client already has to name its origin with --allow-origin for /mcp, and that
 * covers these routes too.
 */
function documentRoute(path: string, body: Record<string, unknown>): ExtraRoute {
  const text = JSON.stringify(body, null, 2);
  return {
    path,
    handle(req: IncomingMessage, res: ServerResponse): boolean {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "method-not-allowed", message: "this route accepts GET and HEAD" } }, null, 2));
        return true;
      }
      res.setHeader("Cache-Control", METADATA_CACHE_CONTROL);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(text);
      return true;
    }
  };
}

/**
 * The three discovery routes. The protected resource document is served at
 * both of RFC 9728's forms: the path-aware one is the exact address for /mcp,
 * and the root one is the fallback the MCP SDK and other clients try when the
 * first is missing.
 *
 * The root document deliberately says `resource: "<origin>/mcp"`, not
 * `"<origin>"`. Read strictly, RFC 9728 section 3.3 ties the document at the
 * root address to the resource `<origin>`. But this gateway protects exactly
 * one resource, /mcp, and every token it issues is bound to that string; a
 * root document naming `<origin>` would tell a client to ask for tokens for
 * a resource that does not exist here, and those tokens would then be refused
 * at /mcp as `wrong_resource`. Clients that fall back to the root address
 * (the MCP SDK among them) accept a resource that the server URL starts
 * with, so they get the one answer that works.
 */
export function metadataRoutes(
  config: Pick<AuthorizationServerConfig, "dcr" | "cimd">,
  publicUrl: URL,
  resourceName: string,
  cimdServed = false
): ExtraRoute[] {
  const resource = protectedResourceMetadata(publicUrl, resourceName);
  return [
    documentRoute(PROTECTED_RESOURCE_METADATA_MCP_PATH, resource),
    documentRoute(PROTECTED_RESOURCE_METADATA_PATH, resource),
    documentRoute(AUTHORIZATION_SERVER_METADATA_PATH, authorizationServerMetadata(config, publicUrl, cimdServed))
  ];
}
