import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AUTH_TX_TTL_MS,
  OAUTH_LIMITS,
  type AuthorizationServerConfig,
  type OAuthAuthTx,
  type OAuthAuthTxFailure,
  type OAuthClient,
  type OAuthStore
} from "hmcp-core";
import type { ExtraRoute } from "../serve-http.js";
import type { OAuthAuditSink } from "./audit.js";
import { renderConsentPage, renderMessagePage, sendPage, shownClientName } from "./consent-page.js";
import { BodyTimeout, OAuthHttpError, clientAddress, rateLimitKey, readForm } from "./http.js";
import { RateLimiter } from "./ratelimit.js";
import { MCP_SCOPE, OAUTH_ENDPOINT_PATHS, OFFLINE_ACCESS_SCOPE, issuerOf, resourceOf } from "./metadata.js";
import type { OAuthRateLimiters } from "./ratelimit.js";
import { redirectUriAllowed, redirectUriMatcherFor } from "./register.js";

/**
 * The sign-in itself, in a person's browser: GET /oauth/authorize draws the
 * consent page, and the page posts the person's choice to
 * POST /oauth/authorize/decision. This is the authorization endpoint of
 * OAuth 2.1, as the MCP authorization spec uses it, with the checks RFC 9700
 * (OAuth security best practice) asks for.
 *
 * **Two kinds of error, and which one is used when.** Until the app and the
 * address it wants the person sent back to have both been checked, nothing
 * the request says can be trusted to redirect to: a redirect then would let
 * anyone use this gateway to bounce a person to any site (an open redirect).
 * So every error up to that point is a page, shown to the person here. After
 * it, errors go back to the app, as RFC 6749 section 4.1.2.1 describes:
 * `error`, `error_description` (fixed text, never anything the caller sent),
 * `state` as the app sent it, and `iss`, this gateway's issuer (RFC 9207), on
 * every one, success included.
 *
 * **What a request must say.** `client_id`, an app this gateway knows;
 * `redirect_uri`, one the app registered (exactly, or any port of a loopback
 * one it registered when `allow_loopback_redirects` is on) and that the
 * policy still allows; `response_type=code`; `code_challenge` with
 * `code_challenge_method=S256` (PKCE, required for every app). `scope` is
 * optional, at most `mcp` and `offline_access`, and defaults to `mcp`; `mcp`
 * is always granted, since a connection is for /mcp and nothing else.
 * `resource` (RFC 8707) is optional and, if given, must be exactly this
 * gateway's /mcp address. `state` is passed back unchanged, up to 512
 * characters. Anything else is ignored, as RFC 6749 asks. A parameter given
 * twice is refused.
 *
 * **Binding the page to one browser.** Opening the page starts a sign-in in
 * the store, which hands back a secret once. The secret goes into a cookie:
 *
 *   - named `__Host-hmcp_tx` behind https. The `__Host-` prefix makes the
 *     browser refuse the cookie unless it is `Secure`, has `Path=/` and no
 *     `Domain`, so no other site or subdomain can set or overwrite it.
 *   - named `hmcp_tx`, without `Secure`, when the public URL is plain http,
 *     which startup allows only for localhost, 127.0.0.1 and [::1], and only
 *     with a loopback bind. A `__Host-` cookie must be `Secure`, and not
 *     every browser (Safari) keeps a `Secure` cookie from a plain-http page,
 *     even on localhost; a local test would then fail at the last step for a
 *     reason nobody could see. Over loopback there is no network to protect
 *     the cookie from.
 *
 *     **Known limit of that case:** browsers do not separate cookies by port.
 *     Any other web page served from the same host name on another port
 *     (say, a dev server on http://localhost:3000) can read this cookie with
 *     script if it is not HttpOnly (it is), and can set or overwrite one of
 *     the same name, which `__Host-` would have prevented. The worst that
 *     does is break a sign-in in progress (it then reads as expired): the
 *     cookie alone cannot finish one, since that needs the page's form token
 *     and a connect code too. Behind https this does not arise.
 *   - `HttpOnly`, so no script can read it (the page has no script anyway);
 *   - `SameSite=Strict`: the browser sends it only on requests that start
 *     from this gateway's own pages. The one request that needs it is the
 *     page's own form, so Strict costs nothing, and a form on another site
 *     posting here arrives without it.
 *   - `Max-Age` of the sign-in's ten minutes, and cleared after a decision.
 *
 * The page also carries a form token derived from that secret (a hash, so
 * it reveals nothing about it), which the form must send back. And the
 * decision endpoint checks that `Origin` is exactly this gateway's, itself,
 * since the listener's general `Origin` refusal is turned off for it (a
 * browser posting a form always sends `Origin`).
 *
 * One sign-in per browser at a time: opening a second sign-in page replaces
 * the cookie, and the first page then says it has expired.
 *
 * **Apps named by a web address.** A `client_id` that is an https URL is an
 * app using a client ID metadata document, which this gateway would have to
 * fetch. That fetch is not built yet: such an app gets a page saying so.
 * `resolveMetadataDocumentClient` is where it will plug in.
 */

