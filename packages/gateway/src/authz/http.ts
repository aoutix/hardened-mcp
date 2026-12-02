import { BlockList, isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { embeddedIPv4 } from "hmcp-core";

/**
 * What the token, registration and revocation endpoints share: reading a
 * request body strictly, answering with an OAuth error, and naming the caller's
 * address for the rate limits.
 *
 * These endpoints are called machine to machine, by an AI app's servers. So
 * every refusal is the JSON error RFC 6749 section 5.2 describes,
 * `{"error": "...", "error_description": "..."}`, which the apps' OAuth
 * libraries (the MCP SDK's among them) parse into a typed error. The
 * description is fixed text for each case and never repeats anything the
 * caller sent: a value echoed back is a value someone can use to probe, or to
 * put words in a log viewer's mouth.
 */

/** The largest body these endpoints read. A real request is a few hundred bytes. */
export const MAX_OAUTH_BODY_BYTES = 16 * 1024;

/**
 * How long a body may take to arrive, in all. A real one arrives in one
 * packet; a caller trickling bytes to hold the connection open is cut off,
 * the request destroyed and nothing answered.
 */
export const BODY_READ_TIMEOUT_MS = 10_000;

/** How deeply a JSON body may nest. Client metadata is two levels deep. */
export const MAX_JSON_DEPTH = 20;

/** The error codes these endpoints answer with. */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_scope"
  | "invalid_target"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "temporarily_unavailable"
  | "too_many_requests";

/** A refusal on its way to becoming a response. */
export class OAuthHttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 405 | 413 | 429,
    readonly error: OAuthErrorCode,
    readonly description: string,
    readonly headers: Readonly<Record<string, string>> = {}
  ) {
    super(description);
  }
}

/**
 * The challenge sent with every `invalid_client`. RFC 6749 section 5.2
 * requires it when the client tried HTTP Basic; sending it on every client
 * failure is allowed, and tells a client that guessed `none` which method to
 * use instead.
 */
export const CLIENT_AUTH_CHALLENGE = 'Basic realm="hmcp-gateway", charset="UTF-8"';

/** Status for each code. `invalid_client` is 401; the rest are 400 unless built otherwise. */
export function invalidClient(description: string): OAuthHttpError {
  return new OAuthHttpError(401, "invalid_client", description, { "WWW-Authenticate": CLIENT_AUTH_CHALLENGE });
}

export function invalidRequest(description: string): OAuthHttpError {
  return new OAuthHttpError(400, "invalid_request", description);
}

/**
 * 429 with `Retry-After`. `too_many_requests` is not one of RFC 6749's codes
 * (it has none for this); it is the one the MCP SDK's own servers send and
 * its clients map to a typed error.
 */
export function rateLimited(retryAfterSeconds: number): OAuthHttpError {
  return new OAuthHttpError(429, "too_many_requests", "too many requests; try again later", {
    "Retry-After": String(retryAfterSeconds)
  });
}

/**
 * `Cache-Control: no-store` and `Pragma: no-cache` (RFC 6749 section 5.1) on
 * every answer that may carry a secret. The listener already sends the first
 * on every response; both are set here so these endpoints do not rely on it.
 */
export function noStore(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
}

export function sendOAuthJson(res: ServerResponse, status: number, body: unknown): void {
  noStore(res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function sendOAuthError(res: ServerResponse, err: OAuthHttpError): void {
  for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
  sendOAuthJson(res, err.status, { error: err.error, error_description: err.description });
}

/** 405 for anything but POST. Browsers' CORS preflight (OPTIONS) included: no CORS is offered. */
export function requirePost(req: IncomingMessage): void {
  if (req.method !== "POST") {
    throw new OAuthHttpError(405, "invalid_request", "this endpoint accepts POST only", { Allow: "POST" });
  }
}

/**
 * True when the request's Content-Type is `media` with, at most, a
 * `charset=utf-8` parameter. Anything else (another charset, other
 * parameters, a missing header) is refused: a body in another encoding would
 * be read as something other than what was sent.
 */
function contentTypeIs(req: IncomingMessage, media: string): boolean {
  const raw = req.headers["content-type"];
  if (typeof raw !== "string") return false;
  const [type, ...params] = raw.split(";").map((part) => part.trim());
  if (type!.toLowerCase() !== media) return false;
  return params.every((param) => /^charset\s*=\s*"?utf-8"?$/i.test(param));
}

/** Thrown when a body did not arrive in time. The request is already destroyed; nothing is answered. */
export class BodyTimeout extends Error {
  constructor() {
    super("the request body did not arrive in time");
  }
}

/**
 * The raw body, at most `MAX_OAUTH_BODY_BYTES`. A declared length over the
 * cap is refused before anything is read; a body that grows past it is cut
 * off. Either way the connection is closed after the answer, so the rest of
 * the upload is never read. A body not complete within `timeoutMs` gets no
 * answer at all: the request (and its connection) is destroyed.
 */
async function readCapped(req: IncomingMessage, res: ServerResponse, timeoutMs: number): Promise<Buffer> {
  const tooLarge = () => {
    res.setHeader("Connection", "close");
    return new OAuthHttpError(413, "invalid_request", "the request body is too large");
  };
  const declared = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > MAX_OAUTH_BODY_BYTES) throw tooLarge();
  /*
   * Events rather than `for await`: leaving that loop early destroys the
   * request, and with it the socket the 413 has to go out on. Here the
   * request is paused instead, and `Connection: close` ends it after the answer.
   */
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      done();
      req.destroy();
      reject(new BodyTimeout());
    }, timeoutMs);
    timer.unref?.();
    const done = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onError);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OAUTH_BODY_BYTES) {
        done();
        req.pause();
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      done();
      resolve(Buffer.concat(chunks));
    };
    const onError = () => {
      done();
      reject(invalidRequest("the request body was not received"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onError);
  });
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function utf8(bytes: Buffer, what: string): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw invalidRequest(`the ${what} is not valid UTF-8`);
  }
}

