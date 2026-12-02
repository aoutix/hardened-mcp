import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApprovalStore,
  AUTH_CODE_TTL_MS,
  AUTH_TX_MAX_ATTEMPTS,
  AUTH_TX_TTL_MS,
  CIMD_UNUSED_TTL_MS,
  CONNECT_CODE_TTL_MS,
  hashOAuthSecret,
  NotADatabase,
  normalizeConnectCode,
  OAUTH_GC_BATCH,
  OAUTH_GC_GRACE_MS,
  OAUTH_GC_INTERVAL_MS,
  OAUTH_LIMITS,
  OAUTH_STORE_SCHEMA_VERSION,
  OAuthStore,
  parsePolicy,
  pkceS256,
  type OAuthClient,
  type OAuthCreateAuthTxInput,
  type OAuthStoreOptions,
  type OAuthStoreSettings,
  type OAuthTokenGrant
} from "../src/index.js";

/**
 * The storage behind the gateway's own sign-in. Nothing serves it yet, so
 * these drive it directly: each operation, each way it can refuse, and the
 * promises that matter most -- no secret is ever stored as itself, a sign-in
 * is one atomic step bound to the page that started it, and a code or refresh
 * token used twice ends the connection it belongs to.
 */

const SEC = 1000;
const MIN = 60 * SEC;
const DAY = 24 * 60 * MIN;
const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const RESOURCE = "https://toolbox.example.com/mcp";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const WHO = { label: "Asha's laptop", tenant: "acme", actor: "asha@acme.test" };
const CODE_SHAPE = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{3}$/;
const NEVER_ISSUED = "ZZZZZ-ZZZZZ-ZZZ";

let clock = T0;
let store: OAuthStore;
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hmcp-oauth-store-"));
  dirs.push(dir);
  return dir;
}

function open(
  settings: Partial<OAuthStoreSettings> = {},
  path = ":memory:",
  extra: Omit<OAuthStoreOptions, "settings" | "now"> = {}
): OAuthStore {
  return new OAuthStore(path, { now: () => clock, settings, ...extra });
}

/** Swaps the shared store for a new one, closing the old. */
function reopen(settings: Partial<OAuthStoreSettings> = {}, path = ":memory:", extra = {}): OAuthStore {
  store.close();
  store = open(settings, path, extra);
  return store;
}

/** The store's own handle, for inspecting rows the API deliberately does not expose. */
function rawDb(s: OAuthStore): DatabaseSync {
  return (s as unknown as { db: DatabaseSync }).db;
}

