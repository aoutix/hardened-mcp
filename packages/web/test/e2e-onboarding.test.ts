import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createConsoleServer } from "../src/http.js";
import { oauthRoutes } from "../src/routes/oauth.js";
import { startMockOAuthServer, type MockOAuthServer } from "../../gateway/test/fixtures/mock-oauth-server.js";

/**
 * The onboarding journey end to end, driven the way a person drives it:
 *
 * - the built `hmcp start` binary, in a fresh home folder, reached only over
 *   its HTTP API with a session cookie and CSRF header like the UI;
 * - the real Filesystem server from npm (`npx -y`), added from the catalog;
 * - the AI app entry the console wrote, launched exactly as written through
 *   the SDK's stdio client, which stays connected while servers are added,
 *   signed in, refreshed, revoked and removed underneath it.
 *
 * The one piece not driven through the real binary is the sign-in itself:
 * the console refuses providers on loopback unless built with a test-only
 * option the CLI never sets, and the mock provider can only live on loopback.
 * That half runs through the same routes, in-process, against the same
 * locked-keys file. Everything after the sign-in goes back to the binary.
 *
 * Gated: needs network access to npm, and takes about a minute.
 */

const E2E = process.env["HMCP_E2E"] === "1";
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const HMCP = join(repo, "packages/cli/bin/hmcp.js");

const WAIT_LIST_CHANGED_MS = 8_000;

let root: string;
let home: string;
let folder: string;
let secretsFile: string;
let consoleProc: ChildProcess | undefined;
let consoleOut = "";
let base = "";
let token = "";
let cookies = "";
let csrf = "";
let client: Client | undefined;
let transport: StdioClientTransport | undefined;
let gatewayStderr = "";
let mock: MockOAuthServer | undefined;
let signInServer: Server | undefined;
const savedEnv: Record<string, string | undefined> = {};
/** Every console response body, real and in-process, to scan for secrets at the end. */
const bodies: { path: string; text: string }[] = [];
/** How many tools/list_changed the client has seen. */
let listChanged = 0;
const findings: string[] = [];

function note(line: string): void {
  findings.push(line);
  process.stderr.write(`[e2e] ${line}\n`);
}

async function call(
  origin: string,
  session: { cookies: string; csrf: string },
  path: string,
  method = "GET",
  body?: unknown
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { Origin: origin, Cookie: session.cookies };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = session.csrf;
  }
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(90_000)
  });
  const text = await res.text();
  bodies.push({ path: `${method} ${origin}${path}`, text });
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

const api = (path: string, method = "GET", body?: unknown) => call(base, { cookies, csrf }, path, method, body);