/** Parameters as RFC 6749 reads them: each name at most once, an empty value the same as absent. */
export type OAuthParams = ReadonlyMap<string, string>;

/**
 * An `application/x-www-form-urlencoded` body (the token and revocation
 * endpoints), read strictly.
 *
 *   - A name given twice is refused (RFC 6749 section 3.1), whatever the
 *     values: which one counts must never depend on who reads the body.
 *     `repeatable` names are the exception, for the caller to refuse with a
 *     more precise error; their values are joined with a space.
 *   - A parameter with no value is treated as absent (section 3.1 again).
 *   - Bad percent-encoding or bytes that are not UTF-8 are refused, rather
 *     than read as replacement characters.
 */
export async function readForm(
  req: IncomingMessage,
  res: ServerResponse,
  timeoutMs: number = BODY_READ_TIMEOUT_MS
): Promise<{ params: OAuthParams; repeated: ReadonlySet<string> }> {
  if (!contentTypeIs(req, "application/x-www-form-urlencoded")) {
    throw invalidRequest("send the parameters as application/x-www-form-urlencoded");
  }
  const text = utf8(await readCapped(req, res, timeoutMs), "request body");
  const seen = new Map<string, string>();
  const repeated = new Set<string>();
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const rawName = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
    let name: string;
    let value: string;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, " "));
      value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    } catch {
      throw invalidRequest("the request body is not valid form encoding");
    }
    if (seen.has(name)) repeated.add(name);
    seen.set(name, seen.has(name) ? `${seen.get(name)} ${value}` : value);
  }
  const params = new Map<string, string>();
  for (const [name, value] of seen) if (value !== "") params.set(name, value);
  return { params, repeated };
}

/** Refuses any parameter given more than once, except those named. */
export function refuseRepeated(repeated: ReadonlySet<string>, except: readonly string[] = []): void {
  for (const name of repeated) {
    if (!except.includes(name)) throw invalidRequest("a parameter was given more than once");
  }
}

/**
 * True when JSON text nests arrays and objects deeper than `max`. A scan of
 * the text, without recursion, so that it is cheap and cannot itself
 * overflow; brackets inside strings are skipped.
 */
export function jsonTooDeep(text: string, max: number = MAX_JSON_DEPTH): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      if (++depth > max) return true;
    } else if (c === "}" || c === "]") depth--;
  }
  return false;
}

/**
 * A JSON object body (the registration endpoint), read strictly. Nesting
 * deeper than `MAX_JSON_DEPTH` is refused before it is parsed.
 */