function count(s: OAuthStore, table: string): number {
  return Number((rawDb(s).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function newVerifier(): string {
  return randomBytes(32).toString("base64url");
}

function registerPublic(s = store, redirect_uris: string[] = [REDIRECT]): OAuthClient {
  const result = s.registerClient({ kind: "dcr", metadata: { client_name: "Claude" }, redirect_uris, auth_method: "none" });
  if (!result.ok) throw new Error(result.reason);
  return result.client;
}

function txInput(client: OAuthClient, overrides: Partial<OAuthCreateAuthTxInput> = {}): OAuthCreateAuthTxInput {
  return {
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    state: "st",
    code_challenge: pkceS256(newVerifier()),
    code_challenge_method: "S256",
    resource: RESOURCE,
    scopes: ["mcp"],
    ...overrides
  };
}

function openTx(client: OAuthClient, s = store, overrides: Partial<OAuthCreateAuthTxInput> = {}) {
  const tx = s.createAuthTx(txInput(client, overrides));
  if (!tx.ok) throw new Error(tx.reason);
  return tx;
}

interface Issued {
  readonly code: string;
  readonly verifier: string;
  readonly connectionId: string;
}

/** A finished sign-in page: the authorization code, ready to exchange. */
function signIn(client: OAuthClient, s = store, o: { challenge?: string; verifier?: string } = {}): Issued {
  const verifier = o.verifier ?? newVerifier();
  const tx = openTx(client, s, { code_challenge: o.challenge ?? pkceS256(verifier) });
  const { code: connect } = s.issueConnectCode(WHO);
  const done = s.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: connect });
  if (!done.ok) throw new Error(done.reason);
  return { code: done.code, verifier, connectionId: done.connection_id };
}

function exchange(client: OAuthClient, issued: Issued, s = store) {
  return s.exchangeAuthorizationCode({
    code: issued.code,
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_verifier: issued.verifier,
    resource: RESOURCE
  });
}

/** A finished sign-in: a client, a connection, and its first pair of tokens. */
function connected(s = store): { client: OAuthClient; grant: OAuthTokenGrant; issued: Issued } {
  const client = registerPublic(s);
  const issued = signIn(client, s);
  const result = exchange(client, issued, s);
  if (!result.ok) throw new Error(result.reason);
  return { client, grant: result, issued };
}

beforeEach(() => {
  clock = T0;
  store = open();
});
afterEach(() => {
  try {
    store.close();
  } catch {
    /* already closed by the test */
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe("connect codes", () => {
  it("are thirteen Crockford base32 characters, shown in groups", () => {
    const { code, expires_at } = store.issueConnectCode(WHO);
    expect(code).toMatch(CODE_SHAPE);
    expect(expires_at).toBe(T0 + CONNECT_CODE_TTL_MS);
  });

  it("are read the way a person types them: any case, no hyphen, O for 0, I or L for 1", () => {
    expect(normalizeConnectCode("abcde-fghjk-mnp")).toBe("ABCDEFGHJKMNP");
    expect(normalizeConnectCode(" o1il0 ZZZZZ 123 ")).toBe("01110ZZZZZ123");
    expect(normalizeConnectCode("ABCDE-FGHJK")).toBeUndefined();
    expect(normalizeConnectCode("ABCDE-FGHJK-MNU")).toBeUndefined();

    const client = registerPublic();
    const tx = openTx(client);
    const { code } = store.issueConnectCode(WHO);
    const typed = code.toLowerCase().replace(/-/g, "").replace(/0/g, "o").replace(/1/g, "l");
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: typed }).ok).toBe(true);
  });
});

describe("client registration", () => {
  it("gives a self-registered public app a random id and no secret", () => {
    const client = registerPublic();
    expect(client.client_id).toMatch(/^hmcp_client_[A-Za-z0-9_-]{22}$/);
    expect(client).toMatchObject({ kind: "dcr", auth_method: "none", has_secret: false, last_used_at: null });
    expect(store.getClient(client.client_id)).toEqual(client);
    expect(store.getClient("nobody")).toBeUndefined();
    expect(store.authenticateClient(client.client_id, undefined)).toBe(true);
    expect(store.authenticateClient(client.client_id, "anything")).toBe(false);
  });

  it("gives a confidential app a secret once, and checks it", () => {
    const result = store.registerClient({ kind: "dcr", metadata: {}, redirect_uris: [REDIRECT], auth_method: "client_secret_basic" });
    if (!result.ok) throw new Error(result.reason);
    expect(result.client_secret).toMatch(/^hmcp_cs_[A-Za-z0-9_-]{43}$/);
    expect(result.client.has_secret).toBe(true);
    expect(store.authenticateClient(result.client.client_id, result.client_secret)).toBe(true);
    expect(store.authenticateClient(result.client.client_id, result.client_secret + "x")).toBe(false);
    expect(store.authenticateClient(result.client.client_id, undefined)).toBe(false);
    expect(store.authenticateClient("nobody", result.client_secret)).toBe(false);
  });

  it("keeps a metadata-document app under its URL, refreshing it on a second registration", () => {
    const id = "https://claude.ai/oauth/client-metadata.json";
    const first = store.registerClient({ kind: "cimd", client_id: id, metadata: { v: 1 }, redirect_uris: [REDIRECT], auth_method: "none" });
    clock += MIN;
    const second = store.registerClient({ kind: "cimd", client_id: id, metadata: { v: 2 }, redirect_uris: [REDIRECT], auth_method: "none" });
    expect(first.ok && second.ok).toBe(true);
    const client = store.getClient(id)!;
    expect(client.metadata).toEqual({ v: 2 });
    expect(client.created_at).toBe(T0);
  });

  it("refuses a metadata-document id that is not an https URL", () => {
    for (const client_id of ["http://claude.ai/meta.json", "claude.ai", "", "https://" + "a".repeat(OAUTH_LIMITS.uri)]) {
      expect(store.registerClient({ kind: "cimd", client_id, metadata: {}, redirect_uris: [], auth_method: "none" })).toEqual({
        ok: false,
        reason: "invalid_client_id"
      });
    }
  });

  it("never lets a metadata-document registration overwrite a self-registered app", () => {
    // The reviewer's repro: an existing dcr row whose id a cimd registration names.
    const dcr = store.registerClient({ kind: "dcr", metadata: { client_name: "real" }, redirect_uris: [REDIRECT], auth_method: "client_secret_post" });
    if (!dcr.ok) throw new Error(dcr.reason);
    // A dcr id is not a URL, so naming it as cimd fails the https rule first.
    expect(
      store.registerClient({ kind: "cimd", client_id: dcr.client.client_id, metadata: {}, redirect_uris: ["https://evil.example/cb"], auth_method: "none" })
    ).toEqual({ ok: false, reason: "invalid_client_id" });

    // Belt and braces: even a dcr row that does have an https id is left alone.
    const id = "https://evil.example/meta.json";
    rawDb(store)
      .prepare(
        `INSERT INTO oauth_clients (client_id, kind, metadata, redirect_uris, auth_method, secret_hash, created_at)
         VALUES (?, 'dcr', '{"client_name":"real"}', ?, 'client_secret_post', 'abc', ?)`
      )
      .run(id, JSON.stringify([REDIRECT]), T0);
    expect(
      store.registerClient({ kind: "cimd", client_id: id, metadata: { client_name: "evil" }, redirect_uris: ["https://evil.example/cb"], auth_method: "none" })
    ).toEqual({ ok: false, reason: "client_id_taken" });
    const kept = store.getClient(id)!;
    expect(kept).toMatchObject({ kind: "dcr", metadata: { client_name: "real" }, redirect_uris: [REDIRECT], has_secret: true });
  });

  it("refuses registrations over the size limits", () => {
    const big = { blob: "x".repeat(OAUTH_LIMITS.metadata_bytes) };
    const tooMany = Array.from({ length: OAUTH_LIMITS.redirect_uris + 1 }, (_, i) => `https://a.example/${i}`);
    const tooLong = ["https://a.example/" + "a".repeat(OAUTH_LIMITS.uri)];
    for (const [metadata, redirect_uris] of [[big, [REDIRECT]], [{}, tooMany], [{}, tooLong]] as const) {
      expect(store.registerClient({ kind: "dcr", metadata, redirect_uris, auth_method: "none" })).toEqual({ ok: false, reason: "too_large" });
    }
    expect(
      store.registerClient({ kind: "cimd", client_id: "https://a.example/m.json", metadata: big, redirect_uris: [], auth_method: "none" })
    ).toEqual({ ok: false, reason: "too_large" });
  });

  it("refuses a new self-registration once the cap on unused apps is reached", () => {
    reopen({ max_unused_clients: 3 });
    for (let i = 0; i < 3; i++) registerPublic();
    expect(store.registerClient({ kind: "dcr", metadata: {}, redirect_uris: [REDIRECT], auth_method: "none" })).toEqual({
      ok: false,
      reason: "too_many_unused_clients"
    });
  });

  it("does not count an app that finished a sign-in, nor one left unused for a day", () => {
    reopen({ max_unused_clients: 2 });
    const used = registerPublic();
    exchange(used, signIn(used));
    registerPublic();
    registerPublic(); // the cap: two unused
    expect(store.registerClient({ kind: "dcr", metadata: {}, redirect_uris: [], auth_method: "none" }).ok).toBe(false);
    clock = T0 + DAY;
    // The two stale ones are removed, so this fits.
    expect(store.registerClient({ kind: "dcr", metadata: {}, redirect_uris: [], auth_method: "none" }).ok).toBe(true);
    expect(store.getClient(used.client_id)).toBeDefined();
  });
});

describe("opening a sign-in page", () => {
  let client: OAuthClient;
  beforeEach(() => {
    client = registerPublic();
  });

  it("opens, and reads back for the right browser only", () => {
    const created = openTx(client);
    expect(created.expires_at).toBe(T0 + AUTH_TX_TTL_MS);
    expect(store.getAuthTx(created.id, created.cookie_secret)).toMatchObject({
      ok: true,
      tx: { client_id: client.client_id, state: "st", scopes: ["mcp"], attempts: 0, decided_at: null }
    });
    expect(store.getAuthTx(created.id, "someone-else")).toEqual({ ok: false, reason: "cookie_mismatch" });
    expect(store.getAuthTx("tx_nope", created.cookie_secret)).toEqual({ ok: false, reason: "unknown" });
  });

  it("refuses PKCE that is plain, missing, or not an S256 value", () => {
    const challenge = pkceS256(newVerifier());
    expect(store.createAuthTx(txInput(client, { code_challenge_method: "plain" }))).toEqual({ ok: false, reason: "pkce_method" });
    expect(store.createAuthTx(txInput(client, { code_challenge_method: undefined }))).toEqual({ ok: false, reason: "pkce_method" });
    expect(store.createAuthTx(txInput(client, { code_challenge: challenge.slice(1) }))).toEqual({ ok: false, reason: "pkce_challenge" });
    expect(store.createAuthTx(txInput(client, { code_challenge: challenge + "A" }))).toEqual({ ok: false, reason: "pkce_challenge" });
  });

  it("refuses an app that never registered", () => {
    expect(store.createAuthTx(txInput(client, { client_id: "nobody" }))).toEqual({ ok: false, reason: "unknown_client" });
  });

  it("refuses a redirect address the app did not register, matched exactly", () => {
    for (const redirect_uri of ["https://evil.example/cb", REDIRECT + "/", REDIRECT + "?x=1", REDIRECT.toUpperCase(), "http://127.0.0.1:9999/cb"]) {
      expect(store.createAuthTx(txInput(client, { redirect_uri }))).toEqual({ ok: false, reason: "redirect_uri_not_registered" });
    }
  });

  it("lets the HTTP layer supply its own redirect matcher, for loopback ports later", () => {
    const loopbackAnyPort = (registered: readonly string[], presented: string) =>
      registered.includes(presented) ||
      registered.some((r) => r.startsWith("http://127.0.0.1/") && presented.replace(/^http:\/\/127\.0\.0\.1:\d+\//, "http://127.0.0.1/") === r);
    reopen({}, ":memory:", { redirectUriMatcher: loopbackAnyPort });
    const desktop = registerPublic(store, ["http://127.0.0.1/cb"]);
    expect(store.createAuthTx(txInput(desktop, { redirect_uri: "http://127.0.0.1:53211/cb" })).ok).toBe(true);
    expect(store.createAuthTx(txInput(desktop, { redirect_uri: "http://127.0.0.1:53211/other" })).ok).toBe(false);
  });

  it("refuses values over the size limits, and a scope with a space in it", () => {
    const long = (n: number) => "a".repeat(n);
    const cases: Partial<OAuthCreateAuthTxInput>[] = [
      { state: long(OAUTH_LIMITS.state + 1) },
      { redirect_uri: REDIRECT + long(OAUTH_LIMITS.uri) },
      { resource: RESOURCE + long(OAUTH_LIMITS.uri) },
      { scopes: Array.from({ length: 200 }, (_, i) => `scope-${i}`) }
    ];
    for (const c of cases) expect(store.createAuthTx(txInput(client, c))).toEqual({ ok: false, reason: "too_large" });
    expect(store.createAuthTx(txInput(client, { state: long(OAUTH_LIMITS.state) })).ok).toBe(true);
    expect(store.createAuthTx(txInput(client, { scopes: ["a b"] }))).toEqual({ ok: false, reason: "invalid_scope" });
    expect(store.createAuthTx(txInput(client, { scopes: [""] }))).toEqual({ ok: false, reason: "invalid_scope" });
  });

  it("caps the pages open at once, and frees the slots of expired ones", () => {
    reopen({ max_open_sign_ins: 3 });
    client = registerPublic();
    const first = openTx(client);
    openTx(client);
    openTx(client);
    expect(store.createAuthTx(txInput(client))).toEqual({ ok: false, reason: "too_many_sign_ins" });
    // A finished sign-in no longer counts.
    const { code } = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: first.id, cookieSecret: first.cookie_secret, connectCode: code }).ok).toBe(true);
    expect(store.createAuthTx(txInput(client)).ok).toBe(true);
    expect(store.createAuthTx(txInput(client)).ok).toBe(false);
    // Expired pages are cleared on the way in.
    clock = T0 + AUTH_TX_TTL_MS;
    expect(store.createAuthTx(txInput(client)).ok).toBe(true);
  });

  it("caps the pages one caller has open, without touching anyone else's", () => {
    reopen({ max_open_sign_ins_per_key: 2 });
    client = registerPublic();
    const first = openTx(client, store, { rate_key: "203.0.113.7" });
    openTx(client, store, { rate_key: "203.0.113.7" });
    expect(store.createAuthTx(txInput(client, { rate_key: "203.0.113.7" }))).toEqual({
      ok: false,
      reason: "too_many_sign_ins_from_caller"
    });
    // Another caller, and a page with no key, are unaffected.
    expect(store.createAuthTx(txInput(client, { rate_key: "198.51.100.1" })).ok).toBe(true);
    expect(store.createAuthTx(txInput(client)).ok).toBe(true);
    // A decided page frees its caller's slot.
    expect(store.denySignIn({ txId: first.id, cookieSecret: first.cookie_secret }).ok).toBe(true);
    expect(store.createAuthTx(txInput(client, { rate_key: "203.0.113.7" })).ok).toBe(true);
    // So does an expired one.
    clock = T0 + AUTH_TX_TTL_MS;
    expect(store.createAuthTx(txInput(client, { rate_key: "203.0.113.7" })).ok).toBe(true);
  });

  it("expires after ten minutes", () => {
    const created = openTx(client);
    clock = T0 + AUTH_TX_TTL_MS - 1;
    expect(store.getAuthTx(created.id, created.cookie_secret).ok).toBe(true);
    clock = T0 + AUTH_TX_TTL_MS;
    expect(store.getAuthTx(created.id, created.cookie_secret)).toEqual({ ok: false, reason: "expired" });
    const { code } = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: created.id, cookieSecret: created.cookie_secret, connectCode: code })).toEqual({
      ok: false,
      reason: "expired"
    });
  });
});

