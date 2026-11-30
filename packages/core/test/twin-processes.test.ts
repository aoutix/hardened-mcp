import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalStore, LIVE_STATE_STALE_MS, processExists, RUNTIME_STATE_TTL_MS } from "../src/index.js";

/**
 * Which processes of one component are running, when there are two.
 *
 * Claude Desktop starts every configured MCP server twice, so one toolbox runs
 * as two gateway processes sharing this database. `runtime_state` holds one row
 * per component (the last writer's) and `live_config_state` one per process.
 * `liveProcesses` is the one answer every reader uses, so these simulate the
 * two processes interleaving their writes and one of them going away.
 */

let dir: string;
let store: ApprovalStore;
const C = "gateway:main";
const T0 = Date.parse("2026-11-21T12:00:00.000Z");
const A = 900_001;
const B = 900_002;
/** Every pid exists unless a case says otherwise; only the runtime-only row is asked. */
const everyone = () => true;
const nobody = () => false;

const announce = (pid: number, at: number) =>
  store.recordRuntimeState({ component: C, pid, started_at: at, last_seen: at, policy_digest: "d", policy_path: "/p" });
const beat = (pid: number, at: number) =>
  store.writeLiveState({
    component: C,
    pid,
    config_digest: "x",
    applied_at: new Date(at).toISOString(),
    refusal: null,
    upstreams: [],
    heartbeat_at: new Date(at).toISOString()
  });
const pids = (now: number, exists = everyone) => store.liveProcesses(C, now, exists).map((p) => p.pid);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-twins-core-"));
  store = new ApprovalStore(join(dir, "approvals.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("liveProcesses", () => {
  it("counts both processes, whichever wrote runtime_state or the inventory last", () => {
    announce(A, T0);
    store.publishInventory(C, A, []);
    beat(A, T0);
    announce(B, T0 + 100);
    beat(B, T0 + 100);
    // A reloads its policy and becomes the last writer again.
    announce(A, T0 + 200);
    beat(A, T0 + 2_000);
    beat(B, T0 + 2_100);
    expect(pids(T0 + 2_200).sort()).toEqual([A, B]);
  });

  it("puts the most recently seen process first", () => {
    beat(A, T0);
    beat(B, T0 + 500);
    expect(pids(T0 + 600)).toEqual([B, A]);
    beat(A, T0 + 1_000);
    expect(pids(T0 + 1_100)).toEqual([A, B]);
  });

  it("keeps the live twin when the process that announced last stopped beating", () => {
    announce(B, T0);
    beat(B, T0);
    announce(A, T0 + 100);
    beat(A, T0 + 100);
    // A crashed: no more beats. B carries on.
    for (let t = T0 + 2_000; t <= T0 + 20_000; t += 2_000) {
      beat(B, t);
      store.touchRuntimeState(C, B, t, { policy_digest: "d", policy_path: "/p" });
    }
    expect(pids(T0 + 20_000)).toEqual([B]);
  });

  it("drops a process whose heartbeat row went with a clean shutdown and whose pid has exited", () => {
    announce(A, T0);
    beat(A, T0);
    store.clearLiveState(C, A);
    // Inside the runtime_state window, but the process is gone.
    expect(pids(T0 + 1_000, nobody)).toEqual([]);
  });

  it("still believes a runtime_state row with no heartbeat row while its process exists", () => {
    // A gateway that announces itself without publishing live state.
    announce(A, T0);
    expect(pids(T0 + 1_000, everyone)).toEqual([A]);
    expect(pids(T0 + RUNTIME_STATE_TTL_MS + 1, everyone)).toEqual([]);
  });

  it("trusts a beating row by its heartbeat alone, not by the pid", () => {
    // A gateway in another pid namespace (a container) beats into a shared
    // database; its pid means nothing here, and its heartbeat is the proof.
    beat(A, T0);
    expect(pids(T0 + 1_000, nobody)).toEqual([A]);
  });

  it("finds nothing once both have stopped", () => {
    announce(A, T0);
    beat(A, T0);
    beat(B, T0);
    expect(pids(T0 + LIVE_STATE_STALE_MS + 1)).toEqual([]);
  });

  it("is per component", () => {
    beat(A, T0);
    expect(store.liveProcesses("gateway:other", T0 + 1, everyone)).toEqual([]);
  });
});

describe("liveRuntimeState", () => {
  it("quotes the announced row only while its own process is running", () => {
    announce(A, T0);
    beat(A, T0);
    expect(store.liveRuntimeState(C, T0 + 1, everyone)?.pid).toBe(A);

    // A exits cleanly and B is the twin still running: A's start time and
    // policy describe a process that is gone.
    beat(B, T0);
    store.clearLiveState(C, A);
    expect(store.liveRuntimeState(C, T0 + 1, nobody)).toBeUndefined();
    expect(pids(T0 + 1, nobody)).toEqual([B]);
  });
});

describe("processExists", () => {
  it("is true for this process and false for one that has exited", () => {
    expect(processExists(process.pid)).toBe(true);
    const child = spawnSync(process.execPath, ["-e", ""]);
    expect(processExists(child.pid!)).toBe(false);
  });

  it("is false for a pid that is not a single process", () => {
    // kill(0) and kill(-n) signal a process group, which would always "exist".
    expect(processExists(0)).toBe(false);
    expect(processExists(-1)).toBe(false);
    expect(processExists(Number.NaN)).toBe(false);
  });
});
