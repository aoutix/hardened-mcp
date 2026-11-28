import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPrivateFile,
  FileExposed,
  resolveSecretRecord,
  SecretMissing,
  SecretsFileBroken,
  SecretsFileExposed,
  SecretStore,
  withFileLock,
  type SecretEntry,
  type SecretOAuthEntry
} from "../src/index.js";

const posix = process.platform !== "win32";
const INCREMENT = fileURLToPath(new URL("./fixtures/secrets-increment.mjs", import.meta.url));

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-secrets-"));
  path = join(dir, "nested", "secrets.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const now = "2026-11-21T00:00:00.000Z";
const value = (v: string): SecretEntry => ({ kind: "value", value: v, created_at: now, updated_at: now });
const oauth = (tokens?: SecretOAuthEntry["tokens"]): SecretOAuthEntry => ({
  kind: "oauth",
  created_at: now,
  updated_at: now,
  server_url: "https://mcp.example.com/mcp",
  authorization_server: "https://auth.example.com",
  metadata: {
    issuer: "https://auth.example.com",
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token"
  },
  client: { client_id: "cid", client_secret: "client-secret-zzz", redirect_uris: ["http://127.0.0.1:1/oauth/callback"] },
  status: tokens ? "signed-in" : "needs-sign-in",
  ...(tokens ? { tokens } : {})
});

describe("the locked-keys file", () => {
  it("is empty when missing, and nothing is created by reading", () => {
    const store = new SecretStore(path);
    expect(store.list()).toEqual([]);
    expect(store.get("x")).toBeUndefined();
    expect(store.stamp()).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  it.runIf(posix)("is created at 0600, in a 0700 folder", () => {
    const store = new SecretStore(path);
    store.set("github_token", value("ghp_secret"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    expect(store.resolve({ secret: "github_token" })).toBe("ghp_secret");
  });

  it.runIf(posix)("is refused when group or world can read it", () => {
    const store = new SecretStore(path);
    store.set("k", value("v"));
    chmodSync(path, 0o644);
    expect(() => store.get("k")).toThrow(SecretsFileExposed);
    expect(() => store.list()).toThrow(/chmod 600/);
    // And a write is refused too, rather than quietly fixing and carrying on.
    expect(() => store.set("k2", value("v"))).toThrow(SecretsFileExposed);
  });

  it("skips the mode check on Windows, where modes say nothing about who can read", () => {
    const store = new SecretStore(path);
    store.set("k", value("v"));
    chmodSync(path, 0o644);
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      expect(store.resolve({ secret: "k" })).toBe("v");
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  it("writes atomically: no temp files left, the inode replaced", () => {
    const store = new SecretStore(path);
    store.set("a", value("1"));
    const before = store.stamp()!;
    store.set("b", value("2"));
    const after = store.stamp()!;
    expect(after.ino).not.toBe(before.ino);
    expect(readdirSync(join(dir, "nested")).sort()).toEqual(["secrets.json"]);
    expect(JSON.parse(readFileSync(path, "utf8")).secrets.a.value).toBe("1");
  });

  it("resolves a prefix, and an oauth entry to its access token", () => {
    const store = new SecretStore(path);
    store.set("pat", value("abc"));
    store.set("notion", oauth({ access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1" }));
    store.set("linear", oauth());
    expect(store.resolve({ secret: "pat", prefix: "Bearer " })).toBe("Bearer abc");
    expect(store.resolve({ secret: "notion", prefix: "Bearer " })).toBe("Bearer at-1");
    expect(() => store.resolve({ secret: "linear" })).toThrow(SecretMissing);
    expect(() => store.resolve({ secret: "nope" })).toThrow(SecretMissing);
    expect(resolveSecretRecord({ A: "lit", B: { secret: "pat" } }, store)).toEqual({ A: "lit", B: "abc" });
  });

  it("lists names and status, never values, tokens or client secrets", () => {
    const store = new SecretStore(path);
    store.set("pat", { ...value("ghp_value_123"), label: "GitHub" });
    store.set("notion", oauth({ access_token: "at-xyz", token_type: "Bearer", refresh_token: "rt-xyz", expires_at: 42 }));
    const listed = store.list();
    expect(listed.map((s) => s.name)).toEqual(["notion", "pat"]);
    expect(listed[0]).toMatchObject({ kind: "oauth", status: "signed-in", expires_at: 42, server_url: "https://mcp.example.com/mcp" });
    const text = JSON.stringify(listed);
    for (const leak of ["ghp_value_123", "at-xyz", "rt-xyz", "client-secret-zzz", "cid"]) expect(text).not.toContain(leak);
  });

  it("deletes, and update can create, change and remove", () => {
    const store = new SecretStore(path);
    expect(store.delete("x")).toBe(false);
    store.update("x", () => value("1"));
    expect(store.update("x", (cur) => (cur?.kind === "value" ? value(cur.value + "2") : cur))).toMatchObject({ value: "12" });
    store.update("x", () => undefined);
    expect(store.has("x")).toBe(false);
    store.set("y", value("1"));
    expect(store.delete("y")).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it("refuses a bad name or entry without echoing the value", () => {
    const store = new SecretStore(path);
    expect(() => store.set("Bad Name", value("v"))).toThrow(/name/);
    expect(() => store.set("ok", { kind: "value", value: 5 } as never)).toThrow(/not valid/);
    try {
      store.set("ok", { kind: "value", value: "sekrit-value" } as never);
    } catch (err) {
      expect((err as Error).message).not.toContain("sekrit-value");
    }
  });

  it("names the path of a broken file and never quotes its contents", () => {
    const flat = join(dir, "secrets.json");
    writeFileSync(flat, '{"version":1,"secrets":{"k":{"kind":"value","value":"ghp_leaky', { mode: 0o600 });
    const store = new SecretStore(flat);
    let message = "";
    try {
      store.list();
    } catch (err) {
      expect(err).toBeInstanceOf(SecretsFileBroken);
      message = (err as Error).message;
    }
    expect(message).toContain(flat);
    expect(message).not.toContain("ghp_leaky");

    writeFileSync(flat, JSON.stringify({ version: 2, secrets: {} }), { mode: 0o600 });
    expect(() => store.list()).toThrow(/version/);
    writeFileSync(flat, JSON.stringify({ version: 1, secrets: { __proto__x: value("v") } }), { mode: 0o600 });
    expect(() => store.list()).toThrow(SecretsFileBroken);
  });

  it("loses no write when two processes update at once", async () => {
    const run = () =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [INCREMENT, path, "50"], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err}`))));
      });
    await Promise.all([run(), run()]);
    const entry = new SecretStore(path).get("counter");
    expect(entry).toMatchObject({ kind: "value", value: "100" });
    expect(existsSync(`${path}.lock`)).toBe(false);
  }, 30_000);
});

describe("file locks and private files", () => {
  it("reclaims a lock left by a dead process", () => {
    const target = join(dir, "f");
    writeFileSync(`${target}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${target}.lock`, old, old);
    expect(withFileLock(target, () => 7, { timeoutMs: 200 })).toBe(7);
  });

  it("times out on a live lock and says which file", () => {
    const target = join(dir, "g");
    writeFileSync(`${target}.lock`, "");
    expect(() => withFileLock(target, () => 1, { timeoutMs: 50, what: "the thing" })).toThrow(/the thing/);
  });

  it("checks modes except on win32", () => {
    const f = join(dir, "token");
    writeFileSync(f, "x", { mode: 0o644 });
    chmodSync(f, 0o644);
    expect(() => assertPrivateFile(f, { platform: "linux" })).toThrow(FileExposed);
    expect(() => assertPrivateFile(f, { platform: "win32" })).not.toThrow();
    expect(() => assertPrivateFile(f, { platform: "darwin", error: () => new Error("custom") })).toThrow("custom");
    chmodSync(f, 0o600);
    expect(() => assertPrivateFile(f, { platform: "linux" })).not.toThrow();
  });
});