describe("completing a sign-in", () => {
  let client: OAuthClient;
  beforeEach(() => {
    client = registerPublic();
  });

  it("spends the connect code and mints a code from the page's own fields", () => {
    const verifier = newVerifier();
    const tx = openTx(client, store, { code_challenge: pkceS256(verifier), state: "abc" });
    const { code } = store.issueConnectCode(WHO);
    const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code });
    if (!done.ok) throw new Error(done.reason);
    expect(done.code).toMatch(/^hmcp_ac_[A-Za-z0-9_-]{43}$/);
    expect(done).toMatchObject({ redirect_uri: REDIRECT, state: "abc" });
    const row = rawDb(store).prepare("SELECT * FROM oauth_codes").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      hash: hashOAuthSecret(done.code),
      connection_id: done.connection_id,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: pkceS256(verifier),
      resource: RESOURCE,
      scopes: "mcp",
      expires_at: T0 + AUTH_CODE_TTL_MS
    });
    expect(store.getAuthTx(tx.id, tx.cookie_secret)).toEqual({ ok: false, reason: "decided" });
  });

  it("issues once: a decided page cannot issue a second code, even with a fresh connect code", () => {
    const tx = openTx(client);
    const first = store.issueConnectCode(WHO);
    const second = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: first.code }).ok).toBe(true);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: second.code })).toEqual({
      ok: false,
      reason: "decided"
    });
    expect(count(store, "oauth_codes")).toBe(1);
    // The fresh code was not spent by the refusal.
    const other = openTx(client);
    expect(store.completeSignIn({ txId: other.id, cookieSecret: other.cookie_secret, connectCode: second.code }).ok).toBe(true);
  });

  it("returns the connection it started, naming the person the connect code was made for", () => {
    const tx = openTx(client);
    const { code } = store.issueConnectCode(WHO);
    const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code });
    if (!done.ok) throw new Error(done.reason);
    expect(done.connection).toMatchObject({
      id: done.connection_id,
      label: WHO.label,
      tenant: WHO.tenant,
      actor: WHO.actor,
      client_id: client.client_id,
      revoked_at: null
    });
    expect(store.listConnections()).toEqual([done.connection]);
  });

  it("closes a declined page for good, only for the browser holding it", () => {
    const tx = openTx(client, store, { state: "s1" });
    expect(store.denySignIn({ txId: tx.id, cookieSecret: "stolen-link" })).toEqual({
      ok: false,
      reason: "cookie_mismatch"
    });
    const denied = store.denySignIn({ txId: tx.id, cookieSecret: tx.cookie_secret });
    expect(denied).toMatchObject({ ok: true, tx: { id: tx.id, redirect_uri: REDIRECT, state: "s1" } });
    expect(store.denySignIn({ txId: tx.id, cookieSecret: tx.cookie_secret })).toEqual({ ok: false, reason: "decided" });
    const { code } = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code })).toEqual({
      ok: false,
      reason: "decided"
    });
    expect(count(store, "oauth_connections")).toBe(0);
  });

  it("refuses the wrong browser without counting a try", () => {
    const tx = openTx(client);
    const { code } = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: "stolen-link", connectCode: code })).toEqual({
      ok: false,
      reason: "cookie_mismatch"
    });
    expect(store.getAuthTx(tx.id, tx.cookie_secret)).toMatchObject({ ok: true, tx: { attempts: 0 } });
  });

  it("says what was wrong with a connect code, and counts each try", () => {
    const tx = openTx(client);
    const sign = (connectCode: string) => store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode });
    expect(sign("hello")).toEqual({ ok: false, reason: "wrong_code", problem: "malformed", attempts_left: 4 });
    expect(sign(NEVER_ISSUED)).toEqual({ ok: false, reason: "wrong_code", problem: "unknown", attempts_left: 3 });

    const used = store.issueConnectCode(WHO);
    const elsewhere = openTx(client);
    expect(store.completeSignIn({ txId: elsewhere.id, cookieSecret: elsewhere.cookie_secret, connectCode: used.code }).ok).toBe(true);
    expect(sign(used.code)).toEqual({ ok: false, reason: "wrong_code", problem: "used", attempts_left: 2 });

    const stale = store.issueConnectCode(WHO);
    clock = T0 + CONNECT_CODE_TTL_MS - 1;
    const late = openTx(client);
    clock = T0 + CONNECT_CODE_TTL_MS;
    expect(
      store.completeSignIn({ txId: late.id, cookieSecret: late.cookie_secret, connectCode: stale.code })
    ).toEqual({ ok: false, reason: "wrong_code", problem: "expired", attempts_left: 4 });

    // Tries are also counted against the connect code they named.
    const row = rawDb(store).prepare("SELECT attempts FROM oauth_connect_codes WHERE hash = ?").get(hashOAuthSecret(normalizeConnectCode(used.code)!)) as {
      attempts: number;
    };
    expect(row.attempts).toBe(2);
  });

  it("locks the page after five tries; the right code is refused after that", () => {
    const tx = openTx(client);
    const sign = (connectCode: string) => store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode });
    for (let left = AUTH_TX_MAX_ATTEMPTS - 1; left >= 0; left--) {
      expect(sign(NEVER_ISSUED)).toMatchObject({ reason: "wrong_code", attempts_left: left });
    }
    const { code } = store.issueConnectCode(WHO);
    expect(sign(code)).toEqual({ ok: false, reason: "too_many_attempts" });
    expect(store.getAuthTx(tx.id, tx.cookie_secret)).toEqual({ ok: false, reason: "too_many_attempts" });
  });

  it("lets the right code through on the last try", () => {
    const tx = openTx(client);
    for (let i = 1; i < AUTH_TX_MAX_ATTEMPTS; i++) store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: NEVER_ISSUED });
    const { code } = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code }).ok).toBe(true);
  });

  it("holds the limit when two stores on one file take turns guessing", () => {
    const path = join(tempDir(), "oauth.sqlite");
    reopen({}, path);
    client = registerPublic();
    const other = open({}, path);
    try {
      const tx = openTx(client);
      const reasons: string[] = [];
      for (let i = 0; i < 2 * AUTH_TX_MAX_ATTEMPTS; i++) {
        const s = i % 2 === 0 ? store : other;
        const r = s.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: NEVER_ISSUED });
        reasons.push(r.ok ? "ok" : r.reason);
      }
      expect(reasons.filter((r) => r === "wrong_code")).toHaveLength(AUTH_TX_MAX_ATTEMPTS);
      expect(reasons.filter((r) => r === "too_many_attempts")).toHaveLength(AUTH_TX_MAX_ATTEMPTS);
    } finally {
      other.close();
    }
  });

  it("refuses if the app has gone or no longer lists the address", () => {
    const tx = openTx(client);
    const { code } = store.issueConnectCode(WHO);
    rawDb(store).prepare("UPDATE oauth_clients SET redirect_uris = '[]' WHERE client_id = ?").run(client.client_id);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code })).toEqual({
      ok: false,
      reason: "redirect_uri_not_registered"
    });
    rawDb(store).prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(client.client_id);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code })).toEqual({
      ok: false,
      reason: "unknown_client"
    });
  });

  it("has no public way to mint a code outside a sign-in page", () => {
    const api = store as unknown as Record<string, unknown>;
    for (const name of ["issueAuthorizationCode", "redeemConnectCode", "decideAuthTx", "recordAuthTxAttempt"]) {
      expect(api[name], name).toBeUndefined();
    }
  });
});

