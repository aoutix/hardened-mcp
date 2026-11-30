import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ApprovalStore, parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { FakeSecrets, openPolicy, stdioUpstream, tempDir, waitFor } from "./fixtures/live-harness.js";

/**
 * Claude Desktop starts every configured MCP server twice, so one toolbox runs
 * as two gateway processes, and the tool list in the store is whichever of
 * them published last. When that one exits, the list is one nobody live
 * stands behind, and the console rightly refuses to switch a tool off against
 * it. The process still serving puts its own list back on its next beat.
 */
let dir: string;
let gateway: Gateway | undefined;
const COMPONENT = "gateway:twins";

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function serving(): Promise<Gateway> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "twins",
      policy: { version: 1 },
      connect_timeout_ms: 5000,
      upstreams: [stdioUpstream("notes")]
    }),
    policy: parsePolicy(openPolicy(dir)),
    cwd: dir,
    secrets: new FakeSecrets(),
    heartbeatMs: 100
  });
  await gateway.connectUpstreams();
  gateway.announceServing();
  return gateway;
}

/** Another process of the same toolbox publishing its list over this one's. */
function twinPublishes(pid: number, beating: boolean): void {
  const store = new ApprovalStore(join(dir, "approvals.sqlite"));
  try {
    const tools = store.inventory(COMPONENT).map((r) => ({
      tool: r.tool,
      upstream: r.upstream,
      effect: r.effect,
      effectSource: r.effect_source,
      description: r.description,
      rawDescription: r.raw_description,
      inputSchema: JSON.parse(r.input_schema) as unknown,
      hidden: r.hidden === 1,
      injection: null
    }));
    store.publishInventory(COMPONENT, pid, tools as never);
    if (beating) {
      store.writeLiveState({
        component: COMPONENT,
        pid,
        config_digest: "x",
        applied_at: new Date().toISOString(),
        refusal: null,
        upstreams: [],
        heartbeat_at: new Date().toISOString()
      });
    }
  } finally {
    store.close();
  }
}

function publisher(): number | undefined {
  const store = new ApprovalStore(join(dir, "approvals.sqlite"));
  try {
    return store.inventoryPid(COMPONENT);
  } finally {
    store.close();
  }
}

describe("two processes of one toolbox", () => {
  it("puts its own tool list back when the twin that published last has exited", async () => {
    dir = tempDir("twin-inventory");
    await serving();
    expect(publisher()).toBe(process.pid);

    const gone = spawnSync(process.execPath, ["-e", ""]).pid!;
    twinPublishes(gone, false);
    expect(publisher()).toBe(gone);

    await waitFor(() => publisher() === process.pid, 3000, "the survivor to republish");
  });

  it("leaves a list alone while the twin that published it is still beating", async () => {
    dir = tempDir("twin-inventory");
    await serving();
    const twin = 900_002;
    twinPublishes(twin, true);
    // Several beats of this process, all inside the twin's heartbeat window.
    await new Promise((r) => setTimeout(r, 600));
    expect(publisher()).toBe(twin);
  });
});
