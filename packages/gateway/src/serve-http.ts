import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomUUID } from "node:crypto";
import {
  ADMIN_DENIED_RULE,
  ExposureAuditFailed,
  HttpError,
  TenantError,
  TenantVerifier,
  applyExposureChange,
  bearerToken,
  constantTimeEquals,
  hasUserInfo,
  normalizeTenantKey,
  parseExposureChange,
  readBody,
  tokenActor,
  toolSurfaceOf,
  unprocessable,
  type ToolExposureRow
} from "hmcp-core";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Gateway, GatewayAuthExtra } from "./gateway.js";
import { OAUTH_ENDPOINT_PATHS } from "./authz/metadata.js";

/**
 * Serving the gateway over HTTP instead of stdio.
 *
 * A stdio gateway is one process for one client, started by that client. This
 * is the other shape: one long-lived process that many clients connect to,
 * which is what a vendor hosting a gateway for its customers actually runs.
 *
 * The console's HTTP layer is not reused, and the reasons are worth stating
 * because the overlap looks larger than it is. Three of its four gates would
 * reject every MCP client outright: it refuses anything not from loopback, it
 * requires an `Origin` header on any mutating request, and it demands a
 * session cookie plus a double-submit CSRF token. All three are correct for a
 * privileged browser surface on a developer's machine. An MCP client is not a
 * browser — it sends no Origin, holds no cookie, and every one of its calls is
 * a POST. The one gate that does transfer is the Host allowlist, and it is
 * reimplemented here rather than shared, because the console derives it from
 * its own fixed loopback binding and this does not.
 */

export interface ServeHttpOptions {
  readonly port: number;
  /** Interface to bind. Defaults to loopback: widening it is a decision. */
  readonly host?: string;
  /**
   * Hosts this server will answer to, as they appear in the `Host` header.
   *
   * The Streamable HTTP spec requires this check, and not for politeness:
   * without it any web page can point a script at `http://localhost:<port>`
   * and, because DNS rebinding makes the browser believe it is same-origin,
   * drive an MCP server running on the visitor's machine. The allowlist is
   * what makes the server refuse to answer to a name it was not deployed
   * under.
   */
  readonly allowedHosts?: readonly string[];
  /** How long a session may sit idle before it is dropped. */
  readonly sessionIdleMs?: number;
  /**
   * A shared secret every request must present as `Authorization: Bearer …`.
   *
   * The authentication a gateway has when it has no identity provider: one
   * token, held by the operator, handed to the agents that may connect. It
   * says a caller is allowed in and nothing about who they are, so every call
   * is still recorded as `agent`. Ignored when the policy verifies a token of
   * its own (`tenant.source.kind: "jwt-verified"`), which is strictly more.
   */
  readonly bearerToken?: string;
  /**
   * `Origin` values this server will answer, exactly as a browser sends them.
   *
   * An MCP client that is not a browser sends no `Origin` and is unaffected.
   * A request that does carry one is a web page talking to this gateway, and
   * it is refused unless the operator named that page here.
   */
  readonly allowedOrigins?: readonly string[];
  /** The most sessions held open at once. */
  readonly maxSessions?: number;
  /** Where this server writes its own log lines. Defaults to stderr. */
  readonly log?: (line: string) => void;
  /**
   * Further routes this listener serves beside `/mcp` and `/admin/v1`.
   *
   * Consulted after the security headers and the Host check, for an exact
   * path match only. They are not authenticated here: each one is public
   * unless its handler checks the caller itself. Paths may not collide with
   * `/mcp`, `/admin/v1` or each other; that is refused at startup.
   */
  readonly routes?: readonly ExtraRoute[];
  /**
   * A way to authenticate callers of `/mcp`, consulted before the verified
   * tenant token and the static bearer token. Absent, `/mcp` authenticates
   * exactly as it otherwise would.
   */
  readonly authenticate?: CallerAuthenticator;
  /**
   * The address clients reach this gateway at, such as
   * `https://gateway.example.com`: what sits in front of it, not what it
   * binds. Its host is added to `allowedHosts`, so unless that host is
   * loopback, `/mcp` must authenticate callers or startup is refused.
   * Required when the policy turns on the authorization server, which names
   * this address in its sign-in pages and tokens.
   */
  readonly publicUrl?: string;
  /**
   * Believe a reverse proxy's `X-Forwarded-*` headers. This listener does not
   * read it itself; the `serve` command also hands it to the authorization
   * server's endpoints (`authorizationServerOptions`), which then count the
   * last `X-Forwarded-For` entry as the caller for their rate limits -- but
   * only from a proxy they believe: with no
   * `authorization_server.trusted_proxies`, any peer on loopback or a private
   * network; with that list, only its entries and loopback. One proxy is
   * assumed.
   */
  readonly trustProxy?: boolean;
}

/** The `serve` command's deployment flags, before they are read. */
export interface HttpDeploymentFlags {
  readonly publicUrl?: string | undefined;
  readonly trustProxy?: boolean | undefined;
}

/**
 * `--public-url` and `--trust-proxy` as `serveHttp` takes them.
 *
 * The flag wins over `HMCP_PUBLIC_URL`, and an empty value is no value, so a
 * variable exported as "" does not count as a URL someone chose.
 */
export function httpDeploymentOptions(
  flags: HttpDeploymentFlags,
  env: Readonly<Record<string, string | undefined>>
): { publicUrl?: string; trustProxy: boolean } {
  const publicUrl = flags.publicUrl || env["HMCP_PUBLIC_URL"] || undefined;
  return { ...(publicUrl ? { publicUrl } : {}), trustProxy: flags.trustProxy === true };
}

