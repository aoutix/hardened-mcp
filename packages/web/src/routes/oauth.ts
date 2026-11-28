/** Sign-in start/complete/flow status. Workstream C. */
import { lookup } from "node:dns/promises";
import {
  EgressConfigSchema,
  EgressDenied,
  EgressGuard,
  SECRET_NAME,
  SecretNameSchema,
  SecretStore,
  isIpLiteral,
  type OAuthClientRegistration
} from "hmcp-core";
import {
  NoDynamicRegistration,
  SignInProblem,
  begin,
  complete,
  discover,
  egressFetchLike,
  oauthErrorCode,
  register,
  type Discovered,
  type FetchLike
} from "hmcp-gateway";
import { z } from "zod";
import type { ApiOptions } from "../api.js";
import type { OAuthCompleteResponse, OAuthFlowResponse, OAuthStartResponse } from "../contracts/onboarding.js";
import { conflict, HttpError, notFound, route, unprocessable, type Route } from "../http.js";
import { OAuthFlows } from "../model/oauth-flows.js";

/**
 * "Sign in with Notion", from the console.
 *
 * The browser half is a new tab on the provider's page, which comes back to
 * `http://<the host the console is open at>:<console port>/oauth/callback`
 * (127.0.0.1, localhost or [::1]: cookies are per host). Session cookies are
 * SameSite=Strict, so that top-level navigation from the provider arrives
 * without them: the callback is therefore a UI page that does nothing by
 * itself, and only its `POST /complete` -- which carries the session and the
 * CSRF header like every other mutating call -- finishes anything.
 *
 * Every request the console makes on the way goes through an egress guard
 * built for that one request and allowing exactly the host being contacted,
 * GET and POST only, https only, private addresses refused, redirects
 * refused. The one exception is opt-in and narrow: see
 * `HMCP_OAUTH_ALLOW_LOOPBACK` below. Nothing that leaves here carries a token, a client secret or the
 * PKCE verifier: the browser gets the authorize URL and a state, and later a
 * yes or a plain-words no.
 */

export interface OAuthRouteOptions {
  /**
   * The console's own port, for the redirect URI. CONTRACT REQUEST: belongs
   * on ApiOptions; until then it is read here or from HMCP_WEB_PORT.
   */
  readonly consolePort?: number;
  /** The locked-keys file. Defaults to `new SecretStore()`. */
  readonly secrets?: SecretStore;
  /** Flows in progress; defaults to one table per route set. */
  readonly oauthFlows?: OAuthFlows;
  /**
   * Tests only: let the console reach a provider on loopback over plain
   * http. Never set by the CLI; nothing in production reads it.
   */
  readonly oauthAllowLoopbackForTests?: boolean;
}

const StartSchema = z
  .object({
    serverUrl: z.string().min(1).max(2048),
    secretName: SecretNameSchema,
    label: z.string().max(200).optional(),
    clientId: z.string().min(1).max(512).optional(),
    clientSecret: z.string().min(1).max(1024).optional()
  })
  .strict();

const CompleteSchema = z
  .object({
    state: z.string().min(1).max(256),
    code: z.string().min(1).max(4096).optional(),
    error: z.string().max(256).optional(),
    error_description: z.string().max(2048).optional()
  })
  .strict();

/**
 * `HMCP_OAUTH_ALLOW_LOOPBACK=1`, set in the console's environment, lets
 * sign-in reach a provider on this computer -- 127.0.0.1, ::1 or localhost --
 * over plain http. For testing, and for someone running their own MCP server
 * and sign-in locally. It is read only by the console's routes, and it never
 * opens anything beyond loopback: a provider on the local network
 * (10.x, 192.168.x, 169.254.x, ...) is refused with or without it, because
 * that is where a hostile address in a server's metadata would point.
 */
export const OAUTH_ALLOW_LOOPBACK_ENV = "HMCP_OAUTH_ALLOW_LOOPBACK";

function loopbackAllowedByEnv(): boolean {
  return process.env[OAUTH_ALLOW_LOOPBACK_ENV] === "1";
}