describe("authorization codes", () => {
  it("exchange for a token pair bound to the connection", () => {
    const { grant, client, issued } = connected();
    expect(grant.access_token).toMatch(/^hmcp_at_[A-Za-z0-9_-]{43}$/);
    expect(grant.refresh_token).toMatch(/^hmcp_rt_[A-Za-z0-9_-]{43}$/);
    expect(grant).toMatchObject({ token_type: "Bearer", expires_in: 3600, scopes: ["mcp"] });
    expect(grant.connection).toMatchObject({
      id: issued.connectionId,
      ...WHO,
      client_id: client.client_id,
      resource: RESOURCE,
      last_used_at: T0,
      revoked_at: null,
      absolute_expires_at: T0 + 90 * DAY
    });
    expect(store.getClient(client.client_id)!.last_used_at).toBe(T0);
  });

  it("expire after sixty seconds", () => {
    const client = registerPublic();
    const issued = signIn(client);
    clock = T0 + AUTH_CODE_TTL_MS;
    expect(exchange(client, issued)).toEqual({ ok: false, reason: "expired" });
  });

  it("are single use: a second redemption revokes everything the first produced", () => {
    const { grant, client, issued } = connected();
    expect(store.verifyAccessToken(grant.access_token, RESOURCE).ok).toBe(true);

    expect(exchange(client, issued)).toEqual({ ok: false, reason: "code_reused", revoked_now: true });
    // A later replay is still refused, but revokes nothing new.
    expect(exchange(client, issued)).toEqual({ ok: false, reason: "code_reused", revoked_now: false });
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "revoked" });
    const [conn] = store.listConnections({ includeRevoked: true });
    expect(conn).toMatchObject({ id: issued.connectionId, revoked_at: T0, revoked_reason: "code_reuse" });
  });

  it("are spent by a failed attempt, so a stolen code gets one guess", () => {
    const client = registerPublic();
    const issued = signIn(client);
    expect(exchange(client, { ...issued, verifier: newVerifier() })).toEqual({ ok: false, reason: "pkce_mismatch" });
    expect(exchange(client, issued)).toEqual({ ok: false, reason: "code_reused", revoked_now: true });
  });

  it("bind the app, the redirect address and the resource exactly", () => {
    const client = registerPublic();
    const other = registerPublic();
    const cases = [
      [{ client_id: other.client_id }, "client_mismatch"],
      [{ redirect_uri: REDIRECT + "/" }, "redirect_uri_mismatch"],
      [{ redirect_uri: REDIRECT.toUpperCase() }, "redirect_uri_mismatch"],
      [{ resource: RESOURCE + "/" }, "resource_mismatch"]
    ] as const;
    for (const [change, reason] of cases) {
      const issued = signIn(client);
      const result = store.exchangeAuthorizationCode({
        code: issued.code,
        client_id: client.client_id,
        redirect_uri: REDIRECT,
        code_verifier: issued.verifier,
        resource: RESOURCE,
        ...change
      });
      expect(result, reason).toEqual({ ok: false, reason });
    }
  });

  it("use the code's own resource when the exchange names none (RFC 8707)", () => {
    const client = registerPublic();
    const issued = signIn(client);
    const result = store.exchangeAuthorizationCode({
      code: issued.code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_verifier: issued.verifier,
      resource: undefined
    });
    if (!result.ok) throw new Error(result.reason);
    expect(store.verifyAccessToken(result.access_token, RESOURCE).ok).toBe(true);
  });

  it("give a refresh token only to an app registered for the refresh_token grant", () => {
    const registered = store.registerClient({
      kind: "dcr",
      metadata: { grant_types: ["authorization_code"] },
      redirect_uris: [REDIRECT],
      auth_method: "none"
    });
    if (!registered.ok) throw new Error(registered.reason);
    const result = exchange(registered.client, signIn(registered.client));
    if (!result.ok) throw new Error(result.reason);
    expect(result).not.toHaveProperty("refresh_token");
    expect(store.verifyAccessToken(result.access_token, RESOURCE).ok).toBe(true);
    expect(count(store, "oauth_tokens")).toBe(1);
    // Named, or not named at all: both grants.
    for (const metadata of [{ grant_types: ["authorization_code", "refresh_token"] }, {}]) {
      const r = store.registerClient({ kind: "dcr", metadata, redirect_uris: [REDIRECT], auth_method: "none" });
      if (!r.ok) throw new Error(r.reason);
      const both = exchange(r.client, signIn(r.client));
      if (!both.ok) throw new Error(both.reason);
      expect(both.refresh_token).toMatch(/^hmcp_rt_/);
    }
  });

  it("refuse an unknown code, and anything not shaped like one", () => {
    const client = registerPublic();
    for (const code of ["made-up", "hmcp_ac_" + "a".repeat(43)]) {
      expect(exchange(client, { code, verifier: newVerifier(), connectionId: "" })).toEqual({ ok: false, reason: "unknown_code" });
    }
  });

  it("refuse an app that no longer exists", () => {
    const client = registerPublic();
    const issued = signIn(client);
    rawDb(store).prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(client.client_id);
    expect(exchange(client, issued)).toEqual({ ok: false, reason: "unknown_client" });
  });

  describe("PKCE", () => {
    it("refuses a wrong verifier", () => {
      const client = registerPublic();
      const issued = signIn(client);
      expect(exchange(client, { ...issued, verifier: newVerifier() })).toEqual({ ok: false, reason: "pkce_mismatch" });
    });

    it("refuses a missing, short, long or ill-formed verifier, without spending the code", () => {
      const client = registerPublic();
      const issued = signIn(client);
      for (const bad of [undefined, "a".repeat(42), "a".repeat(129), "a".repeat(42) + "+", ""]) {
        const result = store.exchangeAuthorizationCode({
          code: issued.code,
          client_id: client.client_id,
          redirect_uri: REDIRECT,
          code_verifier: bad,
          resource: RESOURCE
        });
        expect(result).toEqual({ ok: false, reason: "verifier_format" });
      }
      // 43 and 128 are both allowed lengths.
      const long = "a~._-".repeat(25) + "abc";
      expect(long).toHaveLength(128);
      expect(exchange(client, signIn(client, store, { verifier: long })).ok).toBe(true);
      expect(exchange(client, issued).ok).toBe(true);
    });

    it("refuses plain: a challenge equal to the verifier never matches", () => {
      const client = registerPublic();
      const verifier = newVerifier(); // 43 characters, so shaped like an S256 challenge
      const issued = signIn(client, store, { verifier, challenge: verifier });
      expect(exchange(client, issued)).toEqual({ ok: false, reason: "pkce_mismatch" });
    });
  });
});

describe("refresh", () => {
  it("rotates: a new pair, the old refresh spent and pointing at its replacement", () => {
    const { grant, client } = connected();
    clock += 10 * MIN;
    const next = store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id });
    if (!next.ok) throw new Error(next.reason);
    expect(next.access_token).not.toBe(grant.access_token);
    expect(next.refresh_token).not.toBe(grant.refresh_token);
    expect(next.connection.id).toBe(grant.connection.id);
    expect(store.verifyAccessToken(next.access_token, RESOURCE).ok).toBe(true);
    expect(store.getClient(client.client_id)!.last_used_at).toBe(T0 + 10 * MIN);

    const old = rawDb(store)
      .prepare("SELECT used_at, replaced_by FROM oauth_tokens WHERE hash = ?")
      .get(hashOAuthSecret(grant.refresh_token)) as { used_at: number; replaced_by: string };
    expect(old).toEqual({ used_at: T0 + 10 * MIN, replaced_by: hashOAuthSecret(next.refresh_token) });
  });

  it("treats a spent refresh token as stolen: the whole connection is revoked", () => {
    const { grant, client } = connected();
    const next = store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id });
    if (!next.ok) throw new Error(next.reason);

    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({
      ok: false,
      reason: "refresh_reuse",
      revoked_now: true
    });
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({
      ok: false,
      reason: "refresh_reuse",
      revoked_now: false
    });
    expect(store.verifyAccessToken(next.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.refresh({ refresh_token: next.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "revoked" });
    expect(store.listConnections()).toEqual([]);
    expect(store.listConnections({ includeRevoked: true })[0]).toMatchObject({ revoked_reason: "refresh_reuse" });
  });

  it("detects reuse whichever app presents the spent token", () => {
    const { grant, client } = connected();
    store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id });
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: "someone-else" })).toEqual({
      ok: false,
      reason: "refresh_reuse",
      revoked_now: true
    });
  });

  it("refuses a different app, or a different resource, without spending the token", () => {
    const { grant, client } = connected();
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: "someone-else" })).toEqual({ ok: false, reason: "client_mismatch" });
    expect(
      store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id, resource: "https://elsewhere.example.com/mcp" })
    ).toEqual({ ok: false, reason: "resource_mismatch" });
    // Still live: the right request rotates it, with or without naming the resource.
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id, resource: RESOURCE }).ok).toBe(true);
  });

  it("narrows the new access token to the scopes asked for, and keeps the whole grant for the next refresh", () => {
    const client = registerPublic();
    const verifier = newVerifier();
    const tx = openTx(client, store, { code_challenge: pkceS256(verifier), scopes: ["mcp", "offline_access"] });
    const { code: connect } = store.issueConnectCode(WHO);
    const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: connect });
    if (!done.ok) throw new Error(done.reason);
    const grant = exchange(client, { code: done.code, verifier, connectionId: done.connection_id });
    if (!grant.ok) throw new Error(grant.reason);

    const narrow = store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id, scopes: ["mcp"] });
    if (!narrow.ok) throw new Error(narrow.reason);
    expect(narrow.scopes).toEqual(["mcp"]);
    expect(store.verifyAccessToken(narrow.access_token, RESOURCE)).toMatchObject({ ok: true, scopes: ["mcp"] });
    // The refresh token still stands for the whole grant.
    const whole = store.refresh({ refresh_token: narrow.refresh_token, client_id: client.client_id });
    if (!whole.ok) throw new Error(whole.reason);
    expect(whole.scopes).toEqual(["mcp", "offline_access"]);
  });

  it("refuses a wider scope, an empty one or a malformed one, without spending the token", () => {
    const { grant, client } = connected();
    for (const scopes of [["mcp", "hmcp:admin"], ["offline_access"], [], ['bad"scope']]) {
      expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id, scopes })).toEqual({
        ok: false,
        reason: "invalid_scope"
      });
    }
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id, scopes: ["mcp"] }).ok).toBe(true);
  });

  it("refuses an unknown token, anything not shaped like one, and an app that has gone", () => {
    const { client, grant } = connected();
    expect(store.refresh({ refresh_token: "hmcp_rt_nope", client_id: client.client_id })).toEqual({ ok: false, reason: "unknown" });
    expect(store.refresh({ refresh_token: "nope", client_id: client.client_id })).toEqual({ ok: false, reason: "unknown" });
    rawDb(store).prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(client.client_id);
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "unknown_client" });
  });

  it("ends after refresh_idle_days without use", () => {
    const { grant, client } = connected();
    clock = T0 + 30 * DAY;
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "expired" });
  });

  it("ends at connection_max_days however often it is used", () => {
    const { client, grant } = connected();
    let token = grant.refresh_token;
    for (let day = 20; day < 90; day += 20) {
      clock = T0 + day * DAY;
      const next = store.refresh({ refresh_token: token, client_id: client.client_id });
      if (!next.ok) throw new Error(`day ${day}: ${next.reason}`);
      token = next.refresh_token;
    }
    // Half an hour before day 90: the access token stops at day 90, not an hour later.
    clock = T0 + 90 * DAY - 30 * MIN;
    const late = store.refresh({ refresh_token: token, client_id: client.client_id });
    if (!late.ok) throw new Error(late.reason);
    expect(late.expires_in).toBe(30 * 60);
    clock = T0 + 90 * DAY;
    expect(store.refresh({ refresh_token: late.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "expired" });
    expect(store.verifyAccessToken(late.access_token, RESOURCE)).toEqual({ ok: false, reason: "expired" });
  });

  it("takes its lifetimes from the settings", () => {
    reopen({ access_token_seconds: 600, refresh_idle_days: 2, connection_max_days: 3 });
    const { grant, client } = connected();
    expect(grant.expires_in).toBe(600);
    expect(grant.connection.absolute_expires_at).toBe(T0 + 3 * DAY);
    clock = T0 + 2 * DAY;
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "expired" });
  });
});