/** One extra route on the gateway's listener. */
export interface ExtraRoute {
  /** The exact path served, such as `/.well-known/oauth-protected-resource`. */
  readonly path: string;
  /**
   * Skip the `Origin` refusal for this route. A browser posting a consent
   * form sends `Origin`, so such a page cannot be served without this. A
   * route that sets it must check the origin itself. Defaults to false.
   */
  readonly originExempt?: boolean;
  /** Answer the request and return true, or return false for a 404. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean | Promise<boolean>;
}

/** What a {@link CallerAuthenticator} decided about one request to `/mcp`. */
export type CallerAuthentication =
  /**
   * Verified. `extra` must name the tenant and the actor: they reach tool
   * handlers as `extra.authInfo`, own the session, and go into the audit log.
   * The tenant must already be in the form `normalizeTenantKey` returns; the
   * actor has control characters flattened. `token` is never passed through
   * to an upstream: it was issued for this gateway, not for them.
   */
  | { readonly kind: "authenticated"; readonly auth: AuthInfo & { readonly extra: GatewayAuthExtra } }
  /** Refused, with this status, body message and optional `WWW-Authenticate` header. */
  | {
      readonly kind: "refused";
      readonly status: 400 | 401 | 403;
      readonly message: string;
      readonly wwwAuthenticate?: string;
      /** The `error.code` in the JSON body. Defaults to one derived from the status. */
      readonly code?: string;
    }
  /**
   * Not a credential this authenticator recognises: authenticate as if it were
   * absent. With no verifier and no static token behind it, that is a bare 401
   * with no `resource_metadata`, a backstop only: an authenticator that wants
   * clients to discover how to sign in answers a missing or unknown token
   * itself, as `refused` 401 with a `wwwAuthenticate` naming its metadata.
   */
  | { readonly kind: "not-mine" };

export type CallerAuthenticator = (req: IncomingMessage, url: URL) => Promise<CallerAuthentication>;

const REFUSAL_CODES: Readonly<Record<number, string>> = { 400: "bad-request", 401: "unauthorized", 403: "forbidden" };

/**
 * A scope refused at `/mcp` for any caller an authenticator vouches for,
 * whether or not the policy has an `admin` block. A token minted by this
 * gateway's own sign-in with this scope is for administering it, never for
 * an agent, and that must not depend on the policy remembering to say so.
 */
export const RESERVED_ADMIN_SCOPE = "hmcp:admin";

/** The longest actor kept from an authenticator, matching `tokenActor`. */
const MAX_ACTOR = 128;

/**
 * An authenticator's actor as the audit log may hold it: control characters
 * and runs of whitespace flattened to one space, trimmed and capped, as
 * `tokenActor` does for a token subject. Undefined when nothing is left.
 * This also keeps `\u0000`, the session-owner separator, out of it.
 */
function flatActor(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length === 0) return undefined;
  return flat.length > MAX_ACTOR ? `${flat.slice(0, MAX_ACTOR - 1)}…` : flat;
}

/** True when the tenant is exactly what `normalizeTenantKey` makes of it. */
function isNormalTenant(tenant: string): boolean {
  try {
    return normalizeTenantKey(tenant) === tenant;
  } catch {
    return false;
  }
}

/**
 * The whole of what a caller learns when their token does not establish a
 * tenant here.
 *
 * One sentence for every cause. Which check failed -- expiry, audience,
 * signature, a key set that could not be fetched, a key this deployment has
 * misconfigured -- is useful to someone probing and, for the last two, is a
 * fact about the deployment rather than about the token. The operator gets
 * the specific reason in the gateway's log.
 */
const TOKEN_REFUSED = "this token does not establish a tenant on this gateway";

const DEFAULT_MAX_SESSIONS = 256;

/** True for an interface only this machine can reach. */
function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/** One client's protocol state. Everything expensive lives on the Gateway. */
interface Session {
  readonly server: Awaited<ReturnType<Gateway["newSessionServer"]>>["server"];
  readonly transport: StreamableHTTPServerTransport;
  /**
   * Who opened it: the verified tenant and actor, or undefined where callers
   * are not individually identified. A request on this session from anyone
   * else is answered as if the session did not exist.
   */
  readonly owner: string | undefined;
  lastSeen: number;
}

/**
 * One string for "this tenant, this caller". The separator cannot occur in the
 * tenant or the actor, so the parts before the last one are never ambiguous.
 *
 * A caller the authenticator vouched for with a sign-in connection also has
 * the connection id as a third part: one person signed in twice (two apps,
 * two devices) is one actor with two connections, and one connection must
 * never use the other's session.
 * Verified-token and static-token owners are unchanged.
 */
function ownerOf(auth: AuthInfo | undefined): string | undefined {
  const extra = auth?.extra as Partial<GatewayAuthExtra> | undefined;
  if (extra?.tenant === undefined) return undefined;
  const owner = `${extra.tenant}\u0000${extra.actor ?? ""}`;
  return extra.source === "authenticator" && typeof extra.connection === "string"
    ? `${owner}\u0000${extra.connection}`
    : owner;
}

export interface ServingHttp {
  readonly http: HttpServer;
  readonly port: number;
  readonly sessionCount: () => number;
  close(): Promise<void>;
}

const DEFAULT_IDLE_MS = 10 * 60 * 1000;

/** The most of a caller-chosen path that is copied into an audit record. */
const MAX_RECORDED_PATH = 200;

/** A decoded path segment, or undefined when it is not valid percent-encoding. */
function decodePathSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function securityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader("Allow", allow);
  send(res, 405, "method-not-allowed", `this route accepts ${allow}`);
}

