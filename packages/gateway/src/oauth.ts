/**
 * Signing in to remote MCP servers (OAuth 2.1 + PKCE + dynamic client
 * registration, per the MCP authorization spec). CONTRACT (phase 0);
 * implemented by workstream C, on the SDK's client/auth functions with a
 * fetch that goes through the egress guard.
 *
 * The protocol itself is the SDK's: discovery, registration, the PKCE
 * challenge, the code exchange and refresh are its functions, called one at a
 * time. What is ours is everything around them -- the network path (every
 * request through an EgressGuard, redirects refused), where the result is kept
 * (the locked-keys file, never memory alone, because several gateway
 * processes share one sign-in) and what happens when refresh races another
 * process or the provider withdraws the sign-in.
 *
 * The SDK's stateful `auth()`/`OAuthClientProvider` is deliberately not used:
 * it wants to own storage and redirection, and here storage is a file other
 * processes rewrite and redirection is a browser tab the console opens.
 */
import { randomBytes } from "node:crypto";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization
} from "@modelcontextprotocol/sdk/client/auth.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type {
  AuthorizationServerMetadata,
  OAuthProtectedResourceMetadata,
  OAuthTokens as SdkTokens
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  EgressDenied,
  EgressGuard,
  classifyAddress,
  isIpLiteral,
  type OAuthClientRegistration,
  type OAuthServerMetadata,
  type OAuthTokens,
  type SecretEntry,
  type SecretOAuthEntry,
  type SecretStore,
  withFileLockAsync
} from "hmcp-core";
import { NeedsSignIn, type UpstreamTokenSource } from "./contracts.js";

export interface Discovered {
  /** The protected resource (RFC 9728) -- the MCP server, canonicalised. */
  resource: string;
  authorizationServer: string;
  metadata: OAuthServerMetadata;
  scopes?: string[];
  /** PKCE methods the server advertised, if it said; S256 is all we send. */
  codeChallengeMethods?: string[];
  /** Response types the server advertised; "code" is required. */
  responseTypes?: string[];
}

export class NoDynamicRegistration extends Error {
  constructor(readonly authorizationServer: string) {
    super(`${authorizationServer} does not let apps register themselves; an app ID from the provider is needed`);
    this.name = "NoDynamicRegistration";
  }
}

/**
 * A sign-in step that failed for a reason worth telling apart. `code` is for
 * the console to choose its words; `message` is already plain and never
 * carries a token, a code or a secret.
 */
export type SignInProblemCode =
  | "not-oauth" // the server does not ask for sign-in at all
  | "discovery" // it does, but its sign-in details could not be read
  | "unsafe" // its details point somewhere they must not (wrong resource, bad scheme, issuer mix-up)
  | "denied" // the person or the provider said no
  | "state" // the callback is not the one this flow started
  | "rejected"; // the provider refused the code or the client

export class SignInProblem extends Error {
  /**
   * `message` is the plain sentence a person reads. `detail` carries the
   * technical reason (a library's own words, the address refused) for
   * support; it is never shown as the main text.
   */
  constructor(
    readonly code: SignInProblemCode,
    message: string,
    readonly oauthError?: string,
    readonly detail?: string
  ) {
    super(message);
    this.name = "SignInProblem";
  }
}

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Statuses a Response may not be constructed with a body for. */
const NULL_BODY = new Set([101, 204, 205, 304]);

/**
 * A fetch for the SDK's auth helpers that goes through `guard` and refuses redirects.
 *
 * The SDK calls fetch with `Headers` objects and `URLSearchParams` bodies; the
 * guard takes plain records and strings, so both are converted here, and a
 * form body gets its content type if the caller did not set one.
 *
 * Redirects are refused outright, whatever the guard's own `max_redirects`
 * says: a token endpoint that answers with a redirect is asking for the code
 * or refresh token to be re-sent somewhere else, and nothing in OAuth needs a
 * back-channel request to follow one.
 */