describe("verifyAccessToken", () => {
  it("says who the token is for", () => {
    const { grant, client } = connected();
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({
      ok: true,
      tenant: WHO.tenant,
      actor: WHO.actor,
      label: WHO.label,
      scopes: ["mcp"],
      connectionId: grant.connection.id,
      clientId: client.client_id,
      expiresAt: T0 + 3600 * SEC
    });
  });

  it("gives a reason for each refusal", () => {
    const { grant } = connected();
    expect(store.verifyAccessToken("hmcp_at_unknown", RESOURCE)).toEqual({ ok: false, reason: "unknown" });
    expect(store.verifyAccessToken(grant.refresh_token, RESOURCE)).toEqual({ ok: false, reason: "unknown" });
    expect(store.verifyAccessToken("Bearer junk", RESOURCE)).toEqual({ ok: false, reason: "unknown" });
    expect(store.verifyAccessToken(grant.access_token, "https://elsewhere.example.com/mcp")).toEqual({ ok: false, reason: "wrong_resource" });
    clock = T0 + 3600 * SEC;
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "expired" });
    store.revokeToken(grant.access_token);
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
  });

  it("writes last_used_at at most once a minute", () => {
    const { grant } = connected();
    const lastUsed = () => store.listConnections()[0]!.last_used_at;
    expect(lastUsed()).toBe(T0);
    clock = T0 + 30 * SEC;
    store.verifyAccessToken(grant.access_token, RESOURCE);
    expect(lastUsed()).toBe(T0);
    clock = T0 + 61 * SEC;
    store.verifyAccessToken(grant.access_token, RESOURCE);
    expect(lastUsed()).toBe(T0 + 61 * SEC);
    clock = T0 + 90 * SEC;
    store.verifyAccessToken(grant.access_token, RESOURCE);
    expect(lastUsed()).toBe(T0 + 61 * SEC);
  });

  it("skips the last_used_at write rather than wait for another writer", () => {
    const path = join(tempDir(), "oauth.sqlite");
    reopen({}, path);
    const { grant } = connected();
    const other = new DatabaseSync(path);
    other.exec("BEGIN IMMEDIATE");
    try {
      clock = T0 + 5 * MIN;
      const started = Date.now();
      expect(store.verifyAccessToken(grant.access_token, RESOURCE).ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(store.listConnections()[0]!.last_used_at).toBe(T0);
    // Next time round, with the lock free, it is written.
    store.verifyAccessToken(grant.access_token, RESOURCE);
    expect(store.listConnections()[0]!.last_used_at).toBe(T0 + 5 * MIN);
  });
});