function describeRow(row: ToolExposureRow | undefined): { setBy: string; setAt: number; reason: string } | null {
  return row ? { setBy: row.set_by, setAt: row.set_at, reason: row.reason } : null;
}

function send(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { code, message } }, null, 2));
}

/**
 * The `Host` header without its port, lowercased.
 *
 * Compared without the port deliberately: the port is not a security boundary
 * — anything that can reach the socket knows it — while the name is what a
 * rebinding attack has to forge.
 */
function hostName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  if (value.startsWith("[")) return value.slice(0, value.indexOf("]") + 1);
  const colon = value.lastIndexOf(":");
  return colon === -1 ? value : value.slice(0, colon);
}

/** True for `/mcp`, `/admin/v1` and anything beneath either: paths this file owns. */
function isReservedPath(path: string): boolean {
  return ["/mcp", "/admin/v1"].some((p) => path === p || path.startsWith(`${p}/`));
}

/**
 * The extra routes by path, or a refusal to start.
 *
 * A route that shadowed `/mcp` or `/admin/v1` would bypass the
 * authentication in front of them, and two routes on one path would leave
 * which one answers to the order of a list. Both are configuration mistakes
 * a request should never be the first to discover.
 */
function extraRoutes(list: readonly ExtraRoute[]): Map<string, ExtraRoute> {
  const byPath = new Map<string, ExtraRoute>();
  for (const route of list) {
    const path = route.path;
    let normalised: string | undefined;
    try {
      normalised = new URL(path, "http://gateway.invalid").pathname;
    } catch {
      normalised = undefined;
    }
    // A path a request's URL could never equal would be a route that silently never answers.
    if (!path.startsWith("/") || path.startsWith("//") || normalised !== path) {
      throw new Error(
        `extra route ${JSON.stringify(path)} is not a plain absolute path; give it as a request's URL path ` +
          `would arrive, such as "/oauth/token"`
      );
    }
    if (isReservedPath(path)) {
      throw new Error(`extra route ${JSON.stringify(path)} collides with the gateway's own /mcp or /admin/v1 routes`);
    }
    if (byPath.has(path)) throw new Error(`two extra routes are registered for ${JSON.stringify(path)}`);
    byPath.set(path, route);
  }
  return byPath;
}

/**
 * The public URL, parsed, or a refusal to start.
 *
 * It has to be written exactly as its origin (one trailing "/" allowed), so
 * there is one spelling of it: `url.origin` is what goes into the Host
 * allowlist now, and it is the single issuer string later code must use.
 * Anything the parser would quietly rewrite -- a case change, `127.1`, a
 * default port, a missing "//", a backslash, an empty user name, trailing
 * space -- is refused with the spelling to use instead.
 */
/**
 * True for a host as the URL parser leaves it that is a DNS name (lower-case
 * letters, digits, hyphens, dots; no empty label, no trailing dot), a dotted
 * IPv4 address, or a bracketed IPv6 address.
 */
function isHostName(host: string): boolean {
  if (/^\[[0-9a-f:.]+\]$/.test(host)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  // `_` inside a label is allowed: not a valid internet name, but Docker and
  // Compose service names (hmcp_gateway) use it, and it can't break a quoted
  // header value the way `"` could.
  return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$/.test(host);
}

export function parsePublicUrl(raw: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(
      `the public URL ${JSON.stringify(raw)} is not an absolute http(s) URL. Give the address clients use ` +
        `to reach this gateway, such as --public-url https://gateway.example.com`
    );
  }
  if (url.hostname.includes("*")) {
    throw new Error(`the public URL ${JSON.stringify(raw)} has a wildcard in its host; give the one address clients use`);
  }
  /*
   * The parser lets through hosts such as `gw"x.example.com`. This URL is
   * written into headers (`WWW-Authenticate: ... resource_metadata="..."`)
   * and documents, where a quote would end a value early, so only a DNS name
   * or an IP address is accepted.
   */
  if (!isHostName(url.hostname)) {
    throw new Error(
      `the public URL ${JSON.stringify(raw)} has a host that is not a DNS name or an IP address; ` +
        `give the address clients use, such as https://gateway.example.com`
    );
  }
  const written = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (written !== url.origin) {
    const extras = [
      url.pathname !== "/" ? "a path" : undefined,
      raw.includes("?") ? "a query" : undefined,
      raw.includes("#") ? "a fragment" : undefined,
      url.username !== "" || url.password !== "" || hasUserInfo(raw) ? "a user name or password" : undefined
    ].filter((part): part is string => part !== undefined);
    throw new Error(
      `the public URL ${JSON.stringify(raw)} ` +
        (extras.length > 0 ? `has ${extras.join(" and ")}` : `is not written the way it will be compared`) +
        `; give only the scheme, host and port, written as ${url.origin}`
    );
  }
  return url;
}

/** True when the public URL names this machine, so only this machine's clients use it. */
function isLoopbackUrl(url: URL): boolean {
  return isLoopback(url.hostname.replace(/^\[|\]$/g, ""));
}

/** Fixed text for each refusal below, so the fix is always named the same way. */
const OR_TURN_IT_OFF = "or set authorization_server.enabled: false in the policy";

/**
 * Refuse to start an authorization server that is set up in a way it cannot
 * be run safely. Each one is a configuration a request should never be the
 * first to discover.
 */