const bare = (hostname: string) => hostname.replace(/^\[|\]$/g, "").toLowerCase();
const isLoopbackLiteral = (address: string) => /^127\./.test(address) || address === "::1" || /^::ffff:127\./i.test(address);

/** Whether a URL's host is this computer: a loopback literal, or `localhost` resolving only to loopback. */
async function isLoopbackTarget(hostname: string): Promise<boolean> {
  const host = bare(hostname);
  if (isIpLiteral(host)) return isLoopbackLiteral(host);
  if (host !== "localhost") return false;
  try {
    const addresses = await lookup(host, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every((a) => isLoopbackLiteral(a.address));
  } catch {
    return false;
  }
}

/**
 * Why the console would not contact an address, in words a person can act
 * on. The guard's own reasons name policy settings ("set egress.allow_http"),
 * which mean nothing here: the console's sign-in guard is not configurable.
 */
function refusalWords(code: string, target: URL, loopback: boolean): string {
  const host = target.host;
  const optIn =
    ` To sign in to a server on this computer for testing, start the console with ${OAUTH_ALLOW_LOOPBACK_ENV}=1.`;
  if (loopback) {
    return (
      `${host} is on this computer${target.protocol === "http:" ? " and uses a plain http:// address" : ""}, and the ` +
      `console only signs in to servers on the internet, over https://.${optIn}`
    );
  }
  switch (code) {
    case "plaintext":
      return (
        `${host} uses a plain http:// address, which isn't encrypted, so the console won't send a sign-in over it. ` +
        `Check the server's instructions for its https:// address.`
      );
    case "ip-literal":
    case "private-address":
      return (
        `${host} is an address on your own network or a bare IP address, and the console only signs in to servers ` +
        `with a name on the internet (like https://mcp.example.com). Check the address.`
      );
    case "scheme":
      return `${host} isn't a web address the console can sign in to. Use the address starting with https://.`;
    case "url-credentials":
      return `The address has a name and password written into it. Remove them and use the plain https:// address.`;
    default:
      return `The console couldn't safely reach ${host}. Check the address.`;
  }
}

/** The guard a sign-in request to `target` goes through: that one host, and loopback only when opted into. */
async function guardFor(target: URL, allowLoopbackForTests: boolean): Promise<{ guard: EgressGuard; loopback: boolean }> {
  const loopback = (allowLoopbackForTests || loopbackAllowedByEnv()) && (await isLoopbackTarget(target.hostname));
  const guard = new EgressGuard(
    EgressConfigSchema.parse({
      allow: [target.host],
      methods: ["GET", "POST"],
      ...(loopback ? { allow_http: true, allow_ip_literals: true, block_private_ips: false } : {})
    })
  );
  return { guard, loopback };
}

/**
 * Refuses, before anything is sent, an address the sign-in guard would refuse
 * -- so the person reads why in plain words, not wrapped in a discovery error.
 */
async function precheck(serverUrl: string, allowLoopbackForTests: boolean): Promise<void> {
  let target: URL;
  try {
    target = new URL(serverUrl);
  } catch {
    throw unprocessable("That isn't a full web address. Enter the server's address, starting with https://.", { problem: "address" });
  }
  const { guard, loopback } = await guardFor(target, allowLoopbackForTests);
  try {
    const check = guard.check(target.href, "GET");
    if (!check.ok) {
      const onThisComputer = !loopback && (await isLoopbackTarget(target.hostname));
      throw unprocessable(refusalWords(check.code ?? "refused", target, onThisComputer), { problem: "egress", egress: check.code });
    }
  } finally {
    await guard.close();
  }
}

/**
 * The check `discover()` runs on every address it finds (the sign-in page,
 * the token and registration addresses, where the details are kept): the same
 * guard every request goes through, so `HMCP_OAUTH_ALLOW_LOOPBACK` means
 * exactly what it means for the server's own address -- loopback only, never
 * the local network -- and the refusal comes at start, before the address is
 * contacted or shown to anyone. A name is looked up too, so one that resolves
 * into a private network is refused here rather than at the exchange.
 */
function discoveredAddressCheck(allowLoopbackForTests: boolean): (url: URL, what: string) => Promise<void> {
  return async (url, what) => {
    const { guard } = await guardFor(url, allowLoopbackForTests);
    try {
      const check = guard.check(url.href, "POST");
      let code = check.ok ? undefined : (check.code ?? "refused");
      if (!code && !isIpLiteral(bare(url.hostname))) {
        try {
          await guard.resolveVerified(bare(url.hostname));
        } catch (err) {
          // A name that doesn't resolve fails on its own when it is used; only a private answer is refused here.
          if (err instanceof EgressDenied && err.code === "private-address") code = err.code;
        }
      }
      if (!code) return;
      const words =
        code === "private-address" || code === "ip-literal"
          ? `The server's ${what} points at an address on a private network, so the sign-in was stopped. Check the server's address, or ask its maker.`
          : code === "plaintext"
            ? `The server's ${what} is not a secure (https) address, so the sign-in was stopped.`
            : `The server's ${what} isn't one the console can safely use, so the sign-in was stopped.`;
      throw new SignInProblem("unsafe", words, undefined, `${what}: ${url.host} refused (${code})`);
    } finally {
      await guard.close();
    }
  };
}

/** A request-scoped fetch: a fresh guard per call that allows only the host it is about to contact. */
export function consoleOAuthFetch(allowLoopbackForTests = false): FetchLike {
  return async (url, init) => {
    const target = new URL(typeof url === "string" ? url : url.href);
    const { guard, loopback } = await guardFor(target, allowLoopbackForTests);
    try {
      return await egressFetchLike(guard)(url, init);
    } catch (err) {
      if (err instanceof EgressDenied) {
        const onThisComputer = !loopback && (await isLoopbackTarget(target.hostname));
        throw new EgressDenied(refusalWords(err.code, target, onThisComputer), err.code);
      }
      throw err;
    } finally {
      await guard.close();
    }
  };
}

/** "mcp.notion.com" -> "Notion". Words for messages, not identity. */
export function providerName(serverUrl: string): string {
  let host: string;
  try {
    host = new URL(serverUrl).hostname;
  } catch {
    return "The provider";
  }
  if (/^[\d.]+$/.test(host) || host.includes(":") || host === "localhost") return host;
  const labels = host.split(".");
  const name = labels.length >= 2 ? labels[labels.length - 2]! : labels[0]!;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const safeCode = (code: string | undefined) => (code && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : "unknown");

function startProblem(err: unknown, provider: string): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof NoDynamicRegistration) {
    return new HttpError(
      422,
      "no-dynamic-registration",
      `${provider} doesn't let apps sign up by themselves. Create an app in ${provider}'s developer settings, ` +
        `then enter its app ID under Advanced.`
    );
  }
  // The plain sentence is the message; the technical reason only ever travels as detail.
  if (err instanceof SignInProblem) return unprocessable(err.message, { problem: err.code, ...(err.detail ? { detail: err.detail } : {}) });
  if (err instanceof EgressDenied) {
    return unprocessable(`The console couldn't reach ${provider} safely: ${err.message}`, { problem: "egress", egress: err.code });
  }
  const code = oauthErrorCode(err);
  if (code) return unprocessable(`${provider} refused to let this console sign in (${safeCode(code)}).`, { problem: "rejected" });
  return unprocessable(`Couldn't start the sign-in with ${provider}. Check the address and try again.`, { problem: "unknown" });
}