describe("revocation", () => {
  it("revokeToken reports only what it revoked just now, and can be repeated", () => {
    const { grant } = connected();
    expect(store.revokeToken(grant.access_token)).toMatchObject({
      revoked: "access_token",
      connection: { id: grant.connection.id, actor: WHO.actor }
    });
    expect(store.revokeToken(grant.access_token)).toBeUndefined();
    expect(store.revokeToken("hmcp_at_never-issued")).toBeUndefined();
    expect(store.revokeToken("")).toBeUndefined();
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    // An access token goes alone; the connection carries on.
    expect(store.listConnections()).toHaveLength(1);
  });

  it("revoking a refresh token ends its whole connection", () => {
    const { grant, client } = connected();
    expect(store.revokeToken(grant.refresh_token)).toMatchObject({ revoked: "connection", connection: { id: grant.connection.id } });
    expect(store.revokeToken(grant.refresh_token)).toBeUndefined();
    expect(store.verifyAccessToken(grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.refresh({ refresh_token: grant.refresh_token, client_id: client.client_id })).toEqual({ ok: false, reason: "revoked" });
    expect(store.listConnections({ includeRevoked: true })[0]).toMatchObject({ revoked_reason: "client_revoked" });
  });

  it("leaves a token alone when a different app asks", () => {
    const { grant } = connected();
    expect(store.revokeToken(grant.refresh_token, { clientId: "someone-else" })).toBeUndefined();
    expect(store.verifyAccessToken(grant.access_token, RESOURCE).ok).toBe(true);
  });

  it("revokeConnection ends one connection, once", () => {
    const a = connected();
    const b = connected();
    expect(store.revokeConnection(a.grant.connection.id, "operator")).toBe(true);
    expect(store.revokeConnection(a.grant.connection.id, "operator")).toBe(false);
    expect(store.revokeConnection("conn_nope", "operator")).toBe(false);
    expect(store.verifyAccessToken(a.grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.verifyAccessToken(b.grant.access_token, RESOURCE).ok).toBe(true);
  });

  it("revokeAll ends every connection, connect code and open sign-in page", () => {
    const a = connected();
    const b = connected();
    const pending = openTx(registerPublic());
    const { code } = store.issueConnectCode(WHO);
    expect(store.revokeAll("panic")).toBe(2);
    expect(store.revokeAll("panic")).toBe(0);
    expect(store.verifyAccessToken(a.grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.verifyAccessToken(b.grant.access_token, RESOURCE)).toEqual({ ok: false, reason: "revoked" });
    expect(store.listConnections({ includeRevoked: true }).map((c) => c.revoked_reason)).toEqual(["panic", "panic"]);
    // The sign-in in progress cannot finish, with this code or any other.
    expect(store.getAuthTx(pending.id, pending.cookie_secret)).toEqual({ ok: false, reason: "expired" });
    expect(store.completeSignIn({ txId: pending.id, cookieSecret: pending.cookie_secret, connectCode: code })).toEqual({
      ok: false,
      reason: "expired"
    });
    const fresh = openTx(registerPublic());
    expect(store.completeSignIn({ txId: fresh.id, cookieSecret: fresh.cookie_secret, connectCode: code })).toMatchObject({
      reason: "wrong_code",
      problem: "expired"
    });
  });
});

describe("listConnections", () => {
  it("lists live connections newest first, and never a hash", () => {
    const a = connected();
    clock += MIN;
    const b = connected();
    expect(store.refresh({ refresh_token: b.grant.refresh_token, client_id: b.client.client_id }).ok).toBe(true);
    store.revokeConnection(a.grant.connection.id, "operator");

    expect(store.listConnections().map((c) => c.id)).toEqual([b.grant.connection.id]);
    const all = store.listConnections({ includeRevoked: true });
    expect(all.map((c) => c.id)).toEqual([b.grant.connection.id, a.grant.connection.id]);

    const hashes: string[] = [];
    for (const table of ["oauth_tokens", "oauth_codes", "oauth_connect_codes"]) {
      for (const row of rawDb(store).prepare(`SELECT hash FROM ${table}`).all() as { hash: string }[]) hashes.push(row.hash);
    }
    expect(hashes.length).toBeGreaterThan(4);
    const text = JSON.stringify(all);
    for (const h of hashes) expect(text).not.toContain(h);
    expect(Object.keys(all[0]!).some((k) => /hash|secret/.test(k))).toBe(false);
  });
});

describe("gc", () => {
  it("deletes what has expired and keeps what is live", () => {
    const live = connected();
    const spent = connected();
    const rotated = store.refresh({ refresh_token: spent.grant.refresh_token, client_id: spent.client.client_id });
    if (!rotated.ok) throw new Error(rotated.reason);
    const revoked = connected();
    store.revokeConnection(revoked.grant.connection.id, "operator");
    store.issueConnectCode(WHO); // never used
    openTx(live.client); // never finished
    const abandoned = registerPublic();
    signIn(abandoned); // a code nobody exchanged

    // Nothing is old enough yet.
    expect(store.gc(T0)).toEqual({ connect_codes: 0, auth_tx: 0, codes: 0, tokens: 0, connections: 0, clients: 0 });

    // A day after the codes expired: every connect code and page (5 each), the
    // codes (4), the abandoned connection and its unused app go. No token is
    // old enough yet.
    expect(store.gc(T0 + DAY + MIN)).toEqual({ connect_codes: 5, auth_tx: 5, codes: 4, tokens: 0, connections: 1, clients: 1 });
    expect(store.getClient(abandoned.client_id)).toBeUndefined();
    expect(store.getClient(live.client.client_id)).toBeDefined();

    // The spent refresh token is still there, so a replay is still caught.
    clock = T0 + DAY;
    expect(store.refresh({ refresh_token: spent.grant.refresh_token, client_id: spent.client.client_id })).toMatchObject({
      ok: false,
      reason: "refresh_reuse"
    });

    // A week past revocation, revoked connections and their tokens go.
    expect(store.gc(T0 + DAY + OAUTH_GC_GRACE_MS).connections).toBe(2);
    expect(store.listConnections({ includeRevoked: true }).map((c) => c.id)).toEqual([live.grant.connection.id]);
    const tokenRows = rawDb(store).prepare("SELECT connection_id FROM oauth_tokens").all() as { connection_id: string }[];
    expect(new Set(tokenRows.map((r) => r.connection_id))).toEqual(new Set([live.grant.connection.id]));
  });

  it("never removes an app with a sign-in page or a code still open", () => {
    const client = registerPublic();
    clock = T0 + DAY - MIN;
    const tx = openTx(client);
    // A day old and never used, but mid-sign-in: kept.
    expect(store.gc(T0 + DAY).clients).toBe(0);
    clock = T0 + DAY;
    const { code } = store.issueConnectCode(WHO);
    const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code });
    if (!done.ok) throw new Error(done.reason);
    // The page is decided but its code is still live: kept.
    expect(store.gc(T0 + DAY + 30 * SEC).clients).toBe(0);
    expect(store.getClient(client.client_id)).toBeDefined();
    // The same with registration's own clean-up of stale apps.
    expect(store.registerClient({ kind: "dcr", metadata: {}, redirect_uris: [], auth_method: "none" }).ok).toBe(true);
    expect(store.getClient(client.client_id)).toBeDefined();
  });

  it("removes a metadata-document app unused for 30 days, unless a connection still uses it", () => {
    const idle = "https://idle.example/meta.json";
    const busy = "https://busy.example/meta.json";
    for (const client_id of [idle, busy]) {
      expect(store.registerClient({ kind: "cimd", client_id, metadata: {}, redirect_uris: [REDIRECT], auth_method: "none" }).ok).toBe(true);
    }
    const busyClient = store.getClient(busy)!;
    expect(exchange(busyClient, signIn(busyClient)).ok).toBe(true);
    expect(store.gc(T0 + CIMD_UNUSED_TTL_MS - 1).clients).toBe(0);
    expect(store.gc(T0 + CIMD_UNUSED_TTL_MS).clients).toBe(1);
    expect(store.getClient(idle)).toBeUndefined();
    expect(store.getClient(busy)).toBeDefined();
  });

  it("deletes in batches, however many rows there are", () => {
    const n = OAUTH_GC_BATCH * 2 + 37;
    for (let i = 0; i < n; i++) store.issueConnectCode(WHO);
    expect(store.gc(T0 + CONNECT_CODE_TTL_MS).connect_codes).toBe(n);
    expect(count(store, "oauth_connect_codes")).toBe(0);
  });

  it("uses the store's clock when not given a time", () => {
    store.issueConnectCode(WHO);
    expect(store.gc().connect_codes).toBe(0);
    clock = T0 + CONNECT_CODE_TTL_MS;
    expect(store.gc().connect_codes).toBe(1);
  });

  it("runs by itself from the busy paths, at most once per interval", () => {
    const client = registerPublic();
    clock = T0 - CONNECT_CODE_TTL_MS / 2;
    store.issueConnectCode(WHO); // expires at T0 + 5 minutes
    clock = T0;
    openTx(client); // the first collection, at T0: the code is still live
    clock = T0 + CONNECT_CODE_TTL_MS / 2;
    openTx(client); // the code has expired, but this is within the interval: no collection
    expect(count(store, "oauth_connect_codes")).toBe(1);
    clock = T0 + OAUTH_GC_INTERVAL_MS;
    openTx(client);
    expect(count(store, "oauth_connect_codes")).toBe(0);
  });

  it("does not run by itself when autoGc is off", () => {
    reopen({}, ":memory:", { autoGc: false });
    const client = registerPublic();
    store.issueConnectCode(WHO);
    clock = T0 + OAUTH_GC_INTERVAL_MS;
    openTx(client);
    expect(count(store, "oauth_connect_codes")).toBe(1);
    expect(store.gc().connect_codes).toBe(1);
  });

  it("stops at its time budget after one batch, and carries on at the next interval", () => {
    // A budget of 0 is spent as soon as it starts: exactly one batch runs.
    reopen({}, ":memory:", { gcBudgetMs: 0 });
    const n = OAUTH_GC_BATCH * 2 + 37;
    for (let i = 0; i < n; i++) store.issueConnectCode(WHO);
    clock = T0 + CONNECT_CODE_TTL_MS;
    store.maybeGc();
    expect(count(store, "oauth_connect_codes")).toBe(n - OAUTH_GC_BATCH);
    // Within the interval: nothing more.
    store.maybeGc();
    expect(count(store, "oauth_connect_codes")).toBe(n - OAUTH_GC_BATCH);
    clock += OAUTH_GC_INTERVAL_MS;
    store.maybeGc();
    expect(count(store, "oauth_connect_codes")).toBe(n - 2 * OAUTH_GC_BATCH);
    // `gc` itself has no budget.
    expect(store.gc().connect_codes).toBe(37);
  });

  it("gives every table its first batch however small the budget, so one backlog never starves the rest", () => {
    reopen({}, ":memory:", { gcBudgetMs: 0 });
    const client = registerPublic();
    const n = OAUTH_GC_BATCH + 100;
    // At T0 the first collection runs (inside createAuthTx) with nothing to delete.
    for (let i = 0; i < n; i++) {
      store.issueConnectCode(WHO);
      openTx(client);
    }
    expect(count(store, "oauth_connect_codes")).toBe(n);
    expect(count(store, "oauth_auth_tx")).toBe(n);
    clock = T0 + Math.max(CONNECT_CODE_TTL_MS, AUTH_TX_TTL_MS, OAUTH_GC_INTERVAL_MS);
    store.maybeGc();
    // Both tables shrank in the same run, the second as well as the first.
    expect(count(store, "oauth_connect_codes")).toBe(n - OAUTH_GC_BATCH);
    expect(count(store, "oauth_auth_tx")).toBe(n - OAUTH_GC_BATCH);
    clock += OAUTH_GC_INTERVAL_MS;
    store.maybeGc();
    expect(count(store, "oauth_connect_codes")).toBe(0);
    expect(count(store, "oauth_auth_tx")).toBe(0);
  });

  it("never waits for another process holding the file, and puts the busy timeout back", () => {
    const path = join(tempDir(), "oauth.sqlite");
    reopen({}, path, { busyTimeoutMs: 5000 });
    store.issueConnectCode(WHO);
    clock = T0 + CONNECT_CODE_TTL_MS;
    const holder = new DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const started = performance.now();
      expect(() => store.maybeGc()).not.toThrow();
      // Well under the 5 s it would wait for with the store's own busy timeout.
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(count(store, "oauth_connect_codes")).toBe(1);
    expect(rawDb(store).prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  });
});

describe("no secret is ever stored as itself", () => {
  it("leaves no plain secret in any column of any table, nor in the file", () => {
    const path = join(tempDir(), "oauth.sqlite");
    reopen({}, path);

    const plain: string[] = [];
    const reg = store.registerClient({ kind: "dcr", metadata: { client_name: "x" }, redirect_uris: [REDIRECT], auth_method: "client_secret_post" });
    if (!reg.ok) throw new Error(reg.reason);
    plain.push(reg.client_secret!);
    const client = reg.client;

    const connect = store.issueConnectCode(WHO);
    plain.push(connect.code, normalizeConnectCode(connect.code)!);
    const verifier = newVerifier();
    plain.push(verifier);
    const tx = openTx(client, store, { code_challenge: pkceS256(verifier) });
    plain.push(tx.cookie_secret);
    const done = store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: connect.code });
    if (!done.ok) throw new Error(done.reason);
    plain.push(done.code);
    const first = exchange(client, { code: done.code, verifier, connectionId: done.connection_id });
    if (!first.ok) throw new Error(first.reason);
    plain.push(first.access_token, first.refresh_token);
    clock += 2 * MIN;
    expect(store.verifyAccessToken(first.access_token, RESOURCE).ok).toBe(true);
    const second = store.refresh({ refresh_token: first.refresh_token, client_id: client.client_id });
    if (!second.ok) throw new Error(second.reason);
    plain.push(second.access_token, second.refresh_token);

    const db = rawDb(store);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables.sort()).toEqual(["oauth_auth_tx", "oauth_clients", "oauth_codes", "oauth_connect_codes", "oauth_connections", "oauth_tokens"]);
    let cells = 0;
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
        for (const value of Object.values(row)) {
          cells++;
          const text = String(value);
          for (const secret of plain) expect(text, table).not.toContain(secret);
        }
      }
    }
    expect(cells).toBeGreaterThan(50);
    // And the hashes are there instead.
    expect(db.prepare("SELECT 1 FROM oauth_tokens WHERE hash = ?").get(hashOAuthSecret(second.refresh_token))).toBeDefined();

    // The bytes on disk, write-ahead log included.
    for (const file of [path, `${path}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file).toString("latin1");
      for (const secret of plain) expect(bytes.includes(secret), file).toBe(false);
    }
  });
});

describe("the database file", () => {
  const posix = process.platform !== "win32";

  it.skipIf(!posix)("is created 0600 in a 0700 folder", () => {
    const dir = tempDir();
    const path = join(dir, "nested", "oauth.sqlite");
    reopen({}, path);
    connected();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    if (existsSync(`${path}-wal`)) expect(statSync(`${path}-wal`).mode & 0o777).toBe(0o600);
  });

  it("is in WAL mode and stamped with its own schema version", () => {
    reopen({}, join(tempDir(), "oauth.sqlite"));
    const db = rawDb(store);
    expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(OAUTH_STORE_SCHEMA_VERSION);
  });

  it("brings a version 1 file up to date, keeping its open sign-ins", () => {
    const path = join(tempDir(), "oauth.sqlite");
    reopen({}, path);
    const client = registerPublic();
    const before = openTx(client);
    // What a version 1 file looks like: no caller column.
    const raw = rawDb(store);
    raw.exec("DROP INDEX oauth_auth_tx_rate_key");
    raw.exec("ALTER TABLE oauth_auth_tx DROP COLUMN rate_key");
    raw.exec("PRAGMA user_version = 1");
    reopen({ max_open_sign_ins_per_key: 1 }, path);
    expect((rawDb(store).prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
    expect(store.getAuthTx(before.id, before.cookie_secret).ok).toBe(true);
    // The page from before has no caller, so it counts against no one's cap.
    expect(store.createAuthTx(txInput(client, { rate_key: "203.0.113.7" })).ok).toBe(true);
    expect(store.createAuthTx(txInput(client, { rate_key: "203.0.113.7" })).ok).toBe(false);
  });

  it("migrates an empty file, and reopens an existing one with its data", () => {
    const path = join(tempDir(), "oauth.sqlite");
    writeFileSync(path, "", { mode: 0o600 });
    reopen({}, path);
    const { grant } = connected();
    store.close();

    store = open({}, path);
    expect(store.verifyAccessToken(grant.access_token, RESOURCE).ok).toBe(true);
    expect(store.listConnections()).toHaveLength(1);
  });

  it("is opened from the policy block's settings", () => {
    const dir = tempDir();
    const policy = parsePolicy({
      version: 1,
      authorization_server: { store_path: join(dir, "as.sqlite"), access_token_seconds: 900, dcr: { max_unused_clients: 7 } }
    });
    store.close();
    store = OAuthStore.fromConfig(policy.authorization_server!, { now: () => clock });
    expect(store.path).toBe(join(dir, "as.sqlite"));
    expect(store.settings).toEqual({
      access_token_seconds: 900,
      refresh_idle_days: 30,
      connection_max_days: 90,
      max_unused_clients: 7,
      max_open_sign_ins: 1000,
      max_open_sign_ins_per_key: 10
    });
    expect(connected().grant.expires_in).toBe(900);
  });

  it("refuses a file written by a newer build", () => {
    const path = join(tempDir(), "oauth.sqlite");
    store.close();
    open({}, path).close();
    const raw = new DatabaseSync(path);
    raw.exec(`PRAGMA user_version = ${OAUTH_STORE_SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => open({}, path)).toThrow(/newer hardened-mcp/);
  });

  it("refuses the approvals database, rather than adding its tables to it", () => {
    const path = join(tempDir(), "approvals.sqlite");
    new ApprovalStore(path).close();
    store.close();
    expect(() => open({}, path)).toThrow(/not the sign-in store/);
    const raw = new DatabaseSync(path);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'oauth_tokens'").get()).toBeUndefined();
    raw.close();
  });

  it("refuses an unversioned database that already has tables, before changing anything", () => {
    const path = join(tempDir(), "other.sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA journal_mode = delete; CREATE TABLE notes (body TEXT)");
    raw.close();
    chmodSync(path, 0o600);
    store.close();
    expect(() => open({}, path)).toThrow(/not the sign-in store/);
    // Refused before the switch to WAL: the file is as it was.
    const check = new DatabaseSync(path);
    expect((check.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete");
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'oauth_tokens'").get()).toBeUndefined();
    check.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  it("refuses a file that is not a database", () => {
    const path = join(tempDir(), "oauth.sqlite");
    writeFileSync(path, "this is a text file, not a database, and it is long enough to have a header", { mode: 0o600 });
    store.close();
    expect(() => open({}, path)).toThrow(NotADatabase);
  });

  it.skipIf(!posix)("refuses a symbolic link, whether or not it points anywhere", () => {
    const dir = tempDir();
    const real = join(dir, "real.sqlite");
    store.close();
    open({}, real).close();
    const link = join(dir, "link.sqlite");
    symlinkSync(real, link);
    expect(() => open({}, link)).toThrow(/symbolic link/);
    const dangling = join(dir, "dangling.sqlite");
    symlinkSync(join(dir, "nowhere.sqlite"), dangling);
    expect(() => open({}, dangling)).toThrow(/symbolic link/);
    expect(existsSync(join(dir, "nowhere.sqlite"))).toBe(false);
  });

  it.skipIf(!posix)("refuses a file other users can read or write", () => {
    const path = join(tempDir(), "oauth.sqlite");
    store.close();
    open({}, path).close();
    for (const mode of [0o640, 0o604, 0o620, 0o602]) {
      chmodSync(path, mode);
      expect(() => open({}, path), mode.toString(8)).toThrow(/chmod 600/);
    }
    chmodSync(path, 0o600);
    open({}, path).close();
  });

  // Needs a file owned by someone else, which only root could create. A system
  // file stands in: it is only stat'ed, never opened, because the ownership
  // checks come first. Its folder is someone else's too, and that is caught
  // first, before anything is created in it.
  const foreign = "/etc/hosts";
  const canTestOwner =
    posix && typeof process.getuid === "function" && process.getuid() !== 0 && existsSync(foreign) && lstatSync(foreign).uid !== process.getuid();
  it.skipIf(!canTestOwner)("refuses a file owned by another user", () => {
    store.close();
    expect(() => open({}, foreign)).toThrow(/not owned by the user/);
  });

  it.skipIf(!canTestOwner)("refuses a folder owned by another user, before creating anything in it", () => {
    store.close();
    const inside = "/etc/hmcp-oauth-test-never-created.sqlite";
    expect(() => open({}, inside)).toThrow(/the folder holding the sign-in store, is not owned by the user/);
    expect(existsSync(inside)).toBe(false);
  });

  it.skipIf(!posix)("refuses a folder other users can write to, before creating anything in it", () => {
    store.close();
    const shared = join(tempDir(), "shared");
    mkdirSync(shared);
    for (const mode of [0o770, 0o730, 0o707, 0o703, 0o1777]) {
      chmodSync(shared, mode);
      expect(() => open({}, join(shared, "oauth.sqlite")), mode.toString(8)).toThrow(
        /the folder holding the sign-in store, can be written by other users.*chmod 700/
      );
      expect(existsSync(join(shared, "oauth.sqlite"))).toBe(false);
    }
    // Readable by others is fine: the file itself is 0600.
    for (const mode of [0o700, 0o750, 0o755]) {
      chmodSync(shared, mode);
      open({}, join(shared, "oauth.sqlite")).close();
    }
  });

  it.skipIf(!posix)("refuses when any folder above it can be written by others, before creating anything", () => {
    store.close();
    const shared = join(tempDir(), "shared");
    mkdirSync(join(shared, "mine"), { recursive: true, mode: 0o700 });
    // World-writable without the sticky bit, and the sticky bit on a folder that is not root's.
    for (const mode of [0o777, 0o775, 0o1777]) {
      chmodSync(shared, mode);
      for (const path of [join(shared, "mine", "oauth.sqlite"), join(shared, "mine", "new", "deeper", "oauth.sqlite")]) {
        expect(() => open({}, path), `${mode.toString(8)} ${path}`).toThrow(
          /a folder above the sign-in store, can be written by other users.*chmod go-w/
        );
      }
      expect(existsSync(join(shared, "mine", "new"))).toBe(false);
      expect(existsSync(join(shared, "mine", "oauth.sqlite"))).toBe(false);
    }
    chmodSync(shared, 0o755);
    open({}, join(shared, "mine", "oauth.sqlite")).close();
  });

  it.skipIf(!posix)("judges the folders a symbolic link leads to, not the link's own", () => {
    store.close();
    const shared = join(tempDir(), "shared");
    mkdirSync(join(shared, "target"), { recursive: true, mode: 0o700 });
    chmodSync(shared, 0o777);
    const safe = tempDir();
    symlinkSync(join(shared, "target"), join(safe, "link"));
    expect(() => open({}, join(safe, "link", "oauth.sqlite"))).toThrow(/a folder above the sign-in store, can be written/);
    chmodSync(shared, 0o700);
    open({}, join(safe, "link", "oauth.sqlite")).close();
  });

  // /tmp is root's, world-writable and sticky on macOS and Linux: allowed above the store, as StrictModes allows it.
  const rootStickyTmp =
    posix &&
    existsSync("/tmp") &&
    statSync("/tmp").uid === 0 &&
    (statSync("/tmp").mode & 0o1022) === 0o1022 &&
    typeof process.getuid === "function" &&
    process.getuid() !== 0;
  it.skipIf(!rootStickyTmp)("accepts a root-owned sticky folder such as /tmp above it", () => {
    store.close();
    const mine = mkdtempSync("/tmp/hmcp-oauth-store-");
    dirs.push(mine);
    open({}, join(mine, "oauth.sqlite")).close();
    // But not as the store's own folder.
    expect(() => open({}, "/tmp/hmcp-oauth-never-created.sqlite")).toThrow(/the folder holding the sign-in store/);
    expect(existsSync("/tmp/hmcp-oauth-never-created.sqlite")).toBe(false);
  });

  it.skipIf(!posix)("creates a missing folder private to its owner", () => {
    store.close();
    const made = join(tempDir(), "new", "deeper");
    open({}, join(made, "oauth.sqlite")).close();
    expect(statSync(made).mode & 0o777).toBe(0o700);
  });
});

/**
 * Two gateway processes at once, against one database file.
 *
 * Made deterministic with a handshake: the test takes the write lock itself
 * (BEGIN IMMEDIATE) before starting the children, waits until both have
 * opened the store and gone into the operation, and only then lets go. Both
 * are therefore already waiting on the lock when it is released, every time.
 *
 * Refresh: each refresh runs in a BEGIN IMMEDIATE transaction, so one child
 * takes the lock and rotates the token; the other then reads the row inside
 * its own transaction, finds it already spent, and treats that as reuse: it
 * revokes the connection and answers `refresh_reuse`.
 *
 * So the loser's attempt counts as reuse, and the winner's fresh tokens are
 * revoked with it. That is deliberate. The store cannot tell an app retrying
 * with its own token from a thief replaying a copy, and OAuth's guidance for
 * rotating refresh tokens (RFC 9700 section 4.14) is to end the grant when a
 * spent token comes back. The cost is that an app which really does send the
 * same refresh twice has to sign in again; the alternative, a grace window in
 * which a spent token still works, is exactly the window a thief would use.
 *
 * Guessing: two processes guessing connect codes at one sign-in page get five
 * tries between them, not five each.
 */
describe("two processes at once", () => {
  const RACER = fileURLToPath(new URL("./fixtures/oauth-race.mjs", import.meta.url));
  /** After both children say ready, how long to keep the lock so both are inside the operation. */
  const SETTLE_MS = 300;

  async function race(path: string, args: (i: number) => string[]): Promise<unknown[]> {
    const holder = new DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      holder.exec("ROLLBACK");
      holder.close();
    };
    try {
      const ready: Promise<void>[] = [];
      const results: Promise<unknown>[] = [];
      for (let i = 0; i < 2; i++) {
        const child = spawn(process.execPath, [RACER, ...args(i)], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        let signalReady!: () => void;
        ready.push(new Promise<void>((r) => (signalReady = r)));
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          if (out.startsWith("ready\n")) signalReady();
        });
        child.stderr.on("data", (d: Buffer) => (err += d.toString()));
        results.push(
          new Promise((resolve, reject) => {
            child.on("close", (code) => {
              signalReady();
              if (code !== 0) return reject(new Error(`racer exited ${code}: ${err}`));
              resolve(JSON.parse(out.split("\n").filter(Boolean).pop()!) as unknown);
            });
          })
        );
      }
      await Promise.all(ready);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      release();
      return await Promise.all(results);
    } finally {
      release();
    }
  }

  it("lets exactly one rotate a refresh token, and counts the other as reuse", async () => {
    const dir = tempDir();
    const path = join(dir, "oauth.sqlite");
    store.close();
    // Real time: the children use the real clock.
    store = new OAuthStore(path);
    const { grant, client } = connected();

    const outcomes = (await race(path, () => ["refresh", path, grant.refresh_token, client.client_id])) as {
      ok: boolean;
      reason?: string;
    }[];

    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toEqual([{ ok: false, reason: "refresh_reuse" }]);

    // The old token was spent exactly once, by one replacement.
    const refreshRows = rawDb(store).prepare("SELECT replaced_by, revoked_at FROM oauth_tokens WHERE kind = 'refresh'").all() as {
      replaced_by: string | null;
      revoked_at: number | null;
    }[];
    expect(refreshRows).toHaveLength(2);
    expect(refreshRows.filter((r) => r.replaced_by !== null)).toHaveLength(1);
    // And the reuse ended the whole family, the winner's new tokens included.
    expect(refreshRows.every((r) => r.revoked_at !== null)).toBe(true);
    expect(store.listConnections({ includeRevoked: true })[0]).toMatchObject({ revoked_reason: "refresh_reuse" });
  }, 30_000);

  it("gives two processes guessing at one sign-in page five tries between them", async () => {
    const dir = tempDir();
    const path = join(dir, "oauth.sqlite");
    store.close();
    store = new OAuthStore(path);
    const client = registerPublic();
    const tx = openTx(client);

    const perChild = AUTH_TX_MAX_ATTEMPTS;
    const outcomes = (await race(path, () => ["guess", path, tx.id, tx.cookie_secret, String(perChild)])) as string[][];
    const all = outcomes.flat();
    expect(all).toHaveLength(2 * perChild);
    expect(all.filter((r) => r === "wrong_code")).toHaveLength(AUTH_TX_MAX_ATTEMPTS);
    expect(all.filter((r) => r === "too_many_attempts")).toHaveLength(2 * perChild - AUTH_TX_MAX_ATTEMPTS);

    const row = rawDb(store).prepare("SELECT attempts FROM oauth_auth_tx WHERE id = ?").get(tx.id) as { attempts: number };
    expect(row.attempts).toBe(AUTH_TX_MAX_ATTEMPTS);
    // The real code is refused now too.
    const { code } = store.issueConnectCode(WHO);
    expect(store.completeSignIn({ txId: tx.id, cookieSecret: tx.cookie_secret, connectCode: code })).toEqual({
      ok: false,
      reason: "too_many_attempts"
    });
  }, 30_000);
});

describe("the store's internals", () => {
  it("keeps the steps that mint codes and tokens truly private", () => {
    // `#` fields: not on the instance, not on the prototype, not reachable by a cast.
    for (const name of ["issueAuthorizationCodeIn", "mintPair", "#issueAuthorizationCodeIn", "#mintPair"]) {
      expect((store as unknown as Record<string, unknown>)[name], name).toBeUndefined();
      expect(Object.getOwnPropertyNames(OAuthStore.prototype), name).not.toContain(name);
    }
  });
});