function refuseAuthorizationServerSetup(
  gateway: Gateway,
  options: Pick<ServeHttpOptions, "publicUrl" | "bearerToken" | "host">,
  publicUrl: URL | undefined
): void {
  if (!publicUrl) {
    throw new Error(
      `the policy turns on the gateway's authorization server (authorization_server), but no public URL was ` +
        `given. Start the gateway with --public-url https://<the address clients use>, or set HMCP_PUBLIC_URL. ` +
        `Sign-in pages and tokens name that address, so it cannot be guessed from a request.`
    );
  }
  if (publicUrl.protocol !== "https:" && !isLoopbackUrl(publicUrl)) {
    throw new Error(
      `the public URL ${JSON.stringify(options.publicUrl)} is not https, and the authorization server sends ` +
        `sign-ins and tokens through it. Put the gateway behind TLS and give its https:// address; plain http ` +
        `is accepted only for localhost, 127.0.0.1 or [::1].`
    );
  }
  /*
   * Plain http is allowed only for a gateway that only this machine reaches.
   * The sign-in cookie then goes without `Secure` (see ./authz/authorize.ts),
   * so a bind other machines can reach would send it, and the sign-in, over
   * the network in the clear.
   */
  const bind = options.host ?? "127.0.0.1";
  if (publicUrl.protocol === "http:" && !isLoopback(bind)) {
    throw new Error(
      `the public URL ${publicUrl.origin} is plain http, which is accepted only on this machine, but the gateway ` +
        `would listen on ${bind}, where other machines can reach it and its sign-in would cross the network ` +
        `unencrypted. Listen on 127.0.0.1 (leave out --host), or put the gateway behind TLS and give its ` +
        `https:// address as the public URL.`
    );
  }
  if (options.bearerToken !== undefined) {
    throw new Error(
      `HMCP_GATEWAY_TOKEN is set and the policy turns on the authorization server. /mcp would then have two ` +
        `ways in, a shared token and a sign-in, and which one says who is calling would be ambiguous. ` +
        `Unset HMCP_GATEWAY_TOKEN, ${OR_TURN_IT_OFF}.`
    );
  }
  if (gateway.tenantConfig?.source.kind === "jwt-verified") {
    throw new Error(
      `the policy verifies callers' tokens itself (tenant.source.kind "jwt-verified") and also turns on the ` +
        `authorization server. Those are two ways of deciding who is calling, and the gateway will not guess ` +
        `which one wins. Remove the tenant block to use the authorization server, ${OR_TURN_IT_OFF} to keep ` +
        `verifying tokens from your own identity provider.`
    );
  }
  // Any other kind names one tenant for the whole process. The listener's own refusal of those says
  // "use jwt-verified", which the check above refuses, so this one says what would actually work.
  const tenantKind = gateway.tenantConfig?.source.kind;
  if (tenantKind !== undefined) {
    throw new Error(
      `the policy names a tenant (tenant.source.kind "${tenantKind}") and turns on the authorization server. ` +
        `With the authorization server, who is calling comes from each person's sign-in, and this version keeps ` +
        `every connection in one tenant, so a tenant block cannot be honoured. Remove the tenant block, ` +
        `${OR_TURN_IT_OFF}.`
    );
  }
  if (gateway.adminConfig) {
    throw new Error(
      `the policy has an "admin" block and turns on the authorization server. The admin API trusts tokens ` +
        `from your own identity provider, which the authorization server does not combine with its own. ` +
        `Remove the admin block and use "hmcp-gateway exposure" instead, ${OR_TURN_IT_OFF}.`
    );
  }
  const passthrough = gateway.passthroughUpstreams;
  if (passthrough.length > 0) {
    throw new Error(
      `credential_passthrough is on for ${passthrough.join(", ")} and the policy turns on the authorization ` +
        `server. A token the authorization server issues is for this gateway alone and is never passed on, ` +
        `so ${passthrough.length === 1 ? "that server" : "those servers"} would get no credential from the ` +
        `caller. Turn credential_passthrough off in gateway.yaml, ${OR_TURN_IT_OFF}.`
    );
  }
}

/**
 * Every startup refusal that comes with the policy's authorization server, run
 * on its own: the `serve` command calls it before opening the sign-in store,
 * so a start that will be refused creates no store file. `serveHttp` runs the
 * same checks again. Nothing happens when the block is absent or off.
 */
export function checkAuthorizationServerSetup(
  gateway: Gateway,
  options: Pick<ServeHttpOptions, "publicUrl" | "bearerToken" | "host">
): void {
  if (gateway.authorizationServerConfig?.enabled !== true) return;
  const publicUrl = options.publicUrl === undefined ? undefined : parsePublicUrl(options.publicUrl);
  refuseAuthorizationServerSetup(gateway, options, publicUrl);
}

