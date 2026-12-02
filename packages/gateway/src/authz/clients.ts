import type { IncomingMessage } from "node:http";
import type { OAuthStore } from "hmcp-core";
import { invalidClient, invalidRequest, type OAuthParams } from "./http.js";

/**
 * Client authentication at the token and revocation endpoints: which app is
 * calling, and is it really that app.
 *
 * Three methods, the ones the discovery document advertises:
 *
 *   - `none`: a public app (one that cannot keep a secret, like a desktop or
 *     browser app) names itself with `client_id` in the body. Nothing is
 *     proven; PKCE and the bound redirect address are what protect its codes.
 *   - `client_secret_post`: `client_id` and `client_secret` in the body.
 *   - `client_secret_basic`: `Authorization: Basic base64(id:secret)`, where
 *     the id and the secret are each form-encoded first (RFC 6749 section
 *     2.3.1), so a secret with ":" or "%" in it survives.
 *
 * Exactly one method per request (RFC 6749 section 2.3): a Basic header and a
 * `client_secret` in the body together are refused, as `invalid_request`.
 * A `client_id` in the body beside a Basic header is accepted only if it
 * names the same app.
 *
 * The secret is checked by the store, in constant time over its hash. An app
 * registered with a secret must present it, by either secret method; an app
 * registered without one must not present one. Every failure is the same
 * `invalid_client`, so the answer does not say whether the app exists.
 */

export interface AuthenticatedClient {
  readonly clientId: string;
  readonly method: "none" | "client_secret_post" | "client_secret_basic";
}

/** The longest client id or secret read. Ours are about 40 characters; CIMD ids are URLs. */
const MAX_CREDENTIAL = 2048;

const BASIC = /^basic +([A-Za-z0-9+/]+={0,2})$/i;

/** Form-decoding of one half of a Basic credential, or undefined when it is not valid. */
function formDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

/**
 * The id and secret in a Basic header, decoded, or a refusal. Undefined when
 * there is no Authorization header at all.
 */
function basicCredentials(req: IncomingMessage): { id: string; secret: string } | undefined {
  const all = req.headersDistinct?.["authorization"] ?? [];
  if (all.length === 0) return undefined;
  if (all.length > 1) throw invalidRequest("send one Authorization header, not several");
  const raw = all[0]!.trim();
  if (raw === "") return undefined;
  const match = BASIC.exec(raw);
  if (!match) throw invalidClient("client authentication failed");
  const decoded = Buffer.from(match[1]!, "base64");
  // Strict UTF-8: a credential that does not decode cleanly is not one we issued.
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch {
    throw invalidClient("client authentication failed");
  }
  const colon = text.indexOf(":");
  if (colon === -1) throw invalidClient("client authentication failed");
  const id = formDecode(text.slice(0, colon));
  const secret = formDecode(text.slice(colon + 1));
  if (id === undefined || secret === undefined || id === "" || secret === "") {
    throw invalidClient("client authentication failed");
  }
  return { id, secret };
}

/** Authenticates the calling app, or throws the OAuth error that says why not. */
export function authenticateClient(
  req: IncomingMessage,
  params: OAuthParams,
  store: Pick<OAuthStore, "authenticateClient">
): AuthenticatedClient {
  const basic = basicCredentials(req);
  const bodyId = params.get("client_id");
  const bodySecret = params.get("client_secret");

  let clientId: string;
  let secret: string | undefined;
  let method: AuthenticatedClient["method"];
  if (basic) {
    if (bodySecret !== undefined) {
      throw invalidRequest("use one client authentication method: a Basic header or client_secret, not both");
    }
    if (bodyId !== undefined && bodyId !== basic.id) {
      throw invalidRequest("the client_id in the body does not match the Authorization header");
    }
    clientId = basic.id;
    secret = basic.secret;
    method = "client_secret_basic";
  } else {
    if (bodyId === undefined) throw invalidClient("client authentication failed");
    clientId = bodyId;
    secret = bodySecret;
    method = bodySecret === undefined ? "none" : "client_secret_post";
  }
  if (clientId.length > MAX_CREDENTIAL || (secret !== undefined && secret.length > MAX_CREDENTIAL)) {
    throw invalidClient("client authentication failed");
  }
  if (!store.authenticateClient(clientId, secret)) throw invalidClient("client authentication failed");
  return { clientId, method };
}
