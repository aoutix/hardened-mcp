import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { ApprovalStore } from "hmcp-core";
import { buildRoutes } from "../src/api.js";
import { createConsoleServer } from "../src/http.js";
import { closeStores } from "../src/model/server.js";
import { tool, writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";

/**
 * One toolbox, two gateway processes.
 *
 * Claude Desktop starts every configured MCP server twice, so one component
 * runs as two processes sharing one approvals database. `runtime_state` keeps
 * one row per component (the last writer's), while each process beats its own
 * `live_config_state` row. These pin down that the console judges "running"
 * the same way everywhere, from every live process rather than only the last
 * writer, and that a process that has exited is never reported as running.
 */

const TOKEN = "twin-processes-test-token-0123456789";

let dir: string;
let fixture: GatewayFixture;
let server: Server;
let port: number;
let cookies = "";
let csrf = "";

const SURFACE = [
  tool("list_invoices", { effect: "read" }),
  tool("create_invoice", { effect: "write" })
];

/** Heartbeat-trusted pids: they only ever appear in rows, never as real processes. */
const A = 900_001;
const B = 900_002;

/** The pid of a process that has certainly exited: one we started and waited for. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid!;
}

function withStore<T>(fn: (store: ApprovalStore) => T): T {
  const store = new ApprovalStore(fixture.storePath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** A process announcing which policy it parsed: on start, and on every policy reload. */
const announce = (pid: number, lastSeen = Date.now()) =>
  withStore((s) =>
    s.recordRuntimeState({
      component: fixture.component,
      pid,
      started_at: lastSeen,
      last_seen: lastSeen,
      policy_digest: "d",
      policy_path: fixture.configPath
    })
  );

/** A process's heartbeat row, as `publishLiveState` writes it. */
const beat = (pid: number, at = Date.now()) =>
  withStore((s) =>
    s.writeLiveState({
      component: fixture.component,
      pid,
      config_digest: "x",
      applied_at: new Date(at).toISOString(),
      refusal: null,
      upstreams: [],
      heartbeat_at: new Date(at).toISOString()
    })
  );

const publish = (pid: number) => withStore((s) => s.publishInventory(fixture.component, pid, SURFACE));

/** A clean shutdown: `close()` drops the heartbeat row but leaves `runtime_state` as it was. */
const exitCleanly = (pid: number) => withStore((s) => s.clearLiveState(fixture.component, pid));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-twins-"));
  fixture = writeGatewayFixture(join(dir, "gw"), { id: "srv", mode: "approve-writes" });
  const registryPath = join(dir, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [fixture.entry] }));

  const make = (p: number) =>
    createConsoleServer({ routes: buildRoutes({ registryPath }), token: TOKEN, uiDir: join(dir, "ui"), port: p, actor: "reviewer" });
  server = make(0);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  server.close();
  server = make(port);
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ token: TOKEN })
  });
  const setCookie = res.headers.getSetCookie();
  cookies = setCookie.map((c) => c.split(";")[0]).join("; ");
  csrf = setCookie.find((c) => c.startsWith("hmcp_csrf="))!.split(";")[0]!.split("=")[1]!;
});