export function egressFetchLike(guard: EgressGuard): FetchLike {
  return async (url, init) => {
    const target = typeof url === "string" ? url : url.href;
    const method = (init?.method ?? "GET").toUpperCase();

    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? undefined).forEach((value, key) => {
      headers[key] = value;
    });

    let body: string | Buffer | undefined;
    const raw = init?.body;
    if (raw === undefined || raw === null) body = undefined;
    else if (raw instanceof URLSearchParams) {
      body = raw.toString();
      headers["content-type"] ??= "application/x-www-form-urlencoded";
    } else if (typeof raw === "string") body = raw;
    else if (raw instanceof ArrayBuffer) body = Buffer.from(raw);
    else if (ArrayBuffer.isView(raw)) body = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    else throw new TypeError("egressFetchLike: unsupported request body type");

    // Read the config at call time: the guard may have been reconfigured live.
    const noRedirects = guard.config.max_redirects === 0 ? guard : new EgressGuard({ ...guard.config, max_redirects: 0 });
    try {
      const res = await noRedirects.fetch(target, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(init?.signal ? { signal: init.signal } : {})
      });
      const out = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const v of Array.isArray(value) ? value : [value]) out.append(key, v);
      }
      return new Response(NULL_BODY.has(res.status) ? null : new Uint8Array(res.body), { status: res.status, headers: out });
    } finally {
      if (noRedirects !== guard) await noRedirects.close();
    }
  };
}

/* ---------------------------------------------------------------- discovery */

const sameIssuer = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

const isLoopbackHost = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";

/**
 * An endpoint the browser will be sent to, or the gateway will talk to, must
 * be https. Plain http is tolerated only on this computer, which is where the
 * test fixtures live; the egress guard separately refuses http unless told.
 */
function assertWebUrl(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SignInProblem("unsafe", `The server's ${what} is not a web address.`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
  throw new SignInProblem("unsafe", `The server's ${what} is not a secure (https) address, so it was not used.`);
}

const bareHost = (hostname: string) => hostname.replace(/^\[|\]$/g, "").toLowerCase();
const isLoopbackLiteral = (ip: string) => /^127\./.test(ip) || ip === "::1" || /^::ffff:127\./i.test(ip);

/** Whether a URL's host is this computer, by its spelling (no lookup). */
function onThisComputer(url: URL): boolean {
  const host = bareHost(url.hostname);
  return host === "localhost" || (isIpLiteral(host) && isLoopbackLiteral(host));
}

/**
 * Checks for an address discovery found, applied the moment it is found --
 * before anything is sent to it, and before it is shown to anyone.
 */
export interface DiscoverOptions {
  /**
   * The caller's own check (the console passes its sign-in guard's). Throw
   * to refuse; a SignInProblem is passed on as it is.
   */
  checkAddress?: (url: URL, what: string) => void | Promise<void>;
}

/**
 * The rule every discovered address is held to, whatever the caller adds:
 * never an address on a private or link-local network (10.x, 192.168.x,
 * 169.254.x -- where a cloud's metadata service lives -- fd00::/8, ...), and
 * an address on this computer only when the server itself is on this
 * computer, so a server on the internet can't point the console at a local
 * service. Names are resolved and checked again by the guard when contacted.
 */
async function assertSafeAddress(value: string, what: string, server: URL, options: DiscoverOptions): Promise<void> {
  const url = assertWebUrl(value, what);
  const host = bareHost(url.hostname);
  if (onThisComputer(url)) {
    if (!onThisComputer(server)) {
      throw new SignInProblem(
        "unsafe",
        `The server's ${what} points at this computer, which a server on the internet must not do. The sign-in was stopped.`,
        undefined,
        `${what}: ${url.host} is on this computer, and the server (${server.host}) is not`
      );
    }
  } else if (isIpLiteral(host)) {
    const verdict = classifyAddress(host);
    if (verdict.blocked) {
      throw new SignInProblem(
        "unsafe",
        `The server's ${what} points at an address on a private network, so the sign-in was stopped. Check the server's address, or ask its maker.`,
        undefined,
        `${what}: ${verdict.reason ?? url.host}`
      );
    }
  }
  await options.checkAddress?.(url, what);
}

/**
 * What an unauthenticated request to the MCP server says about signing in.
 *
 * Used only when the well-known metadata is not where RFC 9728 puts it: a 401
 * may name the metadata document in `WWW-Authenticate`, and may say which
 * scopes it wants.
 */
async function probeForChallenge(
  serverUrl: string,
  fetchFn: FetchLike
): Promise<{ status: number; resourceMetadataUrl?: URL; scope?: string }> {
  const res = await fetchFn(serverUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "hardened-mcp", version: "0" } }
    })
  });
  await res.body?.cancel().catch(() => undefined);
  if (res.status !== 401) return { status: res.status };
  const params = extractWWWAuthenticateParams(res);
  return {
    status: 401,
    ...(params.resourceMetadataUrl ? { resourceMetadataUrl: params.resourceMetadataUrl } : {}),
    ...(params.scope ? { scope: params.scope } : {})
  };
}