async function openSession(origin: string, tok: string): Promise<{ cookies: string; csrf: string }> {
  const res = await fetch(`${origin}/api/v1/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ token: tok })
  });
  bodies.push({ path: `POST ${origin}/api/v1/session`, text: await res.text() });
  expect(res.status).toBeLessThan(300);
  const setCookie = res.headers.getSetCookie();
  const c = setCookie.map((x) => x.split(";")[0]).join("; ");
  const csrfCookie = setCookie.find((x) => x.startsWith("hmcp_csrf="));
  expect(csrfCookie, "the session sets an hmcp_csrf cookie").toBeTruthy();
  return { cookies: c, csrf: csrfCookie!.split(";")[0]!.split("=")[1]! };
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs: number, everyMs = 250): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined && v !== null && (v as unknown) !== false) return v as T;
    } catch (err) {
      last = err;
    }
    if (Date.now() > until) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

async function waitListChanged(since: number, timeoutMs = WAIT_LIST_CHANGED_MS): Promise<number> {
  const t0 = Date.now();
  await waitFor("notifications/tools/list_changed", () => listChanged > since, timeoutMs, 50);
  return Date.now() - t0;
}

function walk(dir: string, out: string[] = []): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    // npm's own download cache is not ours to scan.
    if (name === ".npm" || name === "node_modules") continue;
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

function readSecrets(): any {
  return JSON.parse(readFileSync(secretsFile, "utf8"));
}

function oauthEntry(): any {
  const file = readSecrets();
  const entries = file.secrets ?? file.entries ?? file;
  return entries["notes_signin"];
}

/** Every string value anywhere in a JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

describe.skipIf(!E2E)("onboarding end to end (real binaries)", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hmcp-e2e-"));
    home = join(root, "home");
    folder = join(root, "my files");
    mkdirSync(home, { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "hello.txt"), "hello from the e2e folder\n");
    /*
     * The locked-keys file sits where the gateway looks by default: an AI app
     * starts the gateway with only HOME/PATH/USER, never HMCP_SECRETS_FILE,
     * so a file anywhere else would be invisible to it.
     */
    secretsFile = join(home, ".hmcp", "secrets.json");

    // This process plays the in-process sign-in half and the AI app, both in the same home.
    for (const k of ["HOME", "USERPROFILE", "HMCP_SECRETS_FILE"]) savedEnv[k] = process.env[k];
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    process.env["HMCP_SECRETS_FILE"] = secretsFile;

    consoleProc = spawn(process.execPath, [HMCP, "start", "--no-open", "--port", "0"], {
      cwd: root,
      env: { ...process.env, HOME: home, USERPROFILE: home, HMCP_SECRETS_FILE: secretsFile },
      stdio: ["ignore", "pipe", "pipe"]
    });
    consoleProc.stdout!.on("data", (d: Buffer) => (consoleOut += d.toString()));
    consoleProc.stderr!.on("data", (d: Buffer) => (consoleOut += d.toString()));
    const url = await waitFor(
      "the console's address",
      () => /running at (http:\/\/127\.0\.0\.1:\d+\/\?t=\S+)/.exec(consoleOut)?.[1],
      30_000,
      100
    );
    const parsed = new URL(url);
    base = parsed.origin;
    token = parsed.searchParams.get("t")!;
    const s = await openSession(base, token);
    cookies = s.cookies;
    csrf = s.csrf;
  }, 60_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    if (consoleProc && consoleProc.exitCode === null) {
      consoleProc.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => {
          consoleProc?.kill("SIGKILL");
          r(undefined);
        }, 5_000);
        consoleProc!.once("exit", () => {
          clearTimeout(t);
          r(undefined);
        });
      });
    }
    if (signInServer) await new Promise<void>((r) => signInServer!.close(() => r()));
    await mock?.close().catch(() => undefined);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (findings.length > 0) process.stderr.write(`[e2e] findings:\n  ${findings.join("\n  ")}\n`);
    if (process.env["HMCP_E2E_KEEP"] === "1") {
      writeFileSync(join(root, "console.log"), consoleOut);
      writeFileSync(join(root, "gateway-stderr.log"), gatewayStderr);
      process.stderr.write(`[e2e] kept ${root}\n`);
    }
    else rmSync(root, { recursive: true, force: true });
  }, 30_000);

  it("1. the console started from the built binary, on loopback, and a session was opened", () => {
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(token.length).toBeGreaterThan(10);
    expect(csrf.length).toBeGreaterThan(10);
  });

  it("2. the machine check finds node", async () => {
    const r = await api("/api/v1/system/doctor");
    expect(r.status).toBe(200);
    const nodeCheck = r.json.checks.find((c: any) => c.id === "node");
    expect(nodeCheck?.found).toBe(true);
    expect(nodeCheck.path).toBeTruthy();
    expect(r.json.pathDirs.length).toBeGreaterThan(0);
  }, 30_000);

  it("3. settings come back as the defaults", async () => {
    const r = await api("/api/v1/console/settings");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ version: 1, registry: { enabled: true }, onboarding: { dismissed: false } });
    expect(r.json.onboarding.done).toEqual([]);
  });

  let fsProbe: any;

  it("4. Filesystem from the catalog: tested, then saved with confirmation, making 'main' with its pack rules", async () => {
    const cat = await api("/api/v1/catalog");
    expect(cat.status).toBe(200);
    expect(cat.json.entries.map((e: any) => e.id)).toContain("filesystem");

    const d = await api("/api/v1/catalog/filesystem/draft");
    expect(d.status).toBe(200);
    const draft = d.json.draft;
    expect(draft.launch.transport).toBe("stdio");

    // The first `npx -y` downloads the package into the fresh home: generous limit.
    const t = await api("/api/v1/test-server", "POST", { draft, values: { folders: [folder] } });
    expect(t.status, t.text).toBe(200);
    expect(t.json.problems).toEqual({});
    expect(t.json.outcome.ok, JSON.stringify(t.json.outcome.problem)).toBe(true);
    expect(t.json.outcome.tools.length).toBeGreaterThan(5);
    for (const tool of t.json.outcome.tools) expect(tool.verdict).toBeTruthy();
    expect(t.json.outcome.tools.some((x: any) => x.exposedName.startsWith("filesystem__"))).toBe(true);
    fsProbe = t.json;

    const first = await api("/api/v1/servers/main/gateway/install", "POST", { probeId: t.json.probeId });
    let install = first;
    if (first.status === 422) {
      expect(first.json.error.detail?.needs ?? first.json.detail?.needs, first.text).toBe("loosens");
      const loosens = first.json.error.detail?.loosens ?? first.json.detail?.loosens;
      expect(Array.isArray(loosens) && loosens.length > 0).toBe(true);
      install = await api("/api/v1/servers/main/gateway/install", "POST", { probeId: t.json.probeId, acknowledged: { loosens: true } });
    } else {
      note("installing Filesystem into a new toolbox needed no confirmation (nothing loosened)");
    }
    expect(install.status, install.text).toBe(200);
    expect(install.json).toMatchObject({ gatewayId: "main", upstreamName: "filesystem", created: true });

    const policy = readFileSync(join(home, ".hmcp/gateways/main/policy.yaml"), "utf8");
    expect(policy).toMatch(/within/);
    expect(policy).toContain(folder);
    const servers = await api("/api/v1/servers");
    expect(JSON.stringify(servers.json)).toContain('"main"');
  }, 240_000);

  let attached: { command: string; args: string[]; env?: Record<string, string> };

  it("5. Claude Desktop is connected, and the entry it was given launches the gateway with filesystem tools", async () => {
    const r = await api("/api/v1/connect/attach", "POST", { gatewayId: "main", scope: "claude-desktop" });
    expect(r.status, r.text).toBe(200);
    expect(r.json.configPath.startsWith(home)).toBe(true);
    const config = JSON.parse(readFileSync(r.json.configPath, "utf8"));
    attached = config.mcpServers[r.json.entryName];
    expect(attached.command).toMatch(/^\//);

    transport = new StdioClientTransport({
      command: attached.command,
      args: attached.args ?? [],
      ...(attached.env ? { env: attached.env } : {}),
      cwd: root,
      stderr: "pipe"
    });
    transport.stderr?.on("data", (d: Buffer) => (gatewayStderr += d.toString()));
    client = new Client({ name: "e2e-ai-app", version: "1.0.0" });
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChanged++;
    });
    await client.connect(transport);

    // Degraded start: the gateway answers before every server is connected.
    const tools = await waitFor(
      "filesystem tools",
      async () => {
        const l = await client!.listTools();
        return l.tools.some((x) => x.name.startsWith("filesystem__")) ? l.tools : undefined;
      },
      60_000,
      500
    );
    expect(tools.map((x) => x.name)).toContain("filesystem__read_text_file");
    const read = await client.callTool({ name: "filesystem__read_text_file", arguments: { path: join(folder, "hello.txt") } });
    expect(read.isError, JSON.stringify(read)).toBeFalsy();
    expect(JSON.stringify(read.content)).toContain("hello from the e2e folder");
  }, 120_000);

  it("6a. the real console refuses a sign-in provider on loopback (the CLI has no test switch)", async () => {
    mock = await startMockOAuthServer({ accessTtlSeconds: 3600 });
    const r = await api("/api/v1/oauth/start", "POST", { serverUrl: mock.mcpUrl, secretName: "notes_signin", label: "Notes" });
    expect(r.status).toBe(422);
    note(`real console /oauth/start against a loopback provider: ${r.status} ${r.json?.error?.message ?? r.text}`);
  });

  it("6b. sign in (in-process routes, same locked-keys file), then test and save the signed-in server through the binary", async () => {
    // In-process sign-in routes on their own loopback port, as the console would build them with the test option.
    const make = (p: number) =>
      createConsoleServer({
        routes: oauthRoutes({ registryPath: join(home, ".hmcp/servers.json"), consolePort: p, oauthAllowLoopbackForTests: true }),
        token: "e2e-sign-in-token-abcdefghijklmnop",
        uiDir: join(root, "no-ui"),
        port: p,
        actor: "e2e"
      });
    mkdirSync(join(root, "no-ui"), { recursive: true });
    writeFileSync(join(root, "no-ui/index.html"), "<!doctype html><title>x</title>");
    let probe = make(0);
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    signInServer = make(port);
    await new Promise<void>((r) => signInServer!.listen(port, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${port}`;
    const session = await openSession(origin, "e2e-sign-in-token-abcdefghijklmnop");

    const start = await call(origin, session, "/api/v1/oauth/start", "POST", { serverUrl: mock!.mcpUrl, secretName: "notes_signin", label: "Notes" });
    expect(start.status, start.text).toBe(200);
    const authorize = await fetch(start.json.authorizeUrl, { redirect: "manual" });
    expect(authorize.status).toBe(302);
    const back = new URL(authorize.headers.get("location")!);
    expect(back.searchParams.get("state")).toBe(start.json.state);
    const done = await call(origin, session, "/api/v1/oauth/complete", "POST", {
      state: back.searchParams.get("state"),
      code: back.searchParams.get("code")
    });
    expect(done.status, done.text).toBe(200);
    expect(done.json).toMatchObject({ ok: true, secretName: "notes_signin" });
    expect(oauthEntry()?.kind).toBe("oauth");
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);

    // Back to the binary: Test it, then save, for the gateway the AI app is running.
    const draft = {
      source: { kind: "manual" },
      name: "notes",
      displayName: "Notes",
      launch: { transport: "http", url: mock!.mcpUrl, oauth: true },
      fields: [],
      guide: [],
      requires: [],
      warnings: []
    };
    const t = await api("/api/v1/test-server", "POST", { gatewayId: "main", draft, values: { __signin: "notes_signin" } });
    expect(t.status, t.text).toBe(200);
    expect(t.json.outcome.ok, JSON.stringify(t.json.outcome)).toBe(true);
    expect(t.json.outcome.tools.map((x: any) => x.name)).toContain("get_note");

    const view = await api("/api/v1/servers/main/gateway");
    const policyView = await api("/api/v1/servers/main/policy/file");
    const expected = { gateway: view.json.digest, policy: policyView.json.digest };
    const first = await api("/api/v1/servers/main/gateway/install", "POST", { probeId: t.json.probeId, expected });
    expect(first.status, first.text).toBe(422);
    const detail = first.json.error?.detail ?? first.json.detail;
    expect(detail.needs).toBe("loosens");
    const loosens: string[] = detail.loosens;
    const joined = loosens.join(" | ");
    expect(joined, joined).toMatch(/127\.0\.0\.1/);
    expect(joined, joined).toMatch(/local|private|this computer|http/i);
    note(`loosenings listed for the signed-in server: ${joined}`);

    listChangedBeforeNotes = listChanged;
    const ok = await api("/api/v1/servers/main/gateway/install", "POST", { probeId: t.json.probeId, expected, acknowledged: { loosens: true } });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json.upstreamName).toBe("notes");
    note(`install apply state for the signed-in server: ${ok.json.apply}`);
    expect(["live", "pending"]).toContain(ok.json.apply);
  }, 120_000);

  let listChangedBeforeNotes = 0;

  it("7. the connected client is told within seconds, and the new tool works with the bearer token", async () => {
    const elapsed = await waitListChanged(listChangedBeforeNotes);
    note(`tools/list_changed after adding notes: ${elapsed}ms after install returned`);
    expect(elapsed).toBeLessThan(WAIT_LIST_CHANGED_MS);
    const tools = (await client!.listTools()).tools.map((x) => x.name);
    expect(tools).toContain("notes__get_note");
    expect(tools).toContain("filesystem__read_text_file");

    const before = mock!.mcpAuth.length;
    const r = await client!.callTool({ name: "notes__get_note", arguments: { id: "42" } });
    expect(r.isError, JSON.stringify(r)).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain("note 42");
    const sent = mock!.mcpAuth.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((h) => typeof h === "string" && /^Bearer at_/.test(h))).toBe(true);
  }, 60_000);

  it("8. an expired token is refreshed, the refresh token rotates in the locked-keys file, and the call succeeds", async () => {
    const before = oauthEntry();
    const rtBefore = before.tokens?.refresh_token;
    expect(rtBefore).toBeTruthy();
    const refreshes = mock!.refreshes;
    mock!.expireAccessTokens();
    const r = await client!.callTool({ name: "notes__get_note", arguments: { id: "43" } });
    expect(r.isError, JSON.stringify(r)).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain("note 43");
    expect(mock!.refreshes).toBeGreaterThan(refreshes);
    const after = oauthEntry();
    expect(after.tokens.refresh_token).not.toBe(rtBefore);
    expect(mock!.liveRefreshTokens.has(after.tokens.refresh_token)).toBe(true);
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
  }, 60_000);

  it("9. a revoked sign-in shows as needs-sign-in while filesystem stays connected", async () => {
    mock!.revoke();
    const r = await client!.callTool({ name: "notes__get_note", arguments: { id: "44" } }).catch((err: Error) => ({ isError: true, err: err.message }));
    expect((r as any).isError).toBe(true);
    note(`call after revoke: ${JSON.stringify(r).slice(0, 300)}`);
    const live = await waitFor(
      "notes to show needs-sign-in",
      async () => {
        const l = await api("/api/v1/servers/main/live");
        const notes = l.json?.upstreams?.find((u: any) => u.name === "notes");
        return notes?.state === "needs-sign-in" ? l.json : undefined;
      },
      30_000,
      500
    );
    const fsState = live.upstreams.find((u: any) => u.name === "filesystem");
    expect(fsState?.state).toBe("connected");
    expect(live.running).toBe(true);
    // Filesystem still answers.
    const read = await client!.callTool({ name: "filesystem__read_text_file", arguments: { path: join(folder, "hello.txt") } });
    expect(read.isError).toBeFalsy();
  }, 60_000);

  it("9b. signing in again and pressing Try again brings the server back, with no restart", async () => {
    const origin = `http://127.0.0.1:${(signInServer!.address() as AddressInfo).port}`;
    const session = await openSession(origin, "e2e-sign-in-token-abcdefghijklmnop");
    const start = await call(origin, session, "/api/v1/oauth/start", "POST", { serverUrl: mock!.mcpUrl, secretName: "notes_signin", label: "Notes" });
    expect(start.status, start.text).toBe(200);
    const back = new URL((await fetch(start.json.authorizeUrl, { redirect: "manual" })).headers.get("location")!);
    const done = await call(origin, session, "/api/v1/oauth/complete", "POST", {
      state: back.searchParams.get("state"),
      code: back.searchParams.get("code")
    });
    expect(done.json?.ok, done.text).toBe(true);

    const retry = await api("/api/v1/servers/main/upstreams/notes/retry", "POST", {});
    expect(retry.status, retry.text).toBe(202);
    await waitFor(
      "notes to connect again",
      async () => {
        const l = await api("/api/v1/servers/main/live");
        return l.json?.upstreams?.find((u: any) => u.name === "notes")?.state === "connected" ? true : undefined;
      },
      30_000,
      500
    );
    const r = await client!.callTool({ name: "notes__get_note", arguments: { id: "45" } });
    expect(r.isError, JSON.stringify(r)).toBeFalsy();
  }, 60_000);

  it("10. removing filesystem tells the client, and its tools are gone", async () => {
    const view = await api("/api/v1/servers/main/gateway");
    const seen = listChanged;
    const r = await api(`/api/v1/servers/main/gateway/upstreams/filesystem?expectedDigest=${encodeURIComponent(view.json.digest)}`, "DELETE");
    expect(r.status, r.text).toBe(200);
    const elapsed = await waitListChanged(seen);
    note(`tools/list_changed after removing filesystem: ${elapsed}ms`);
    const tools = (await client!.listTools()).tools.map((x) => x.name);
    expect(tools.some((n) => n.startsWith("filesystem__"))).toBe(false);
  }, 60_000);

  it("11. secrets.json is 0600, and no token or key appears in any file, log or API response", async () => {
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);

    // Everything secret that ever existed in this run.
    const entry = oauthEntry();
    const secret = new Set<string>();
    for (const v of [entry?.tokens?.access_token, entry?.tokens?.refresh_token, entry?.client?.client_secret]) if (v) secret.add(v);
    for (const req of mock!.tokenRequests) {
      for (const k of ["refresh_token", "code", "code_verifier", "client_secret"]) if (req[k]) secret.add(req[k]!);
    }
    for (const h of mock!.mcpAuth) if (h?.startsWith("Bearer ")) secret.add(h.slice(7));
    for (const s of strings(readSecrets())) if (/^(at|rt|cs)_/.test(s)) secret.add(s);
    expect(secret.size).toBeGreaterThan(3);

    const leaks: string[] = [];
    const scan = (where: string, text: string) => {
      for (const s of secret) if (s.length >= 8 && text.includes(s)) leaks.push(`${where} contains ${s.slice(0, 6)}...`);
    };
    for (const file of walk(home)) {
      if (resolve(file) === resolve(secretsFile)) continue;
      if (file.includes(".hmcp/secrets.json")) continue; // its lock/temp siblings
      scan(file, readFileSync(file).toString("latin1"));
    }
    for (const b of bodies) scan(`response to ${b.path}`, b.text);
    scan("console stdout/stderr", consoleOut);
    scan("gateway stderr", gatewayStderr);

    const scanned = walk(home).map((f) => f.slice(home.length));
    expect(scanned.some((f) => f.endsWith("gateway.yaml"))).toBe(true);
    expect(scanned.some((f) => f.endsWith("policy.yaml"))).toBe(true);
    // Attach leaves `.hmcp-adopt-backup.json` beside the app's config; adopt leaves `.hmcp-backup` files.
    expect(scanned.some((f) => /\.hmcp-(adopt-)?backup/.test(f))).toBe(true);
    expect(scanned.some((f) => f.endsWith("approvals.sqlite"))).toBe(true);
    expect(scanned.some((f) => /audit/.test(f))).toBe(true);
    expect(leaks).toEqual([]);
  });
});