/** Looks up an app named by an https `client_id`, by fetching its metadata document. Not built yet. */
export type MetadataDocumentClientResolver = (clientId: string) => Promise<OAuthClient | undefined>;

export interface AuthorizeEndpointOptions {
  readonly limiters: Pick<OAuthRateLimiters, "authorizePerIp" | "decisionPerIp">;
  /** Whether a peer's `X-Forwarded-For` is believed (see `proxyTrust`). */
  readonly believes: (peer: string) => boolean;
  readonly log: (line: string) => void;
  readonly audit: OAuthAuditSink;
  /** What the page calls this toolbox: the gateway's name. */
  readonly toolboxName: string;
  readonly bodyTimeoutMs?: number;
  /** Absent until metadata documents are fetched; then such an app gets a "not supported yet" page. */
  readonly resolveMetadataDocumentClient?: MetadataDocumentClientResolver;
  /** The clock for the audit allowance below, in epoch ms. For tests. */
  readonly now?: () => number;
}

/**
 * How many Deny and lockout records one caller address may add to the audit
 * log per hour. Those records are written for someone who has not signed in
 * (no code worked), so without a cap anyone could grow a hash-chained log at
 * the speed of the rate limit. Past it, the event goes to the gateway's log
 * line only. A sign-in that succeeded is always recorded.
 */
export const REFUSAL_RECORDS_PER_HOUR = 10;

export type AuthorizeStore = Pick<OAuthStore, "getClient" | "createAuthTx" | "getAuthTx" | "completeSignIn" | "denySignIn">;

/** The cookie that binds a sign-in page to the browser that opened it. */
export function txCookieName(publicUrl: URL): string {
  return publicUrl.protocol === "https:" ? "__Host-hmcp_tx" : "hmcp_tx";
}

/**
 * The form token for a sign-in page: a hash of its cookie secret, under a
 * label of its own so it never equals the hash the store keeps. Anyone
 * without the cookie cannot make it.
 */
export function formTokenFor(cookieSecret: string): string {
  return createHash("sha256").update("hmcp-gateway consent form\u0000", "utf8").update(cookieSecret, "utf8").digest("base64url");
}

/** What the store mints: 256 bits, base64url. Anything else in the cookie is not ours. */
const COOKIE_SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;
/** An S256 challenge is the base64url of a SHA-256: exactly 43 characters. */
const S256_CHALLENGE_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const KNOWN_SCOPES = [MCP_SCOPE, OFFLINE_ACCESS_SCOPE];
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** The cookie's value, `undefined` when absent, or "duplicate" when sent twice (someone else set one). */
function readCookie(req: IncomingMessage, name: string): string | undefined | "duplicate" {
  const header = req.headers.cookie;
  if (typeof header !== "string") return undefined;
  let found: string | undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    if (found !== undefined) return "duplicate";
    found = part.slice(eq + 1).trim();
  }
  return found !== undefined && COOKIE_SECRET_FORMAT.test(found) ? found : undefined;
}