/**
 * Protected resource metadata (RFC 9728), then the authorization server's own
 * (RFC 8414, with the OIDC fallback the SDK implements).
 *
 * The resource the server claims is checked against the URL we were given:
 * otherwise a server could have us ask for a token meant for some other
 * service, and the token would be handed to it on the next request.
 */
export async function discover(serverUrl: string, fetchFn: FetchLike, options: DiscoverOptions = {}): Promise<Discovered> {
  const server = assertWebUrl(serverUrl, "address");

  let prm: OAuthProtectedResourceMetadata | undefined;
  let scopeHint: string | undefined;
  try {
    prm = await discoverOAuthProtectedResourceMetadata(serverUrl, {}, fetchFn);
  } catch (wellKnownErr) {
    let challenge: Awaited<ReturnType<typeof probeForChallenge>>;
    try {
      challenge = await probeForChallenge(serverUrl, fetchFn);
    } catch (err) {
      // A refusal by the caller's guard already says why, in its own words.
      if (err instanceof EgressDenied) throw err;
      throw new SignInProblem("discovery", "Couldn't reach the server to read its sign-in details. Check the address and try again.", undefined, plain(wellKnownErr));
    }
    if (challenge.status !== 401) {
      throw new SignInProblem(
        "not-oauth",
        challenge.status >= 200 && challenge.status < 300
          ? "This server does not ask for a sign-in."
          : `This server does not offer a sign-in (it answered ${challenge.status}).`
      );
    }
    scopeHint = challenge.scope;
    if (challenge.resourceMetadataUrl) {
      await assertSafeAddress(challenge.resourceMetadataUrl.href, "sign-in details address", server, options);
      try {
        prm = await discoverOAuthProtectedResourceMetadata(serverUrl, { resourceMetadataUrl: challenge.resourceMetadataUrl }, fetchFn);
      } catch (err) {
        if (err instanceof EgressDenied) throw err;
        throw new SignInProblem("discovery", "The server's sign-in details couldn't be read.", undefined, plain(err));
      }
    }
    // No metadata anywhere: the older MCP convention, where the server's own
    // origin is the authorization server. Handled below.
  }

  let resource: string;
  if (prm) {
    if (!checkResourceAllowed({ requestedResource: serverUrl, configuredResource: prm.resource })) {
      throw new SignInProblem(
        "unsafe",
        `The server says its sign-in is for ${prm.resource}, which is not ${serverUrl}. It was not used.`
      );
    }
    // Sent verbatim, as the SDK does (#1968): `new URL()` would add a slash.
    resource = prm.resource;
  } else {
    resource = resourceUrlFromServerUrl(serverUrl).href;
  }

  const authorizationServer = prm?.authorization_servers?.[0] ?? new URL("/", serverUrl).href;
  await assertSafeAddress(authorizationServer, "sign-in address", server, options);

  let as: AuthorizationServerMetadata | undefined;
  try {
    as = await discoverAuthorizationServerMetadata(authorizationServer, { fetchFn });
  } catch (err) {
    if (err instanceof EgressDenied) throw err;
    throw new SignInProblem(
      "discovery",
      "The sign-in service's details couldn't be read, or aren't in a form the console can use. The server may be set up wrongly.",
      undefined,
      plain(err)
    );
  }
  if (!as) throw new SignInProblem("discovery", "The sign-in service did not publish its details.");

  // RFC 8414 section 3.3: the issuer must be the address we asked. A mismatch
  // is the mix-up attack, where one provider's metadata points at another's.
  if (!sameIssuer(as.issuer, authorizationServer)) {
    throw new SignInProblem("unsafe", `The sign-in service calls itself ${as.issuer}, not ${authorizationServer}. It was not used.`);
  }
  await assertSafeAddress(as.authorization_endpoint, "sign-in page", server, options);
  await assertSafeAddress(as.token_endpoint, "token address", server, options);
  if (as.registration_endpoint) await assertSafeAddress(as.registration_endpoint, "registration address", server, options);

  // Scope selection as the spec orders it: what the 401 asked for, then what
  // the resource advertises; otherwise none, and the provider decides.
  const scopeList = scopeHint ? scopeHint.split(/\s+/).filter(Boolean) : prm?.scopes_supported;

  const metadata: OAuthServerMetadata = {
    issuer: as.issuer,
    authorization_endpoint: as.authorization_endpoint,
    token_endpoint: as.token_endpoint,
    ...(as.registration_endpoint ? { registration_endpoint: as.registration_endpoint } : {}),
    ...(as.token_endpoint_auth_methods_supported
      ? { token_endpoint_auth_methods_supported: as.token_endpoint_auth_methods_supported }
      : {}),
    ...(as.scopes_supported ? { scopes_supported: as.scopes_supported } : {})
  };
  return {
    resource,
    authorizationServer,
    metadata,
    ...(scopeList && scopeList.length > 0 ? { scopes: scopeList } : {}),
    ...(as.code_challenge_methods_supported ? { codeChallengeMethods: as.code_challenge_methods_supported } : {}),
    ...(as.response_types_supported ? { responseTypes: as.response_types_supported } : {})
  };
}