function finishProblem(err: unknown, provider: string): string {
  if (err instanceof EgressDenied) return `The console couldn't reach ${provider} to finish signing in: ${err.message}`;
  const code = oauthErrorCode(err);
  if (code === "invalid_grant") return `${provider} didn't accept the sign-in. Start again.`;
  if (code) return `${provider} couldn't finish the sign-in (${safeCode(code)}). Start again.`;
  return `${provider} couldn't finish the sign-in. Start again.`;
}

/** The names the console answers to (http.ts's Host check), as they go in a URL. */
const CONSOLE_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/**
 * Where the provider sends the browser back to: the console, at the host the
 * browser has it open at. Cookies are per host, so a console opened at
 * http://localhost:7777 that sent the sign-in back to 127.0.0.1 would arrive
 * with no session. Only the console's own names on its own port are
 * followed; anything else gets 127.0.0.1. Kept with the flow, so /complete
 * sends exactly the same one.
 */
function redirectUriFor(options: OAuthRouteOptions, requestHost: string | undefined): string {
  const port = options.consolePort ?? Number(process.env["HMCP_WEB_PORT"] ?? NaN);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw unprocessable("The console doesn't know its own address, so it can't receive the sign-in. Restart the console.");
  }
  const name = CONSOLE_HOSTS.find((h) => requestHost?.toLowerCase() === `${h}:${port}`) ?? "127.0.0.1";
  return `http://${name}:${port}/oauth/callback`;
}