afterAll(async () => {
  closeStores();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  // Every case starts from a store no process has written to.
  withStore(() => undefined);
  const db = new DatabaseSync(fixture.storePath);
  try {
    for (const table of ["runtime_state", "live_config_state", "tool_inventory", "tool_exposure"]) db.exec(`DELETE FROM ${table}`);
  } finally {
    db.close();
  }
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}`, Cookie: cookies };
  if (init.method && init.method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrf;
  }
  return fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
}

async function listed(): Promise<{ surfaceLive: boolean; toolCount: number | null }> {
  const servers = (await (await api("/api/v1/servers")).json()) as Array<{ id: string; surfaceLive: boolean; toolCount: number | null }>;
  return servers.find((s) => s.id === "srv")!;
}

const switchOff = (name: string) =>
  api(`/api/v1/servers/srv/tools/${name}/exposure`, { method: "PUT", body: JSON.stringify({ disabled: true, reason: "twins" }) });

async function status(): Promise<{ running: boolean; pid: number | null }> {
  return (await (await api("/api/v1/servers/srv/status")).json()) as { running: boolean; pid: number | null };
}

async function live(): Promise<{ running: boolean }> {
  return (await (await api("/api/v1/servers/srv/live")).json()) as { running: boolean };
}

describe("two processes of one toolbox", () => {
  it("keeps the tool list live when one published it and the other announced last", async () => {
    // A starts and publishes; B starts; A reloads its policy and announces
    // last; B republishes its tools. Both are still beating.
    announce(A);
    publish(A);
    beat(A);
    announce(B);
    beat(B);
    announce(A);
    publish(B);
    beat(A);
    beat(B);

    const row = await listed();
    expect(row.surfaceLive).toBe(true);
    expect(row.toolCount).toBe(SURFACE.length);
    expect((await switchOff("create_invoice")).status).toBe(200);
  });

  it("stays live while the publisher beats, though the process that announced last has exited", async () => {
    const gone = exitedPid();
    announce(B);
    publish(B);
    beat(B);
    // The last writer of runtime_state, now gone: its row is still inside the
    // staleness window, and its heartbeat row went with its clean shutdown.
    announce(gone);
    beat(gone);
    exitCleanly(gone);

    expect((await listed()).surfaceLive).toBe(true);
    expect((await switchOff("create_invoice")).status).toBe(200);

    const s = await status();
    expect(s.running).toBe(true);
    expect(s.pid).toBe(B);
    expect((await live()).running).toBe(true);
  });

  it("is not live once every process has stopped beating, and the switch is refused", async () => {
    const old = Date.now() - 60_000;
    announce(A, old);
    publish(A);
    beat(A, old);
    beat(B, old);

    expect((await listed()).surfaceLive).toBe(false);
    expect((await switchOff("create_invoice")).status).toBe(422);
    expect((await status()).running).toBe(false);
    expect((await live()).running).toBe(false);
  });

  it("is not live when the only beating process did not publish the list", async () => {
    // The safety rule still holds: a list nobody live stands behind is not
    // confirmed by a twin that is beating beside it.
    announce(B);
    beat(B);
    publish(A);

    expect((await listed()).surfaceLive).toBe(false);
    expect((await switchOff("create_invoice")).status).toBe(422);
  });
});

/** What every other page says about whether the toolbox is running. */
async function pages() {
  const list = (await (await api("/api/v1/servers")).json()) as Array<{ id: string; running: boolean }>;
  const protection = (await (await api("/api/v1/servers/srv/protection")).json()) as {
    runtime: { running: boolean; startedAt: number | null; policyApplied: boolean | null };
  };
  const changes = (await (await api("/api/v1/servers/srv/tool-changes")).json()) as { live: boolean };
  const policy = (await (await api("/api/v1/servers/srv/policy")).json()) as { runningDigest: string | null };
  return {
    listed: list.find((s) => s.id === "srv")!.running,
    runtime: protection.runtime,
    changesLive: changes.live,
    runningDigest: policy.runningDigest
  };
}

describe("every page that says running", () => {
  it("says not running when the last process to announce has exited and no twin is left", async () => {
    const gone = exitedPid();
    announce(gone);
    publish(gone);
    beat(gone);
    exitCleanly(gone);

    const p = await pages();
    expect(p.listed).toBe(false);
    expect(p.runtime).toMatchObject({ running: false, startedAt: null, policyApplied: null });
    expect(p.changesLive).toBe(false);
    expect(p.runningDigest).toBeNull();
  });

  it("says running while a twin is, without quoting the stopped process's start or policy", async () => {
    const gone = exitedPid();
    announce(B);
    beat(B);
    publish(B);
    announce(gone);
    exitCleanly(gone);

    const p = await pages();
    expect(p.listed).toBe(true);
    expect(p.runtime).toMatchObject({ running: true, startedAt: null, policyApplied: null });
    expect(p.changesLive).toBe(true);
    // The digest on record is the stopped process's, not what the twin loaded.
    expect(p.runningDigest).toBeNull();
  });

  it("quotes the announcing process when it is the one running", async () => {
    const at = Date.now();
    announce(A, at);
    beat(A, at);
    publish(A);

    const p = await pages();
    expect(p.listed).toBe(true);
    expect(p.runtime).toMatchObject({ running: true, startedAt: at, policyApplied: false });
    expect(p.changesLive).toBe(true);
    expect(p.runningDigest).toBe("d");
  });
});

describe("status and live", () => {
  it("agree that a process which has exited is not running", async () => {
    // The observed case: the process exited cleanly a moment ago, so its
    // heartbeat row is gone but its runtime_state row is still fresh.
    const gone = exitedPid();
    announce(gone);
    publish(gone);
    beat(gone);
    exitCleanly(gone);

    const s = await status();
    const l = await live();
    expect(l.running).toBe(false);
    expect(s.running).toBe(l.running);
    expect((await listed()).surfaceLive).toBe(false);
  });

  it("agree that a beating process is running", async () => {
    announce(A);
    publish(A);
    beat(A);
    const s = await status();
    expect(s).toMatchObject({ running: true, pid: A });
    expect((await live()).running).toBe(true);
  });
});