/** The SDK's metadata type wants fields we do not keep; they are not consulted past discovery. */
function sdkMetadata(metadata: OAuthServerMetadata, d?: Pick<Discovered, "responseTypes" | "codeChallengeMethods">): AuthorizationServerMetadata {
  return {
    ...metadata,
    response_types_supported: d?.responseTypes ?? ["code"],
    ...(d?.codeChallengeMethods ? { code_challenge_methods_supported: d.codeChallengeMethods } : {})
  } as AuthorizationServerMetadata;
}

/* ------------------------------------------------------------- registration */

/**
 * Dynamic client registration (RFC 7591). A public client ("none") whenever
 * the provider allows it: there is no server-side place to keep a client
 * secret, and PKCE is what protects the code.
 */
export async function register(
  d: Discovered,
  redirectUri: string,
  fetchFn: FetchLike,
  clientName = "hardened-mcp"
): Promise<OAuthClientRegistration> {
  if (!d.metadata.registration_endpoint) throw new NoDynamicRegistration(d.authorizationServer);
  const supported = d.metadata.token_endpoint_auth_methods_supported;
  const authMethod =
    !supported || supported.includes("none")
      ? "none"
      : supported.includes("client_secret_post")
        ? "client_secret_post"
        : "client_secret_basic";

  const full = await registerClient(d.authorizationServer, {
    metadata: sdkMetadata(d.metadata, d),
    clientMetadata: {
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod
    },
    ...(d.scopes ? { scope: d.scopes.join(" ") } : {}),
    fetchFn
  });
  return {
    client_id: full.client_id,
    ...(full.client_secret ? { client_secret: full.client_secret } : {}),
    ...(full.client_secret_expires_at !== undefined ? { client_secret_expires_at: full.client_secret_expires_at } : {}),
    redirect_uris: full.redirect_uris?.length ? full.redirect_uris.map(String) : [redirectUri],
    ...(full.token_endpoint_auth_method ?? authMethod ? { token_endpoint_auth_method: full.token_endpoint_auth_method ?? authMethod } : {})
  };
}

/** A fresh `state`: 32 random bytes, so it cannot be guessed or replayed. */
export function newState(): string {
  return randomBytes(32).toString("base64url");
}

/* -------------------------------------------------------------- authorize */

export interface Begun {
  authorizeUrl: string;
  codeVerifier: string;
  state: string;
}

/**
 * The page to send the person to. PKCE S256 always (the SDK sends nothing
 * else), the caller's `state`, and the RFC 8707 `resource` always, so the
 * token is bound to this server and useless anywhere else.
 */