export async function serveHttp(gateway: Gateway, options: ServeHttpOptions): Promise<ServingHttp> {
  const host = options.host ?? "127.0.0.1";
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));

  /*
   * The authorization server's settings, read once: a reload that changes
   * the block is refused like any other startup setting, so what is checked
   * here is what runs. Absent or `enabled: false`, nothing below differs
   * from a gateway without the block.
   */
  const publicUrl = options.publicUrl === undefined ? undefined : parsePublicUrl(options.publicUrl);
  if (gateway.authorizationServerConfig?.enabled === true) {
    refuseAuthorizationServerSetup(gateway, options, publicUrl);
    /*
     * With the block on, the sign-in is the only way in: the shared token and
     * verified tokens are refused above. So /mcp must be given the
     * authenticator, and the listener the sign-in routes, or it would start
     * checking nobody. `authorizationServerOptions` makes both; this is a
     * caller that forgot to pass them.
     */
    const given = new Set((options.routes ?? []).map((route) => route.path));
    const missing = [OAUTH_ENDPOINT_PATHS.authorize, OAUTH_ENDPOINT_PATHS.decision, OAUTH_ENDPOINT_PATHS.token].filter(
      (path) => !given.has(path)
    );
    if (!options.authenticate || missing.length > 0) {
      throw new Error(
        `the policy turns on the authorization server, but serveHttp was not given ` +
          (!options.authenticate ? `its authenticator for /mcp` : `its sign-in routes (${missing.join(", ")})`) +
          `. Without them /mcp would check nobody. Pass what authorizationServerOptions returns as the routes ` +
          `and authenticate options, ${OR_TURN_IT_OFF}.`
      );
    }
  }

  /*
   * Refuse to start rather than serve many tenants out of one scope.
   *
   * Over HTTP every stored row is filed under the tenant, so an unverified
   * tenant means anyone can file under anyone. The dangerous outcome is not a
   * crash, it is a server that comes up looking fine and quietly puts every
   * customer in the same bucket -- or lets one name themselves as another.
   * A policy with no tenant at all is allowed: that is a single-tenant
   * deployment that happens to be reachable over a socket, and it says so.
   */
  const tenantConfig = gateway.tenantConfig;
  if (tenantConfig && tenantConfig.source.kind !== "jwt-verified") {
    throw new Error(
      `this gateway is configured with tenant.source.kind "${tenantConfig.source.kind}", which resolves ` +
        `one tenant for the whole process. Serving over HTTP means many callers share it, so the tenant ` +
        `has to come from the request: use kind "jwt-verified". Remove the tenant block if this really is ` +
        `a single-tenant deployment.`
    );
  }
  const verifier =
    tenantConfig?.source.kind === "jwt-verified"
      ? new TenantVerifier(tenantConfig.source, gateway.egressGuard)
      : undefined;

  /*
   * An admin surface with no way to authenticate anybody is the worst thing
   * this process could put on a socket, so it refuses to start rather than
   * serving one. A deployment with no identity provider is not left without
   * a switch: that is what `hmcp-gateway exposure` is for.
   */
  const admin = gateway.adminConfig;
  if (admin && !verifier) {
    throw new Error(
      `this gateway has an "admin" policy block but no verified tenant source, so there is no way to tell ` +
        `an administrator from anyone else. Configure tenant.source.kind "jwt-verified", or drop the admin ` +
        `block and use "hmcp-gateway exposure" instead.`
    );
  }
  /*
   * A socket other machines can reach, and nothing that tells one caller from
   * another: refuse to start. Whoever connects would get every tool the
   * policy allows, which is the configuration nobody chooses on purpose and
   * the one a `--host 0.0.0.0` typed in a hurry produces. Loopback is left
   * alone -- it is reachable by the same local user stdio already trusts.
   */
  const staticToken = verifier ? undefined : options.bearerToken;
  if (options.bearerToken !== undefined && options.bearerToken.length < 16) {
    throw new Error(
      `the gateway's bearer token is ${options.bearerToken.length} characters; use at least 16. ` +
        `Generate one with: openssl rand -base64 32`
    );
  }
  const authenticate = options.authenticate;
  /*
   * The gateway's own sign-in counts as authentication: startup has checked
   * above that its authenticator is there, and it refuses every caller it
   * does not vouch for (see the end of `handle`). A plug-in authenticator
   * given without the block does not count here, as before.
   */
  const signInServed = gateway.authorizationServerConfig?.enabled === true;
  if (!isLoopback(host) && !verifier && !staticToken && !signInServed) {
    throw new Error(
      `refusing to listen on ${host} with no way to authenticate callers: anyone who can reach that ` +
        `address would be able to call every tool this policy allows. Set HMCP_GATEWAY_TOKEN to a secret ` +
        `(openssl rand -base64 32) and have clients send it as "Authorization: Bearer <token>", ` +
        `or bind to 127.0.0.1.`
    );
  }
  /*
   * The same rule for a public URL, whatever the bind address. A reverse
   * proxy on this machine connects over loopback and passes the public Host
   * through, so a loopback bind is no protection once that Host is answered:
   * the internet would get every tool this policy allows.
   */
  if (publicUrl && !isLoopbackUrl(publicUrl) && !verifier && !staticToken && !authenticate) {
    throw new Error(
      `refusing to answer to ${publicUrl.origin} with no way to authenticate callers: a reverse proxy in front ` +
        `of this gateway would let anyone who can reach that address call every tool this policy allows. Set ` +
        `HMCP_GATEWAY_TOKEN to a secret (openssl rand -base64 32) and have clients send it as ` +
        `"Authorization: Bearer <token>", configure tenant.source.kind "jwt-verified", or leave out the ` +
        `public URL (--public-url, HMCP_PUBLIC_URL).`
    );
  }
  const routes = extraRoutes(options.routes ?? []);
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const idleMs = options.sessionIdleMs ?? DEFAULT_IDLE_MS;
  const allowed = new Set((options.allowedHosts ?? ["127.0.0.1", "localhost", "[::1]"]).map((h) => h.toLowerCase()));
  // The public URL's host is a name this gateway was deployed under by definition. Said, because it widens.
  if (publicUrl && !allowed.has(publicUrl.hostname)) {
    allowed.add(publicUrl.hostname);
    log(`[hmcp-gateway] also answering to host ${publicUrl.hostname} (from the public URL ${publicUrl.origin})`);
  }
  const sessions = new Map<string, Session>();

  function drop(id: string): void {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    void session.transport.close().catch(() => undefined);
    void session.server.close().catch(() => undefined);
  }

  /*
   * A client that goes away without a DELETE leaves its session behind, and a
   * long-lived hosted process would accumulate them for ever. The sweep is
   * unreferenced so it never keeps the process alive on its own.
   */
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, session] of sessions) if (session.lastSeen < cutoff) drop(id);
  // A quarter of the TTL, so a session is dropped within 25%% of its deadline
  // rather than whenever a fixed timer next happens to fire. Floored so a
  // short TTL cannot turn this into a hot loop.
  }, Math.max(250, Math.floor(idleMs / 4)));
  sweeper.unref?.();

  async function openSession(owner: string | undefined): Promise<Session> {
    const { server } = gateway.newSessionServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, session);
        session.lastSeen = Date.now();
      }
    });
    const session: Session = { server, transport, owner, lastSeen: Date.now() };
    await server.connect(transport);
    /*
     * The transport is the authority on when a session ends -- a DELETE, a
     * dropped connection -- so eviction hangs off it rather than being
     * inferred here. Chained *after* connect and around whatever the SDK
     * installed, because `Protocol.connect` assigns `transport.onclose`
     * itself: setting it beforehand looks right and is silently discarded.
     */
    const inner = transport.onclose;
    transport.onclose = () => {
      inner?.();
      const id = transport.sessionId;
      if (id) sessions.delete(id);
    };
    return session;
  }

  /**
   * The administrative surface: three routes, one tenant, one bit.
   *
   * The tenant is always the one this caller's own token proved. It is never
   * a path segment and never a body field -- a "act for any tenant" mode is
   * a different trust model, and cross-tenant work belongs to whoever holds
   * the database file, which is the CLI.
   */
  async function handleAdmin(url: URL, req: IncomingMessage, res: ServerResponse, auth: AuthInfo): Promise<void> {
    // Written by the verification step above, which is the only way to
    // reach here: `isAdminPath` implies `admin`, and `admin` implies a
    // verifier, so `auth` is always present and always carries both.
    const { tenant, actor } = auth.extra as unknown as GatewayAuthExtra;
    const scoped = gateway.scopedFor(tenant);

    if (!(auth.scopes ?? []).includes(admin!.scope)) {
      /*
       * Audited, unlike a token that fails verification. This one named a
       * tenant, so there is somewhere to file it; an unverified token
       * establishes nothing, and letting it append to a hash-chained log
       * would make the log an amplifier.
       */
      // The one string here a caller without the scope chooses. Bounded, and
      // left encoded if it does not decode, before it goes into the log.
      const tool = (
        url.pathname.startsWith("/admin/v1/exposure/")
          ? (decodePathSegment(url.pathname.slice("/admin/v1/exposure/".length)) ?? url.pathname)
          : url.pathname
      ).slice(0, MAX_RECORDED_PATH);
      gateway.adminAudit(actor, `admin:${randomUUID()}`).append({
        tool,
        decision: "deny",
        outcome: "denied",
        tenant,
        rule_id: ADMIN_DENIED_RULE,
        reason: `${actor} asked to administer this gateway without the required scope`
      });
      send(res, 403, "forbidden", "this token does not carry the scope required to administer this gateway");
      return;
    }

    const path = url.pathname.slice("/admin/v1/".length);

    if (path === "tools") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      /*
       * The same join a console makes over the published rows, from the one
       * shared implementation, so an operator asking the gateway directly and
       * an operator looking at a console are told the same thing.
       */
      sendJson(res, 200, {
        tenant,
        tools: toolSurfaceOf(gateway.inventoryInputs(), scoped.listDisabledTools())
      });
      return;
    }

    if (path === "exposure") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      sendJson(res, 200, {
        tenant,
        disabled: scoped.listDisabledTools().map((r) => ({ tool: r.tool, ...describeRow(r) }))
      });
      return;
    }

    if (path.startsWith("exposure/")) {
      if (req.method !== "PUT") return methodNotAllowed(res, "PUT");
      const tool = decodePathSegment(path.slice("exposure/".length));
      if (tool === undefined) {
        send(res, 400, "bad-request", "the tool name in the path is not valid percent-encoding");
        return;
      }
      // Validated against the live surface, so a typo cannot write an orphan
      // row that looks like protection and guards nothing.
      const entry = gateway.inventory().find((e) => e.localName === tool);
      if (!entry) {
        send(res, 404, "not-found", `this gateway exposes no tool named ${JSON.stringify(tool)}`);
        return;
      }
      const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
      let change;
      try {
        change = parseExposureChange({ tool, disabled: body["disabled"], reason: body["reason"] ?? "" });
      } catch (err) {
        throw unprocessable(`invalid exposure change: ${(err as Error).message}`);
      }

      try {
        const result = applyExposureChange({
          scoped,
          audit: gateway.adminAudit(actor, `admin:${randomUUID()}`),
          change,
          actor,
          effect: entry.effect ?? null,
          channel: "the admin API"
        });
        sendJson(res, 200, {
          tool,
          tenant,
          ...result,
          exposure: describeRow(scoped.toolExposure(tool))
        });
      } catch (err) {
        if (err instanceof ExposureAuditFailed) throw new HttpError(500, "audit-failed", err.message);
        throw err;
      }
      return;
    }

    send(res, 404, "not-found", "no such admin route");
  }

  /**
   * The extra route this request is for, if any. Only consulted to decide the
   * Origin exemption, before the URL is parsed for routing; a URL that does
   * not parse matches no route, so it gets no exemption.
   */
  function routeFor(req: IncomingMessage, name: string): ExtraRoute | undefined {
    if (routes.size === 0) return undefined;
    try {
      return routes.get(new URL(req.url ?? "/", `http://${name}`).pathname);
    } catch {
      return undefined;
    }
  }

  /**
   * Refuses a caller at `/mcp` whose scopes include the policy's admin scope,
   * or, when `reserved` is set, {@link RESERVED_ADMIN_SCOPE}; says whether it
   * did. See the verified-token branch below for why one token must not do
   * both jobs.
   */
  function refusedAdminScope(res: ServerResponse, scopes: readonly string[], reserved: boolean): boolean {
    const held = [admin?.scope, reserved ? RESERVED_ADMIN_SCOPE : undefined].find(
      (scope) => scope !== undefined && scopes.includes(scope)
    );
    if (held === undefined) return false;
    send(
      res,
      403,
      "forbidden",
      `this token carries the ${held} scope, which administers the gateway. An agent must ` +
        `present a token without it; administration happens on /admin/v1, not here.`
    );
    return true;
  }

  const http = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      process.stderr.write(`[hmcp-gateway] ${(err as Error).stack ?? err}\n`);
      if (!res.headersSent) send(res, 500, "internal", "the gateway failed to handle this request");
      // A response already under way cannot be turned into an error; cut it
      // off rather than leave the client waiting on a half-sent reply. One
      // already finished is left alone, as before.
      else if (!res.writableEnded) res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res);

    const name = hostName(req.headers.host);
    if (!name || !allowed.has(name)) {
      // Before anything else, including before the session lookup: a request
      // that fails this check must not be able to learn whether a session id
      // exists.
      send(res, 403, "forbidden", `this gateway does not answer to host ${JSON.stringify(req.headers.host ?? "")}`);
      return;
    }

    /*
     * A browser attaches `Origin` to a cross-origin request; an MCP client
     * that is not a browser sends none. So a request carrying one is a web
     * page driving this gateway, and the Host check above does not cover
     * that: a page on any site can address `http://127.0.0.1:<port>` by its
     * real name. Refused unless the operator allowed that page.
     */
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin) && !routeFor(req, name)?.originExempt) {
      send(
        res,
        403,
        "forbidden",
        `this gateway does not accept requests from the web origin ${JSON.stringify(origin)}; ` +
          `start it with --allow-origin ${origin} if that page is meant to connect`
      );
      return;
    }

    /*
     * Two surfaces, and nothing about exposure appears on the first one.
     *
     * `/mcp` is what the model talks to. An exposure switch reachable there
     * would be reachable through the exact channel it exists to restrain:
     * upstream tool results are untrusted text this gateway already scans for
     * injection, so one injected result would be one call away from the model
     * clearing its own kill switch, or disabling the tenant's whole surface.
     * Even a read-only "list the switches" tool would hand it a map of the
     * levers. The agent learns a tool is off from the refusal, which is all
     * it needs.
     *
     * `/admin/v1` is what a person talks to, and it exists only when an
     * `admin` block is configured -- otherwise these paths are an ordinary
     * 404, because a 403 would confirm the feature is there.
     */
    const url = new URL(req.url ?? "/", `http://${name}`);
    const isAdminPath = admin !== undefined && url.pathname.startsWith("/admin/v1/");
    if (url.pathname !== "/mcp" && !isAdminPath) {
      const route = routes.get(url.pathname);
      if (route) {
        try {
          if (await route.handle(req, res, url)) return;
        } catch (err) {
          if (err instanceof HttpError) {
            send(res, err.status, err.code, err.message);
            return;
          }
          throw err;
        }
      }
      send(res, 404, "not-found", "the MCP endpoint is at /mcp");
      return;
    }

    /*
     * Authenticate before anything stateful. The token is verified on every
     * request rather than once per session: a session id is not a credential,
     * and binding authorization to it would mean a token that has since
     * expired or been revoked keeps working for as long as the client holds
     * the session open.
     */
    let auth: AuthInfo | undefined;
    // Set once the authenticator option has vouched for the caller, which
    // then stands in for both checks below.
    let authenticated = false;
    if (authenticate && url.pathname === "/mcp") {
      /*
       * Everything wrong with an outcome below is a bug in the plug-in, not
       * in the request, so it is thrown: the caller gets the generic 500 and
       * the operator gets the reason in the log. The messages name no value
       * the caller could have chosen.
       */
      const outcome = await authenticate(req, url);
      switch (outcome.kind) {
        case "refused": {
          if (!Object.hasOwn(REFUSAL_CODES, outcome.status)) {
            throw new Error("the gateway's authenticator refused a caller with a status other than 400, 401 or 403");
          }
          if (outcome.wwwAuthenticate !== undefined) res.setHeader("WWW-Authenticate", outcome.wwwAuthenticate);
          send(res, outcome.status, outcome.code ?? REFUSAL_CODES[outcome.status]!, outcome.message);
          return;
        }
        case "authenticated": {
          const given = (outcome.auth.extra ?? {}) as Partial<GatewayAuthExtra>;
          // Without both, the call would run under the process's own tenant
          // and be recorded as `agent`.
          if (typeof given.tenant !== "string" || typeof given.actor !== "string") {
            throw new Error("the gateway's authenticator verified a caller without naming its tenant and actor");
          }
          // Not normalised here: a tenant spelled two ways would be two
          // tenants' worth of rows, and only the plug-in knows which it meant.
          if (!isNormalTenant(given.tenant)) {
            throw new Error("the gateway's authenticator named a tenant that is not in normalised form");
          }
          const actor = flatActor(given.actor);
          if (actor === undefined) throw new Error("the gateway's authenticator named an empty actor");
          if (refusedAdminScope(res, outcome.auth.scopes ?? [], true)) return;
          // The marker keeps this token from ever being passed through to an
          // upstream; see `contextFor` in gateway.ts.
          const extra: GatewayAuthExtra = { tenant: given.tenant, actor, source: "authenticator" };
          auth = { ...outcome.auth, extra: { ...outcome.auth.extra, ...extra } };
          authenticated = true;
          break;
        }
        case "not-mine":
          break;
        default:
          throw new Error(
            `the gateway's authenticator returned an outcome of unknown kind ${JSON.stringify((outcome as { kind?: unknown }).kind)}`
          );
      }
    }

    if (verifier && !authenticated) {
      const header = tenantConfig?.source.kind === "jwt-verified" ? tenantConfig.source.header_name : "authorization";
      const token = bearerToken(req.headers, header);
      if (!token) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="hmcp-gateway"');
        send(res, 401, "unauthorized", `this gateway requires a bearer token in the ${header} header`);
        return;
      }
      try {
        const claim = await verifier.verify(token);
        /*
         * One token must not be able to do both jobs. An agent holding a
         * token that carries the admin scope could clear its own kill switch
         * over this surface, which is the single thing the switch exists to
         * prevent -- and "don't mint agent tokens with the admin scope" is a
         * convention, not a control. This makes it a control. It breaks the
         * deployment where one human's token does everything, which is
         * exactly the configuration being refused.
         */
        if (url.pathname === "/mcp" && refusedAdminScope(res, claim.scopes, false)) return;
        // Computed once. `clientId` carries the same value rather than a
        // second, differently-formatted copy of "who is calling".
        const actor = tokenActor(claim.subject);
        const extra: GatewayAuthExtra = { tenant: claim.tenant, actor };
        auth = { token, clientId: actor, scopes: [...claim.scopes], extra: { ...extra } };
      } catch (err) {
        if (err instanceof TenantError) {
          /*
           * To the log, not the audit trail: an unverified token establishes
           * nothing, so there is no tenant to file a record under, and letting
           * anyone who can reach the socket append to a hash-chained log would
           * make the log an amplifier. The token itself is never written.
           */
          log(`[hmcp-gateway] refused a bearer token on ${req.method} ${url.pathname}: ${err.message}`);
          send(res, 403, "forbidden", TOKEN_REFUSED);
          return;
        }
        throw err;
      }
    }

    if (staticToken && !authenticated) {
      /*
       * Checked on every request, like the verified token above and for the
       * same reason: a session id is not a credential. One answer whether the
       * token was absent or wrong, so the response says nothing about which.
       */
      const presented = bearerToken(req.headers, "authorization");
      if (!presented || !constantTimeEquals(presented, staticToken)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="hmcp-gateway"');
        send(res, 401, "unauthorized", "this gateway requires its bearer token in the authorization header");
        return;
      }
    }

    /*
     * An authenticator means callers are expected to sign in. One it did not
     * recognise, with nothing else here to check them, is refused rather than
     * let in on the strength of arriving over loopback: that allowance is for
     * a gateway that authenticates nobody, and this one does.
     */
    if (authenticate && url.pathname === "/mcp" && !authenticated && !verifier && !staticToken) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="hmcp-gateway"');
      send(res, 401, "unauthorized", "this gateway requires a bearer token in the authorization header");
      return;
    }

    const id = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(id) ? id[0] : id;

    // The SDK reads the credential off the request object and surfaces it to
    // handlers as `extra.authInfo`; this is its designated hook.
    const authed = req as IncomingMessage & { auth?: AuthInfo };
    if (auth) authed.auth = auth;

    try {
      // Inside the try, so an HttpError it raises reaches the mapping below
      // rather than escaping as a 500.
      if (isAdminPath) {
        await handleAdmin(url, req, res, auth!);
        return;
      }

      if (sessionId) {
        const session = sessions.get(sessionId);
        /*
         * A session belongs to whoever opened it. The token is verified on
         * every request, but that only establishes who is asking -- without
         * this, a second tenant holding the id could use the first tenant's
         * session, and an approval prompt for its calls would go down the
         * first tenant's connection. Answered exactly like an unknown id, so
         * it does not confirm that the session exists.
         */
        if (!session || session.owner !== ownerOf(auth)) {
          // The spec's answer for a session the server no longer holds; the
          // client is expected to initialize again rather than retry.
          send(res, 404, "no-session", "unknown or expired MCP session; initialize again");
          return;
        }
        session.lastSeen = Date.now();
        await session.transport.handleRequest(authed, res);
        return;
      }

      // No session id: either an initialize, or a client that has lost its
      // session. The transport tells the two apart and answers accordingly.
      if (sessions.size >= maxSessions) {
        // Each session holds a protocol object and a transport. Without a
        // ceiling, `initialize` in a loop is all it takes to exhaust the
        // process; idle ones are swept, so this clears on its own.
        res.setHeader("Retry-After", String(Math.ceil(idleMs / 4000)));
        send(res, 503, "too-many-sessions", `this gateway already holds ${maxSessions} sessions; try again shortly`);
        return;
      }
      const session = await openSession(ownerOf(auth));
      await session.transport.handleRequest(authed, res);
    } catch (err) {
      if (err instanceof HttpError) {
        send(res, err.status, err.code, err.message);
        return;
      }
      throw err;
    }
  }

  // Every refusal has passed: a gateway.yaml reload must now keep to what startup allowed.
  gateway.markServingSignIn();
  await new Promise<void>((resolve) => http.listen(options.port, host, resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : options.port;

  return {
    http,
    port,
    sessionCount: () => sessions.size,
    async close() {
      clearInterval(sweeper);
      for (const id of [...sessions.keys()]) drop(id);
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  };
}