function cookieAttributes(secure: boolean): string {
  return `Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

function equalConstantTime(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Query parameters as RFC 6749 reads them: an empty value is absent, and a name given twice is noted. */
function queryParams(url: URL): { params: Map<string, string>; repeated: Set<string> } {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const params = new Map<string, string>();
  for (const [name, value] of url.searchParams) {
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
    if (value !== "") params.set(name, value);
  }
  return { params, repeated };
}

/**
 * `uri` with these parameters added to its query, leaving what is already
 * there exactly as written: the app compares its redirect address as a
 * string, and re-encoding its query could change it.
 */
function withParams(uri: string, params: ReadonlyArray<readonly [string, string | undefined]>): string {
  const query = new URLSearchParams();
  for (const [name, value] of params) if (value !== undefined) query.append(name, value);
  const sep = !uri.includes("?") ? "?" : /[?&]$/.test(uri) ? "" : "&";
  return `${uri}${sep}${query.toString()}`;
}

function redirect(res: ServerResponse, status: 302 | 303, location: string): void {
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.writeHead(status, { "Content-Length": "0" });
  res.end();
}

/** Plain-language pages, one per thing that can go wrong where a redirect would not be safe. */
const PAGES = {
  method: { title: "This address is for your browser", message: "Open it from the app you are connecting." },
  tooMany: {
    title: "Too many tries",
    message: "There have been too many sign-in attempts from your network. Wait a minute, then go back to the app and try again."
  },
  brokenLink: {
    title: "This sign-in link is broken",
    message: "The link that brought you here is missing something or has something twice. Go back to the app and start connecting again."
  },
  unknownApp: {
    title: "This toolbox does not know that app",
    message:
      "The app that sent you here is not registered with this toolbox, or its registration has been removed. Go back to the app and start connecting again."
  },
  metadataDocument: {
    title: "This app is not supported yet",
    message:
      "This app identifies itself by a web address, which this version of the toolbox doesn't support yet. Ask the person who runs this toolbox about updating it."
  },
  badRedirect: {
    title: "This sign-in was stopped",
    message:
      "The app asked for you to be sent back to an address this toolbox does not allow, so the sign-in was stopped here. Nothing was shared."
  },
  wrongOrigin: {
    title: "This form was not accepted",
    message:
      "It did not come from this toolbox's own sign-in page, so it was ignored. Go back to the app and start connecting again."
  },
  unreadable: {
    title: "This form could not be read",
    message: "Go back to the app and start connecting again."
  },
  expired: {
    title: "This sign-in page has expired",
    message:
      "It may have been open too long, replaced by a newer sign-in, or opened in a different browser. Go back to the app and start connecting again."
  },
  decided: {
    title: "This sign-in is already finished",
    message: "This page was already used. Go back to the app; if it is not connected, start connecting again."
  },
  locked: {
    title: "This sign-in page is locked",
    message: "Too many wrong connect codes were typed. Go back to the app and start connecting again, with a new code."
  },
  appChanged: {
    title: "The app changed while you were signing in",
    message: "Its registration was removed or changed, so this sign-in was stopped. Go back to the app and start connecting again."
  },
  noChoice: {
    title: "Choose Allow or Deny",
    message: "The form did not say which you chose. Go back to the app and start connecting again."
  }
} as const;

type PageKey = keyof typeof PAGES;

/** Why the connect code did not work, in plain words, with the tries left. */
function wrongCodeMessage(problem: string, attemptsLeft: number): string {
  const why =
    problem === "malformed"
      ? "That doesn't look like a connect code. It has 13 letters and digits, like ABCDE-FGHJK-MNP."
      : problem === "expired"
        ? "That code has expired. Ask for a new one."
        : problem === "used"
          ? "That code has already been used. Each code works once; ask for a new one."
          : "That code didn't work.";
  return `${why} ${attemptsLeft} ${attemptsLeft === 1 ? "try" : "tries"} left.`;
}

/** The two sign-in routes. */
export function authorizeRoutes(
  config: Pick<AuthorizationServerConfig, "redirect_uris" | "allow_loopback_redirects" | "cimd">,
  publicUrl: URL,
  store: AuthorizeStore,
  options: AuthorizeEndpointOptions
): ExtraRoute[] {
  const issuer = issuerOf(publicUrl);
  const resource = resourceOf(publicUrl);
  const cookieName = txCookieName(publicUrl);
  const secure = publicUrl.protocol === "https:";
  const matches = redirectUriMatcherFor(config);
  const { log } = options;
  /** Per caller address: how many more refusal records it may add this hour. */
  const refusalRecords = new RateLimiter({ limit: REFUSAL_RECORDS_PER_HOUR, windowMs: 3_600_000 }, options.now);

  /**
   * Records a Deny or a lockout, within the caller's hourly allowance; past
   * it, the log line alone says it happened.
   */
  function recordRefusal(kind: "signin_denied" | "signin_locked", clientId: string, callerKey: string): void {
    if (refusalRecords.take(callerKey).ok) {
      options.audit({ kind, clientId });
      return;
    }
    log(
      `[hmcp-gateway] sign-in page: ${kind === "signin_denied" ? "a person chose Deny" : "a sign-in was locked"} ` +
        `for app ${clientId}; not added to the audit log, since this address passed its ` +
        `${REFUSAL_RECORDS_PER_HOUR} such records this hour`
    );
  }

  function page(res: ServerResponse, status: number, key: PageKey, headers: Record<string, string> = {}): void {
    sendPage(res, status, (nonce) => renderMessagePage(nonce, PAGES[key]), { headers });
  }

  function setCookie(res: ServerResponse, secret: string): void {
    res.setHeader("Set-Cookie", `${cookieName}=${secret}; Max-Age=${Math.floor(AUTH_TX_TTL_MS / 1000)}; ${cookieAttributes(secure)}`);
  }

  function clearCookie(res: ServerResponse): void {
    res.setHeader("Set-Cookie", `${cookieName}=; Max-Age=0; ${cookieAttributes(secure)}`);
  }

  /** True when the policy still lets an app send a person back to this address. */
  function redirectStillAllowed(client: OAuthClient, redirectUri: string): boolean {
    return matches(client.redirect_uris, redirectUri) && redirectUriAllowed(config, redirectUri);
  }

  async function findClient(
    clientId: string
  ): Promise<{ kind: "found"; client: OAuthClient } | { kind: "metadata-document" } | { kind: "unknown" }> {
    const stored = store.getClient(clientId);
    if (stored) return { kind: "found", client: stored };
    let url: URL | undefined;
    try {
      url = new URL(clientId);
    } catch {
      url = undefined;
    }
    if (url?.protocol === "https:" && config.cimd.enabled) {
      // The seam for fetching metadata documents.
      if (!options.resolveMetadataDocumentClient) return { kind: "metadata-document" };
      const fetched = await options.resolveMetadataDocumentClient(clientId);
      return fetched ? { kind: "found", client: fetched } : { kind: "unknown" };
    }
    return { kind: "unknown" };
  }

  /** The consent page for one open sign-in, with an optional message about the last try. */
  function consent(res: ServerResponse, status: number, tx: Pick<OAuthAuthTx, "id" | "client_id" | "redirect_uri">, cookieSecret: string, problem?: string): void {
    const target = new URL(tx.redirect_uri);
    const client = store.getClient(tx.client_id);
    sendPage(
      res,
      status,
      (nonce) =>
        renderConsentPage(nonce, {
          toolboxName: options.toolboxName,
          redirectHost: target.host,
          redirectIsLoopback: LOOPBACK_HOSTNAMES.has(target.hostname),
          clientName: shownClientName(client?.metadata["client_name"]),
          txId: tx.id,
          formToken: formTokenFor(cookieSecret),
          action: OAUTH_ENDPOINT_PATHS.decision,
          problem
        }),
      { formTargets: [target.origin] }
    );
  }

  // --- GET /oauth/authorize -------------------------------------------------

  async function authorize(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== "GET") return page(res, 405, "method", { Allow: "GET" });
    const callerKey = rateLimitKey(clientAddress(req, options.believes));
    const byIp = options.limiters.authorizePerIp.take(callerKey);
    if (!byIp.ok) return page(res, 429, "tooMany", { "Retry-After": String(byIp.retryAfterSeconds) });

    const { params, repeated } = queryParams(url);
    if (repeated.has("client_id") || repeated.has("redirect_uri")) return page(res, 400, "brokenLink");

    const clientId = params.get("client_id");
    if (clientId === undefined) return page(res, 400, "brokenLink");
    const found = await findClient(clientId);
    if (found.kind === "metadata-document") return page(res, 400, "metadataDocument");
    if (found.kind === "unknown") return page(res, 400, "unknownApp");
    const client = found.client;

    const redirectUri = params.get("redirect_uri");
    if (redirectUri === undefined) return page(res, 400, "brokenLink");
    if (redirectUri.length > OAUTH_LIMITS.uri || !redirectStillAllowed(client, redirectUri)) {
      log(`[hmcp-gateway] sign-in page: refused a redirect address app ${client.client_id} did not register`);
      return page(res, 400, "badRedirect");
    }

    // From here on, the app and its address are known: errors go back to it.
    const rawState = params.get("state");
    const state = rawState !== undefined && rawState.length <= OAUTH_LIMITS.state ? rawState : undefined;
    const fail = (error: string, description: string) =>
      redirect(
        res,
        302,
        withParams(redirectUri, [
          ["error", error],
          ["error_description", description],
          ["state", state],
          ["iss", issuer]
        ])
      );

    if (rawState !== undefined && state === undefined) return fail("invalid_request", "the state parameter is too long");
    if (repeated.has("resource")) return fail("invalid_target", "only one resource may be requested");
    if (repeated.size > 0) return fail("invalid_request", "a parameter was given more than once");

    const responseType = params.get("response_type");
    if (responseType === undefined) return fail("invalid_request", "response_type is required");
    if (responseType !== "code") return fail("unsupported_response_type", "only response_type=code is supported");

    const challenge = params.get("code_challenge");
    if (challenge === undefined) return fail("invalid_request", "a PKCE code_challenge is required");
    if (params.get("code_challenge_method") !== "S256") {
      return fail("invalid_request", "code_challenge_method must be S256");
    }
    if (!S256_CHALLENGE_FORMAT.test(challenge)) return fail("invalid_request", "code_challenge is not an S256 challenge");

    const requested = (params.get("scope") ?? MCP_SCOPE).split(" ").filter((s) => s !== "");
    if (!requested.every((s) => KNOWN_SCOPES.includes(s))) {
      return fail("invalid_scope", "only the scopes mcp and offline_access can be requested");
    }
    // `mcp` always: the connection is for /mcp and nothing else.
    const scopes = KNOWN_SCOPES.filter((s) => s === MCP_SCOPE || requested.includes(s));

    const askedResource = params.get("resource");
    if (askedResource !== undefined && askedResource !== resource) {
      return fail("invalid_target", `the only resource this gateway signs in to is ${resource}`);
    }

    const created = store.createAuthTx({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      state: state ?? null,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
      scopes,
      // So one address cannot hold every open sign-in (max_open_sign_ins_per_ip).
      rate_key: callerKey
    });
    if (!created.ok) {
      switch (created.reason) {
        case "too_many_sign_ins":
        case "too_many_sign_ins_from_caller":
          return fail("temporarily_unavailable", "too many sign-ins are open; try again in a few minutes");
        case "unknown_client":
          return page(res, 400, "unknownApp");
        case "redirect_uri_not_registered":
          return page(res, 400, "badRedirect");
        case "invalid_scope":
          return fail("invalid_scope", "only the scopes mcp and offline_access can be requested");
        case "pkce_method":
        case "pkce_challenge":
          return fail("invalid_request", "code_challenge is not an S256 challenge");
        case "too_large":
          return fail("invalid_request", "a parameter is too long");
      }
    }

    setCookie(res, created.cookie_secret);
    consent(res, 200, { id: created.id, client_id: client.client_id, redirect_uri: redirectUri }, created.cookie_secret);
  }

  // --- POST /oauth/authorize/decision ----------------------------------------

  /** The page for a sign-in the store will not continue, clearing the cookie when it was this one's. */
  function txRefused(res: ServerResponse, reason: OAuthAuthTxFailure | "unknown_client" | "redirect_uri_not_registered"): void {
    switch (reason) {
      case "unknown":
      case "cookie_mismatch":
        return page(res, 400, "expired");
      case "expired":
        clearCookie(res);
        return page(res, 400, "expired");
      case "decided":
        clearCookie(res);
        return page(res, 400, "decided");
      case "too_many_attempts":
        clearCookie(res);
        return page(res, 400, "locked");
      case "unknown_client":
      case "redirect_uri_not_registered":
        clearCookie(res);
        return page(res, 400, "appChanged");
    }
  }

  async function decide(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return page(res, 405, "method", { Allow: "POST" });

    /*
     * Exactly this gateway's origin. The listener's own Origin refusal is
     * off for this route (a browser always sends Origin with a form), so
     * this is the check. A missing Origin is refused too: every browser
     * this page works in sends one.
     *
     * Before the rate limit, on purpose: a page on another site can make a
     * visitor's browser post here, and if those posts counted, it could use
     * up the visitor's allowance and stop their real sign-in. Refusing one
     * costs about as little as counting it.
     */
    if (req.headers.origin !== issuer) {
      log(`[hmcp-gateway] sign-in page: refused a decision posted from another origin, or with none`);
      return page(res, 403, "wrongOrigin");
    }
    const callerKey = rateLimitKey(clientAddress(req, options.believes));
    const byIp = options.limiters.decisionPerIp.take(callerKey);
    if (!byIp.ok) return page(res, 429, "tooMany", { "Retry-After": String(byIp.retryAfterSeconds) });

    const { params, repeated } = await readForm(req, res, options.bodyTimeoutMs);
    if (repeated.size > 0) return page(res, 400, "unreadable");

    const cookieSecret = readCookie(req, cookieName);
    const txId = params.get("tx");
    if (cookieSecret === undefined || cookieSecret === "duplicate" || txId === undefined) {
      return page(res, 400, "expired");
    }
    /*
     * The form must be the one drawn for this cookie. The usual reason it is
     * not is harmless: a second sign-in in the same browser replaced the
     * cookie, and this is the first page. So it reads as expired.
     */
    const formToken = params.get("form_token") ?? "";
    if (!equalConstantTime(formToken, formTokenFor(cookieSecret))) {
      log(`[hmcp-gateway] sign-in page: refused a decision whose form token does not match its cookie`);
      return page(res, 400, "expired");
    }

    const open = store.getAuthTx(txId, cookieSecret);
    if (!open.ok) return txRefused(res, open.reason);
    const tx = open.tx;
    const back = (params: ReadonlyArray<readonly [string, string | undefined]>) =>
      redirect(res, 303, withParams(tx.redirect_uri, [...params, ["state", tx.state ?? undefined], ["iss", issuer]]));

    // Nothing is sent back to an address the policy or the app no longer allows.
    const client = store.getClient(tx.client_id);
    if (!client || !redirectStillAllowed(client, tx.redirect_uri)) {
      clearCookie(res);
      return page(res, 400, "appChanged");
    }

    const decision = params.get("decision");
    if (decision === "deny") {
      const denied = store.denySignIn({ txId, cookieSecret });
      if (!denied.ok) return txRefused(res, denied.reason);
      clearCookie(res);
      back([
        ["error", "access_denied"],
        ["error_description", "the person declined to connect this app"]
      ]);
      recordRefusal("signin_denied", tx.client_id, callerKey);
      return;
    }
    if (decision !== "allow") return page(res, 400, "noChoice");

    const typed = (params.get("connect_code") ?? "").trim();
    // An empty box is a slip, not a guess: it does not use up a try.
    if (typed === "") return consent(res, 400, tx, cookieSecret, "Type the connect code first.");

    const result = store.completeSignIn({ txId, cookieSecret, connectCode: typed });
    if (result.ok) {
      clearCookie(res);
      back([["code", result.code]]);
      options.audit({ kind: "signin_allowed", connection: result.connection });
      return;
    }
    if (result.reason === "wrong_code") {
      if (result.attempts_left > 0) {
        return consent(res, 400, tx, cookieSecret, wrongCodeMessage(result.problem, result.attempts_left));
      }
      log(`[hmcp-gateway] sign-in page: locked a sign-in for app ${tx.client_id} after too many wrong connect codes`);
      clearCookie(res);
      back([
        ["error", "access_denied"],
        ["error_description", "too many wrong connect codes were typed"]
      ]);
      recordRefusal("signin_locked", tx.client_id, callerKey);
      return;
    }
    return txRefused(res, result.reason);
  }

  /** Runs a page route: a body that could not be read becomes a page, never JSON. */
  function pageRoute(
    handler: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>
  ): ExtraRoute["handle"] {
    return async (req, res, url) => {
      try {
        await handler(req, res, url);
      } catch (err) {
        // A body that never arrived: the request is gone, and so is anyone to answer.
        if (err instanceof BodyTimeout) return true;
        if (!(err instanceof OAuthHttpError) || res.headersSent) throw err;
        page(res, err.status === 413 ? 413 : 400, "unreadable");
      }
      return true;
    };
  }

  return [
    /*
     * Both are exempt from the listener's Origin refusal: that refusal
     * answers in JSON, and here every error before the redirect must be a
     * page. The decision checks Origin itself; the page needs no check (a
     * top-level visit carries no Origin, and a web page that fetched it
     * could not read the answer: no CORS headers are sent).
     */
    { path: OAUTH_ENDPOINT_PATHS.authorize, originExempt: true, handle: pageRoute(authorize) },
    { path: OAUTH_ENDPOINT_PATHS.decision, originExempt: true, handle: pageRoute((req, res) => decide(req, res)) }
  ];
}