export async function begin(d: Discovered, client: OAuthClientRegistration, redirectUri: string, state: string): Promise<Begun> {
  if (d.codeChallengeMethods && !d.codeChallengeMethods.includes("S256")) {
    throw new SignInProblem("unsafe", "The sign-in service does not support the protection this console requires (PKCE S256).");
  }
  if (!state) throw new SignInProblem("state", "A sign-in must carry a state.");
  const { authorizationUrl, codeVerifier } = await startAuthorization(d.authorizationServer, {
    metadata: sdkMetadata(d.metadata, d),
    clientInformation: client,
    redirectUrl: redirectUri,
    state,
    resource: d.resource,
    ...(d.scopes ? { scope: d.scopes.join(" ") } : {})
  });
  return { authorizeUrl: authorizationUrl.href, codeVerifier, state };
}

/**
 * The code from a callback URL, once its `state` is checked. A provider
 * error (the person pressed Cancel) and a state that is not ours both throw.
 */
export function readCallback(callbackUrl: string | URL, expectedState: string): string {
  const url = new URL(callbackUrl);
  const state = url.searchParams.get("state");
  if (!state || state !== expectedState) {
    throw new SignInProblem("state", "This sign-in reply does not belong to the sign-in that was started.");
  }
  const error = url.searchParams.get("error");
  if (error) throw new SignInProblem("denied", "The provider said no.", error);
  const code = url.searchParams.get("code");
  if (!code) throw new SignInProblem("rejected", "The provider's reply carried no sign-in code.");
  return code;
}

/* -------------------------------------------------------------- tokens */

function storedTokens(t: SdkTokens, now: number): OAuthTokens {
  return {
    access_token: t.access_token,
    token_type: t.token_type,
    ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
    ...(typeof t.expires_in === "number" ? { expires_at: now + t.expires_in * 1000 } : {}),
    ...(t.scope ? { scope: t.scope } : {})
  };
}

/** The OAuth error code of an SDK failure, if it was one. */
export function oauthErrorCode(err: unknown): string | undefined {
  if (err instanceof OAuthError) return err.errorCode;
  return undefined;
}

/** An error's message, unless it might be a server's raw body. */
function plain(err: unknown): string {
  const code = oauthErrorCode(err);
  if (code) return code;
  const message = err instanceof Error ? err.message : String(err);
  // The SDK quotes a non-OAuth error body verbatim; that is the server's text
  // and could be anything, so it is cut rather than repeated.
  const cut = message.split(" Raw body:")[0]!;
  return cut.length > 200 ? `${cut.slice(0, 200)}...` : cut;
}

/** Exchange the code and store the `oauth` entry under `secretName`. */
export async function complete(
  args: {
    d: Discovered;
    client: OAuthClientRegistration;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    serverUrl: string;
    secretName: string;
    label?: string;
  },
  store: SecretStore,
  fetchFn: FetchLike
): Promise<void> {
  const { d, client } = args;
  const tokens = await exchangeAuthorization(d.authorizationServer, {
    metadata: sdkMetadata(d.metadata, d),
    clientInformation: client,
    authorizationCode: args.code,
    codeVerifier: args.codeVerifier,
    redirectUri: args.redirectUri,
    resource: d.resource,
    fetchFn
  });
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  const previous = store.get(args.secretName);
  const label = args.label ?? previous?.label;
  const entry: SecretOAuthEntry = {
    kind: "oauth",
    ...(label ? { label } : {}),
    created_at: previous?.created_at ?? stamp,
    updated_at: stamp,
    server_url: args.serverUrl,
    resource: d.resource,
    ...(d.scopes ? { scopes: d.scopes } : {}),
    authorization_server: d.authorizationServer,
    metadata: d.metadata,
    client,
    tokens: storedTokens(tokens, now),
    status: "signed-in"
  };
  store.set(args.secretName, entry);
}

/* ------------------------------------------------------------ token source */

export interface TokenSourceOptions {
  /** Refresh when the token expires within this many ms. Default 60s. */
  skewMs?: number;
  /**
   * After an invalid_grant, how long to watch the file for another process's
   * rotation before deciding the sign-in really is gone. Default 2s.
   */
  rotationWaitMs?: number;
  now?: () => number;
  /**
   * The upstream URL this source serves. A sign-in saved for any other server
   * is refused, so a name reused for a different server never sends that
   * server's token here.
   */
  expectedUrl?: string;
}

