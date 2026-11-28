import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { SecretStore, type SecretEntry, type SecretSummary } from "hmcp-core";
import { buildRoutes } from "../../src/api.js";
import { createConsoleServer } from "../../src/http.js";
import { closeStores } from "../../src/model/server.js";

/**
 * A console on a free port with a session, in its own HOME, for the
 * onboarding API tests (workstream E). Every response body is kept, so a test
 * can assert at the end that no secret value ever went to the browser.
 */
export interface Harness {
  root: string;
  home: string;
  registryPath: string;
  port: number;
  bodies: string[];
  api(path: string, method?: string, body?: unknown): Promise<{ status: number; json: any }>;
  close(): Promise<void>;
}

export async function startHarness(prefix: string): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), `hmcp-${prefix}-`));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const saved = {
    HOME: process.env["HOME"],
    USERPROFILE: process.env["USERPROFILE"],
    HMCP_SECRETS_FILE: process.env["HMCP_SECRETS_FILE"]
  };
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env["HMCP_SECRETS_FILE"] = join(home, ".hmcp", "secrets.json");
  const registryPath = join(root, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [] }));
  const uiDir = join(root, "ui");
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");
  const token = "test-token-onboarding-abcdefghijkl";

  const make = (p: number) => createConsoleServer({ routes: buildRoutes({ registryPath }), token, uiDir, port: p, actor: "tester" });
  let server: Server = make(0);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  server.close();
  server = make(port);
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ token })
  });
  const setCookie = res.headers.getSetCookie();
  const cookies = setCookie.map((c) => c.split(";")[0]).join("; ");
  const csrf = setCookie.find((c) => c.startsWith("hmcp_csrf="))!.split(";")[0]!.split("=")[1]!;

  const bodies: string[] = [];
  return {
    root,
    home,
    registryPath,
    port,
    bodies,
    async api(path, method = "GET", body) {
      const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
      if (method !== "GET") {
        headers["Content-Type"] = "application/json";
        headers["X-HMCP-CSRF"] = csrf;
      }
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await r.text();
      bodies.push(text);
      return { status: r.status, json: text ? JSON.parse(text) : null };
    },
    async close() {
      closeStores();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

/**
 * FAKE for workstream A's SecretStore bodies, installed only while the phase-0
 * stub still throws "not implemented". A plain JSON file at 0600, no lock --
 * enough for the console's routes to be exercised end to end. Once A's store
 * is merged, `installSecretStoreFake` does nothing and the real one runs.
 */
export function installSecretStoreFake(): () => void {
  try {
    new SecretStore(join(tmpdir(), "hmcp-probe-does-not-exist.json")).list();
    return () => {};
  } catch (err) {
    if (!String((err as Error).message).includes("not implemented")) return () => {};
  }
  const proto = SecretStore.prototype as unknown as Record<string, unknown>;
  const saved = Object.fromEntries(["list", "get", "resolve", "set", "delete", "update", "stamp"].map((k) => [k, proto[k]]));
  const read = (path: string): Record<string, SecretEntry> =>
    existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")).secrets as Record<string, SecretEntry>) : {};
  const write = (path: string, secrets: Record<string, SecretEntry>) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, secrets }), { mode: 0o600 });
  };
  Object.assign(proto, {
    list(this: SecretStore): SecretSummary[] {
      return Object.entries(read(this.path)).map(([name, e]) => ({
        name,
        kind: e.kind,
        ...(e.label ? { label: e.label } : {}),
        ...(e.kind === "oauth" ? { status: e.status, server_url: e.server_url } : {}),
        updated_at: e.updated_at
      }));
    },
    get(this: SecretStore, name: string) {
      return read(this.path)[name];
    },
    resolve(this: SecretStore, ref: { secret: string; prefix?: string }) {
      const e = read(this.path)[ref.secret];
      if (!e) throw new Error(`the locked key "${ref.secret}" is not in the locked-keys file`);
      return (ref.prefix ?? "") + (e.kind === "value" ? e.value : e.tokens?.access_token ?? "");
    },
    set(this: SecretStore, name: string, entry: SecretEntry) {
      const all = read(this.path);
      all[name] = entry;
      write(this.path, all);
    },
    delete(this: SecretStore, name: string) {
      const all = read(this.path);
      const had = name in all;
      delete all[name];
      write(this.path, all);
      return had;
    },
    update(this: SecretStore, name: string, fn: (c: SecretEntry | undefined) => SecretEntry | undefined) {
      const all = read(this.path);
      const next = fn(all[name]);
      if (next) all[name] = next;
      else delete all[name];
      write(this.path, all);
      return next;
    },
    stamp() {
      return null;
    }
  });
  return () => Object.assign(proto, saved);
}