export async function readJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  timeoutMs: number = BODY_READ_TIMEOUT_MS
): Promise<Record<string, unknown>> {
  if (!contentTypeIs(req, "application/json")) {
    throw new OAuthHttpError(400, "invalid_client_metadata", "send the client metadata as application/json");
  }
  const text = utf8(await readCapped(req, res, timeoutMs), "request body");
  if (jsonTooDeep(text)) throw new OAuthHttpError(400, "invalid_client_metadata", "the request body nests too deeply");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new OAuthHttpError(400, "invalid_client_metadata", "the request body is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new OAuthHttpError(400, "invalid_client_metadata", "the client metadata must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/**
 * Runs one endpoint: every `OAuthHttpError` it throws becomes the JSON error
 * response. Anything else is a bug and goes on to the listener's generic 500.
 */
export function oauthEndpoint(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      // A body that never arrived: the request is gone, and so is anyone to answer.
      if (err instanceof BodyTimeout) return true;
      if (!(err instanceof OAuthHttpError) || res.headersSent) throw err;
      sendOAuthError(res, err);
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// The caller's address
// ---------------------------------------------------------------------------

/** An address as one spelling: IPv4-mapped IPv6 as IPv4, IPv6 lower-case, zone dropped. */
function normalizeIp(raw: string): string | undefined {
  let ip = raw.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind === 6) return ip.toLowerCase();
  return undefined;
}

/** The eight groups of an IPv6 address, each as a number. */
function ipv6Groups(ip: string): number[] {
  // An embedded IPv4 tail (::1.2.3.4) becomes its two groups.
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  let text = ip;
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${ip.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? text.split("::") : [text, undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : new Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((g) => parseInt(g, 16));
}

/**
 * The key the rate limits count a caller under: an IPv4 address as itself,
 * an IPv6 address by its /64. One IPv6 host is usually given a whole /64, so
 * counting single addresses would hand one caller 2^64 separate allowances.
 * An IPv6 address that wraps an IPv4 one (NAT64's 64:ff9b::/96, 6to4, the
 * mapped and translated forms) counts as that IPv4 address, so a caller
 * cannot be two callers by writing one address two ways.
 */
export function rateLimitKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const wrapped = embeddedIPv4(ip);
  if (wrapped !== null) return wrapped;
  const groups = ipv6Groups(ip).slice(0, 4).map((g) => g.toString(16));
  return `${groups.join(":")}::/64`;
}

/** This machine: a proxy here is always believed (with --trust-proxy). */
const LOOPBACK_PEERS = (() => {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addAddress("::1", "ipv6");
  return list;
})();

/** Without a `trusted_proxies` list, also every private network: loopback plus these. */
const PRIVATE_PEERS = (() => {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4"); // loopback
  list.addSubnet("10.0.0.0", 8, "ipv4"); // RFC 1918
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4"); // link-local
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6"); // unique-local
  list.addSubnet("fe80::", 10, "ipv6"); // link-local
  return list;
})();

/** How far to believe a reverse proxy's `X-Forwarded-For`. */
export interface ProxyTrust {
  /** `--trust-proxy`. Off, the header is never read. */
  readonly enabled: boolean;
  /**
   * `authorization_server.trusted_proxies`. Empty, any peer on loopback or a
   * private network is believed. Non-empty, only these and loopback are.
   */
  readonly trustedProxies?: readonly string[];
}

/**
 * A test for "this peer is a proxy whose header we believe".
 *
 * The default, with no `trusted_proxies` list, trusts the whole private
 * network: anything on loopback, RFC 1918, unique-local or link-local
 * addresses. That suits a gateway whose only private neighbour is its proxy,
 * but on a shared network any machine there could name any caller address it
 * likes and spread its requests over many allowances. Listing the proxies
 * narrows trust to exactly them (plus loopback, for a proxy on this machine).
 */
export function proxyTrust(trust: ProxyTrust): (peer: string) => boolean {
  if (!trust.enabled) return () => false;
  const base = (trust.trustedProxies ?? []).length > 0 ? LOOPBACK_PEERS : PRIVATE_PEERS;
  const listed = new BlockList();
  for (const entry of trust.trustedProxies ?? []) {
    const slash = entry.indexOf("/");
    const address = slash === -1 ? entry : entry.slice(0, slash);
    const family = isIP(address) === 6 ? "ipv6" : "ipv4";
    if (slash === -1) listed.addAddress(address, family);
    else listed.addSubnet(address, Number(entry.slice(slash + 1)), family);
  }
  return (peer) => {
    const family = isIP(peer) === 6 ? "ipv6" : isIP(peer) === 4 ? "ipv4" : undefined;
    if (family === undefined) return false;
    return base.check(peer, family) || listed.check(peer, family);
  };
}

/**
 * Who is calling, for the rate limits: the socket's peer address, or the
 * last address in `X-Forwarded-For` when the peer is a proxy we believe.
 *
 * A peer is believed only with `--trust-proxy` on, and then: with no
 * `authorization_server.trusted_proxies` list, when it is on this machine or
 * any private network (loopback, RFC 1918, unique-local, link-local); with a
 * list, only when it is on that list or on loopback. A caller that reaches
 * the gateway directly from the internet is never believed, whatever header
 * it sends.
 *
 * One proxy is assumed: the believed proxy appends the address it saw, so
 * the last entry is the only one it vouches for, and everything before it
 * was written by the caller. Behind two proxies (a CDN, then nginx), the last
 * entry is the CDN's address and every caller would share its allowance.
 * A header that is missing, or whose last entry is not an IP address, falls
 * back to the peer address, so a caller cannot escape the limits by sending a
 * malformed one.
 */
export function clientAddress(req: IncomingMessage, believes: (peer: string) => boolean): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? "") ?? "unknown";
  if (!believes(peer)) return peer;
  const lines = req.headersDistinct?.["x-forwarded-for"] ?? [];
  const entries = lines.join(",").split(",");
  const last = entries[entries.length - 1];
  return (last === undefined ? undefined : normalizeIp(last)) ?? peer;
}
