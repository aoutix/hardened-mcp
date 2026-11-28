import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ApprovalStore,
  LATEST_SCHEMA_VERSION,
  LIVE_STATE_STALE_MS,
  liveStateFresh,
  type LiveConfigStateRow
} from "../src/index.js";

let dir: string;
let dbPath: string;
const stores: ApprovalStore[] = [];
const open = () => {
  const s = new ApprovalStore(dbPath);
  stores.push(s);
  return s;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-live-"));
  dbPath = join(dir, "approvals.sqlite");
});
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.parse("2026-11-21T12:00:00.000Z");
const row = (pid: number, beat: number, extra: Partial<LiveConfigStateRow> = {}): LiveConfigStateRow => ({
  component: "gateway:main",
  pid,
  config_digest: "sha256:abc",
  applied_at: new Date(T0).toISOString(),
  refusal: null,
  upstreams: [{ name: "github", state: "connected", since: new Date(T0).toISOString(), attempts: 0, tool_count: 12 }],
  heartbeat_at: new Date(beat).toISOString(),
  ...extra
});

describe("live state", () => {
  it("is created on open without bumping the schema version", () => {
    open().close();
    stores.length = 0;
    const db = new DatabaseSync(dbPath);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (t) => t.name
    );
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    db.close();
    expect(tables).toEqual(expect.arrayContaining(["live_config_state", "live_requests"]));
    expect(version).toBe(LATEST_SCHEMA_VERSION);
  });

  it("upserts one row per process and reads it back whole", () => {
    const store = open();
    store.writeLiveState(row(1, T0));
    store.writeLiveState(
      row(1, T0 + 1000, {
        refusal: "name changed",
        upstreams: [
          {
            name: "github",
            state: "failed",
            since: new Date(T0).toISOString(),
            attempts: 3,
            tool_count: 0,
            problem: { code: "auth-rejected", message: "401", detail: { status: 401 } }
          }
        ]
      })
    );
    store.writeLiveState(row(2, T0 + 500));
    const rows = store.readLiveState("gateway:main", T0 + 2000);
    expect(rows.map((r) => r.pid)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({ refusal: "name changed", upstreams: [{ state: "failed", problem: { code: "auth-rejected" } }] });
    expect(store.readLiveState("gateway:other", T0)).toEqual([]);
  });

  it("drops rows whose process stopped beating", () => {
    const store = open();
    store.writeLiveState(row(1, T0));
    store.writeLiveState(row(2, T0 + LIVE_STATE_STALE_MS));
    const later = T0 + LIVE_STATE_STALE_MS + 1;
    expect(store.readLiveState("gateway:main", later).map((r) => r.pid)).toEqual([2]);
    // And it is gone for good, not just hidden.
    expect(store.readLiveState("gateway:main", T0).map((r) => r.pid)).toEqual([2]);
    expect(liveStateFresh({ heartbeat_at: "not a date" }, T0)).toBe(false);
  });

  it("clears a process's row on shutdown", () => {
    const store = open();
    store.writeLiveState(row(1, T0));
    store.writeLiveState(row(2, T0));
    store.clearLiveState("gateway:main", 1);
    expect(store.readLiveState("gateway:main", T0).map((r) => r.pid)).toEqual([2]);
  });

  it("queues a retry once, and a lone process takes it once", () => {
    const a = open();
    const b = open();
    const first = a.requestLive("gateway:main", "github", "retry");
    const again = a.requestLive("gateway:main", "github", "retry");
    a.requestLive("gateway:main", "notion", "retry");
    a.requestLive("gateway:other", "x", "retry");
    expect(again.id).toBe(first.id);

    const taken = b.takeLiveRequests("gateway:main", 1);
    expect(taken.map((r) => r.upstream)).toEqual(["github", "notion"]);
    expect(b.takeLiveRequests("gateway:main", 1)).toEqual([]);
    expect(a.takeLiveRequests("gateway:other", 1).map((r) => r.upstream)).toEqual(["x"]);
  });

  it("hands a retry to every live process for the toolbox, each once", () => {
    // Two AI apps, two gateways. Whichever polls first must not swallow the
    // request: the server may be connected there and failed in the other.
    const a = open();
    const b = open();
    a.writeLiveState(row(1, T0));
    a.writeLiveState(row(2, T0));
    a.requestLive("gateway:main", "github", "retry", new Date(T0));

    expect(a.takeLiveRequests("gateway:main", 1, T0 + 100).map((r) => r.upstream)).toEqual(["github"]);
    expect(a.takeLiveRequests("gateway:main", 1, T0 + 200)).toEqual([]);
    expect(b.takeLiveRequests("gateway:main", 2, T0 + 300).map((r) => r.upstream)).toEqual(["github"]);
    expect(b.takeLiveRequests("gateway:main", 2, T0 + 400)).toEqual([]);

    // Both acted on it, so it is gone: a third process starting now gets nothing,
    // and a new click queues a fresh request rather than returning the old one.
    expect(a.takeLiveRequests("gateway:main", 3, T0 + 500)).toEqual([]);
    const fresh = a.requestLive("gateway:main", "github", "retry", new Date(T0 + 600));
    expect(b.takeLiveRequests("gateway:main", 2, T0 + 700).map((r) => r.id)).toEqual([fresh.id]);
  });

  it("does not wait on a process that stopped beating", () => {
    const store = open();
    store.writeLiveState(row(1, T0));
    store.writeLiveState(row(2, T0 - LIVE_STATE_STALE_MS * 2));
    store.requestLive("gateway:main", "github", "retry", new Date(T0));
    expect(store.takeLiveRequests("gateway:main", 1, T0 + 100)).toHaveLength(1);
    // pid 2 is dead; pid 1 has acted; the request is finished.
    expect(store.takeLiveRequests("gateway:main", 4, T0 + 200)).toEqual([]);
  });

  it("drops a retry nobody picked up in time", () => {
    const store = open();
    store.requestLive("gateway:main", "github", "retry", new Date(T0));
    expect(store.takeLiveRequests("gateway:main", 1, T0 + 10 * 60_000)).toEqual([]);
    store.writeLiveState(row(1, T0 + 10 * 60_000));
    store.requestLive("gateway:main", "github", "retry", new Date(T0 + 10 * 60_000));
    // A request one live process never takes still expires after a minute.
    expect(store.takeLiveRequests("gateway:main", 2, T0 + 10 * 60_000 + 61_000)).toEqual([]);
  });
});