/** Origin plus path, without a trailing slash: how two server addresses are compared. */
function sameServerUrl(a: string, b: string): boolean {
  const canon = (u: string): string | undefined => {
    try {
      const url = resourceUrlFromServerUrl(u);
      return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    } catch {
      return undefined;
    }
  };
  const ca = canon(a);
  return ca !== undefined && ca === canon(b);
}

const NEEDS_SIGN_IN_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

/**
 * The gateway's token source for an upstream configured with `oauth: { secret }`.
 *
 * Several gateway processes (one per AI app) share one sign-in, and a refresh
 * token that rotates can be spent only once. The file lock is synchronous and
 * a refresh is a network call, so the lock cannot be held across it. Instead:
 *
 *  1. Re-read under the lock first. If another process has already refreshed,
 *     its token is used and nothing is spent.
 *  2. Otherwise refresh, and write the new pair under the lock.
 *  3. If the provider says the refresh token is no good, that may only mean
 *     another process spent it a moment earlier. Watch the file briefly; if a
 *     newer pair appears, use it. Only if none does is the sign-in marked
 *     as needing a person.
 *
 * Within one process, concurrent callers share one refresh.
 */
export function oauthTokenSource(
  secretName: string,
  store: SecretStore,
  fetchFn: FetchLike,
  options: TokenSourceOptions = {}
): UpstreamTokenSource {
  const skew = options.skewMs ?? 60_000;
  const rotationWait = options.rotationWaitMs ?? 2_000;
  const now = options.now ?? Date.now;
  /** The access token most recently handed out: the one a 401 is about. */
  let lastAccess: string | undefined;
  let inflight: Promise<string> | undefined;

  const isFresh = (t: OAuthTokens | undefined): t is OAuthTokens =>
    !!t?.access_token && (t.expires_at === undefined || t.expires_at - now() > skew);

  const asOAuth = (e: SecretEntry | undefined): SecretOAuthEntry => {
    if (!e) throw new NeedsSignIn(secretName, "there is no sign-in saved under this name");
    if (e.kind !== "oauth") throw new NeedsSignIn(secretName, "this locked key is not a sign-in");
    if (options.expectedUrl !== undefined) {
      // Checked on every read, not once: the entry can be replaced by a
      // sign-in to some other server at any time. The resource is held to the
      // same rule discover() applied when the sign-in was made.
      let resourceOk = !e.resource;
      try {
        resourceOk ||= checkResourceAllowed({ requestedResource: options.expectedUrl, configuredResource: e.resource! });
      } catch {
        resourceOk = false;
      }
      if (!sameServerUrl(e.server_url, options.expectedUrl) || !resourceOk) {
        throw new NeedsSignIn(secretName, "this sign-in belongs to another server");
      }
    }
    return e;
  };

  /** Marks the entry, unless someone has since replaced the refresh token we judged. */
  const markNeedsSignIn = (reason: string, judged: string | undefined): void => {
    store.update(secretName, (cur) => {
      if (!cur || cur.kind !== "oauth") return cur;
      if (judged !== undefined && cur.tokens?.refresh_token !== judged) return cur;
      return { ...cur, status: "needs-sign-in", last_error: reason, updated_at: new Date(now()).toISOString() };
    });
  };

  const waitForRotation = async (spent: string): Promise<string | undefined> => {
    const deadline = now() + rotationWait;
    for (;;) {
      const cur = store.get(secretName);
      if (cur?.kind === "oauth") {
        if (cur.tokens?.refresh_token !== spent && isFresh(cur.tokens)) return cur.tokens.access_token;
        if (cur.status === "needs-sign-in") return undefined;
      }
      if (now() >= deadline) return undefined;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const doRefresh = async (stale: string | undefined): Promise<string> => {
    // 1. Re-read, so this sees any write that finished before it. A plain
    // read is enough: `get` goes to the file every time and writes land by
    // atomic rename, so it sees the last finished write whole. Holding the
    // store's write lock here (as an identity `update` would) adds nothing
    // and rewrites the file, which moves its stamp and makes every gateway
    // retry its waiting servers. Other refreshers are kept out by the
    // refresh lock this runs under, and the write below re-reads under the
    // store lock, so a sign-out landing meanwhile is not undone.
    const cur = asOAuth(store.get(secretName));
    if (cur.status === "needs-sign-in") throw new NeedsSignIn(secretName, cur.last_error ?? "the sign-in has run out");
    if (isFresh(cur.tokens) && cur.tokens.access_token !== stale) return cur.tokens.access_token;

    const spent = cur.tokens?.refresh_token;
    if (!spent) {
      const reason = "the provider did not allow staying signed in (no refresh token)";
      markNeedsSignIn(reason, undefined);
      throw new NeedsSignIn(secretName, reason);
    }

    // 2. The network call, outside the lock.
    let fresh: SdkTokens;
    try {
      fresh = await refreshAuthorization(cur.authorization_server, {
        metadata: sdkMetadata(cur.metadata),
        clientInformation: cur.client,
        refreshToken: spent,
        ...(cur.resource ? { resource: cur.resource } : {}),
        fetchFn
      });
    } catch (err) {
      const code = oauthErrorCode(err);
      if (!code || !NEEDS_SIGN_IN_ERRORS.has(code)) throw err;
      // 3. Possibly just a race lost to another process.
      const winner = await waitForRotation(spent);
      if (winner) return winner;
      const reason =
        code === "invalid_grant"
          ? "the provider withdrew the sign-in or it ran out (invalid_grant)"
          : `the provider no longer accepts this app (${code})`;
      markNeedsSignIn(reason, spent);
      throw new NeedsSignIn(secretName, reason);
    }

    const at = now();
    let replaced = false;
    const saved = store.update(secretName, (c) => {
      // Signed out (or replaced by a value) while we refreshed: do not resurrect it.
      if (!c || c.kind !== "oauth") return c;
      // Signed in again while we refreshed -- only the console does that, and
      // not under the refresh lock. The new sign-in wins, and may be for a
      // different server: the old grant's tokens must not land under it.
      if (c.tokens?.refresh_token !== spent) {
        replaced = true;
        return c;
      }
      const { last_error: _drop, ...rest } = c;
      return { ...rest, tokens: storedTokens(fresh, at), status: "signed-in", updated_at: new Date(at).toISOString() };
    });
    if (!saved || saved.kind !== "oauth") throw new NeedsSignIn(secretName, "the sign-in was removed");
    if (replaced) {
      // Through asOAuth, so the new entry is held to the same server check.
      const current = asOAuth(saved);
      if (current.status === "needs-sign-in" || !current.tokens?.access_token) {
        throw new NeedsSignIn(secretName, current.last_error ?? "the sign-in was replaced");
      }
      return current.tokens.access_token;
    }
    return fresh.access_token;
  };

  /*
   * One refresh at a time per sign-in across every process on this computer.
   * Each AI app runs its own gateway, and refresh tokens rotate: two processes
   * spending the same one means one of them is refused, and some providers
   * revoke the whole chain when they see a spent token come back. Under this
   * lock the second process re-reads the file in doRefresh's first step and
   * finds the token the first one just saved. It is a separate lock file from
   * the store's own write lock (which doRefresh takes briefly inside), so the
   * two cannot deadlock. The rotation wait in doRefresh stays as the fallback
   * for a lock that went stale mid-refresh.
   */
  const lockedRefresh = (stale: string | undefined): Promise<string> =>
    withFileLockAsync(`${store.path}.refresh-${secretName}`, () => doRefresh(stale), {
      timeoutMs: 45_000,
      what: "the sign-in refresh"
    });

  const refresh = (stale: string | undefined): Promise<string> => {
    inflight ??= lockedRefresh(stale).finally(() => {
      inflight = undefined;
    });
    return inflight;
  };

  return {
    async header() {
      const entry = asOAuth(store.get(secretName));
      if (entry.status === "needs-sign-in") throw new NeedsSignIn(secretName, entry.last_error ?? "the sign-in has run out");
      const access = isFresh(entry.tokens) ? entry.tokens.access_token : await refresh(undefined);
      lastAccess = access;
      return `Bearer ${access}`;
    },
    async onUnauthorized() {
      try {
        lastAccess = await refresh(lastAccess);
        return true;
      } catch (err) {
        if (err instanceof NeedsSignIn) return false;
        throw err;
      }
    }
  };
}