/** Two server addresses as the same sign-in target, ignoring how they are spelled. */
function sameServer(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/** "notion_signin" -> "notion_signin_2", the first that is free and valid. */
function freeName(store: SecretStore, name: string): string {
  for (let n = 2; n < 100; n++) {
    const suffix = `_${n}`;
    const candidate = `${name.slice(0, 64 - suffix.length)}${suffix}`;
    if (SECRET_NAME.test(candidate) && !store.get(candidate)) return candidate;
  }
  return `${name.slice(0, 50)}_new`;
}

/** A registration this console already made with the same provider and redirect, if one is stored. */
function storedRegistration(store: SecretStore, d: Discovered, redirectUri: string): OAuthClientRegistration | undefined {
  const nowSec = Date.now() / 1000;
  for (const summary of store.list()) {
    if (summary.kind !== "oauth") continue;
    const entry = store.get(summary.name);
    if (entry?.kind !== "oauth") continue;
    if (entry.authorization_server !== d.authorizationServer) continue;
    if (!entry.client.redirect_uris.includes(redirectUri)) continue;
    const exp = entry.client.client_secret_expires_at;
    if (exp && exp < nowSec) continue;
    return entry.client;
  }
  return undefined;
}

export function oauthRoutes(options: ApiOptions & OAuthRouteOptions): Route[] {
  const flows = options.oauthFlows ?? new OAuthFlows();
  const store = () => options.secrets ?? new SecretStore();
  const fetchFn = consoleOAuthFetch(options.oauthAllowLoopbackForTests === true);
  const checkAddress = discoveredAddressCheck(options.oauthAllowLoopbackForTests === true);

  return [
    route("POST", "/api/v1/oauth/start", async (ctx): Promise<OAuthStartResponse> => {
      const parsed = StartSchema.safeParse(ctx.body ?? {});
      if (!parsed.success) {
        throw unprocessable("The sign-in request isn't complete. Check the server's address and the sign-in's name, then try again.", {
          problem: "request",
          detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        });
      }
      const body = parsed.data;
      if (body.clientSecret && !body.clientId) throw unprocessable("An app secret needs its app ID.");
      const provider = providerName(body.serverUrl);
      const redirectUri = redirectUriFor(options, ctx.host);
      const secrets = store();

      const existing = secrets.get(body.secretName);
      if (existing && existing.kind !== "oauth") {
        throw conflict(`A locked key called "${body.secretName}" already exists and isn't a sign-in. Choose another name.`);
      }
      /*
       * Completing would overwrite it, and the server that sign-in is for
       * would then be sent this one's tokens -- or none that work. Signing in
       * again to the same server under its own name is a renewal, and fine.
       */
      if (existing && !sameServer(existing.server_url, body.serverUrl)) {
        throw conflict(
          `"${body.secretName}" is already the sign-in for ${existing.server_url}. Signing in to ${body.serverUrl} ` +
            `under the same name would replace it, and that server would stop working. Choose another name, such as ` +
            `"${freeName(secrets, body.secretName)}".`
        );
      }
      await precheck(body.serverUrl, options.oauthAllowLoopbackForTests === true);

      let flow: ReturnType<OAuthFlows["create"]> | undefined;
      try {
        const d = await discover(body.serverUrl, fetchFn, { checkAddress });
        const client: OAuthClientRegistration = body.clientId
          ? {
              client_id: body.clientId,
              ...(body.clientSecret ? { client_secret: body.clientSecret } : {}),
              redirect_uris: [redirectUri]
            }
          : (storedRegistration(secrets, d, redirectUri) ?? (await register(d, redirectUri, fetchFn)));

        flow = flows.create({
          secretName: body.secretName,
          ...(body.label ? { label: body.label } : {}),
          codeVerifier: "",
          redirectUri,
          discovered: d,
          client,
          serverUrl: body.serverUrl,
          provider
        });
        const begun = await begin(d, client, redirectUri, flow.state);
        flow.codeVerifier = begun.codeVerifier;

        const hosts = [...new Set([new URL(body.serverUrl).host, new URL(d.metadata.token_endpoint).host])];
        return { authorizeUrl: begun.authorizeUrl, state: flow.state, hosts, provider };
      } catch (err) {
        const problem = startProblem(err, provider);
        if (flow) flows.finish(flow, problem.message);
        throw problem;
      }
    }),

    route("POST", "/api/v1/oauth/complete", async (ctx): Promise<OAuthCompleteResponse> => {
      const parsed = CompleteSchema.safeParse(ctx.body ?? {});
      if (!parsed.success) throw unprocessable("The sign-in reply isn't complete.");
      const body = parsed.data;

      const taken = flows.take(body.state);
      if (!taken.ok) {
        if (taken.why === "unknown") {
          throw notFound("This sign-in isn't one the console started, or the console restarted since. Start the sign-in again.");
        }
        if (taken.why === "expired") {
          return { ok: false, secretName: taken.flow!.secretName, problem: "The sign-in took too long and was stopped. Press Sign in again." };
        }
        throw conflict("This sign-in has already been finished. Start again if you need to sign in once more.");
      }
      const flow = taken.flow;
      const verifier = flow.codeVerifier;

      if (body.error || !body.code) {
        const problem =
          body.error === "access_denied"
            ? `${flow.provider} said no — you may have pressed Cancel. Start again when you're ready.`
            : body.error
              ? `${flow.provider} couldn't finish the sign-in (${safeCode(body.error)}). Start again.`
              : `${flow.provider} didn't send back a sign-in code. Start again.`;
        flows.finish(flow, problem);
        return { ok: false, secretName: flow.secretName, problem };
      }

      try {
        await complete(
          {
            d: flow.discovered,
            client: flow.client,
            code: body.code,
            codeVerifier: verifier,
            redirectUri: flow.redirectUri,
            serverUrl: flow.serverUrl,
            secretName: flow.secretName,
            ...(flow.label ? { label: flow.label } : {})
          },
          store(),
          fetchFn
        );
      } catch (err) {
        const problem = finishProblem(err, flow.provider);
        flows.finish(flow, problem);
        return { ok: false, secretName: flow.secretName, problem };
      }
      flows.finish(flow);
      return { ok: true, secretName: flow.secretName };
    }),

    route("GET", "/api/v1/oauth/flows/:state", (ctx): OAuthFlowResponse => {
      const flow = flows.get(ctx.params["state"] ?? "");
      if (!flow) throw notFound("No sign-in with that reference. Start the sign-in again.");
      const status: OAuthFlowResponse["status"] =
        flow.status === "completing" ? "waiting" : flow.status;
      return {
        status,
        secretName: flow.secretName,
        ...(flow.status === "expired"
          ? { problem: "The sign-in took too long and was stopped. Press Sign in again." }
          : flow.problem
            ? { problem: flow.problem }
            : {})
      };
    })
  ];
}
