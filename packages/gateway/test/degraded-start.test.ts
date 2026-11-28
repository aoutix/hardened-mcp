import { afterEach, describe, expect, it } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import {
  FakeLiveSink,
  FakeSecrets,
  LIVE_UPSTREAM,
  connectAgent,
  openPolicy,
  stdioUpstream,
  tempDir,
  waitFor
} from "./fixtures/live-harness.js";

/**
 * One broken server used to take every other server's tools with it: startup
 * was all-or-nothing, so an expired key in one place meant an AI app with no
 * tools at all. Now the good servers are served, the broken one is reported
 * with a reason the console can put into words, and it is retried.
 */
let dir: string;
let gateway: Gateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function build(upstreams: unknown[], options: { strict?: boolean; sink?: FakeLiveSink } = {}): Gateway {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "degraded",
      policy: { version: 1 },
      connect_timeout_ms: 5000,
      ...(options.strict ? { startup: "strict" } : {}),
      upstreams
    }),
    policy: parsePolicy(openPolicy(dir)),
    cwd: dir,
    secrets: new FakeSecrets(),
    liveState: options.sink ?? null,
    retry: { baseMs: 150, maxMs: 600 },
    heartbeatMs: 100
  });
  return gateway;
}

describe("degraded startup", () => {
  it("serves the good server, reports the broken one with a code, and retries it", async () => {
    dir = tempDir("degraded");
    const later = join(dir, "later.mjs");
    const lines: string[] = [];
    const g = build([stdioUpstream("good"), stdioUpstream("broken", later)]);
    await g.connectUpstreamsDegraded((l) => lines.push(l));

    const agent = await connectAgent(g);
    expect(await agent.toolNames()).toEqual(["good__crash", "good__ping", "good__whoami"]);

    /*
     * Its retry starts 150 ms after the failure, so under load the first look
     * can land while it is already "connecting" again. Wait, with a deadline,
     * for a look at it failed, rather than assuming the timing.
     */
    let broken = g.upstreamStates().find((u) => u.name === "broken")!;
    await waitFor(
      () => (broken = g.upstreamStates().find((u) => u.name === "broken")!).state === "failed",
      5000,
      "the broken server reported as failed"
    );
    expect(broken.state).toBe("failed");
    expect(broken.problem?.code).toBe("exited");
    expect(broken.problem?.detail?.stderrTail?.join("\n")).toMatch(/Cannot find module/);
    expect(broken.next_retry_at).toBeDefined();
    // A plain line per failed server, for an AI app's log.
    expect(lines.some((l) => l.includes(`server "broken" is not working (exited)`))).toBe(true);

    // It keeps being retried, with the attempts counted.
    await waitFor(() => (g.upstreamStates().find((u) => u.name === "broken")?.attempts ?? 0) >= 2, 5000, "a retry");

    // The fix arrives; the next retry picks it up and the agent is told.
    writeFileSync(later, `await import(${JSON.stringify(LIVE_UPSTREAM)});\n`);
    await waitFor(() => g.upstreamStates().find((u) => u.name === "broken")?.state === "connected", 8000, "recovery");
    await waitFor(() => agent.changes() > 0, 5000, "tools/list_changed");
    expect(await agent.toolNames()).toContain("broken__ping");
    expect(g.upstreamStates().find((u) => u.name === "broken")).toMatchObject({ attempts: 0, tool_count: 3 });
    await agent.client.close();
  }, 20_000);

  it("a server whose program is not installed is reported as such, not as a crash", async () => {
    dir = tempDir("degraded");
    const g = build([stdioUpstream("good"), { name: "gone", transport: "stdio", command: "uvx", args: ["mcp-server-nope"], env: { PATH: "/nonexistent" } }]);
    await g.connectUpstreamsDegraded(() => undefined);
    const gone = g.upstreamStates().find((u) => u.name === "gone")!;
    expect(gone.problem?.code).toBe("runtime-missing");
    expect(gone.problem?.detail?.runtime).toBe("uvx");
  });

  it("publishes each server's state, and acts on the console's Try again", async () => {
    dir = tempDir("degraded");
    const sink = new FakeLiveSink();
    const g = build([stdioUpstream("good"), stdioUpstream("broken", join(dir, "nope.mjs"))], { sink });
    // A long backoff, so only the request can explain a second attempt.
    (g as unknown as { retryBaseMs: number }).retryBaseMs = 60_000;
    await g.connectUpstreamsDegraded(() => undefined);
    g.announceServing();

    await waitFor(() => sink.rows.length > 0, 2000, "a published row");
    const row = sink.last!;
    expect(row.component).toBe("gateway:degraded");
    expect(row.pid).toBe(process.pid);
    expect(row.refusal).toBeNull();
    expect(row.upstreams.map((u) => [u.name, u.state])).toEqual([
      ["good", "connected"],
      ["broken", "failed"]
    ]);
    expect(row.upstreams[0]!.tool_count).toBe(3);

    sink.retry("gateway:degraded", "broken");
    await waitFor(() => (g.upstreamStates().find((u) => u.name === "broken")?.attempts ?? 0) >= 2, 3000, "the retry");

    await g.close();
    gateway = undefined;
    expect(sink.cleared).toBe(true);
  });

  it("startup: strict keeps all-or-nothing", async () => {
    dir = tempDir("degraded");
    const g = build([stdioUpstream("good"), stdioUpstream("broken", join(dir, "nope.mjs"))], { strict: true });
    await expect(g.start(undefined as never)).rejects.toThrow(/"broken"/);
  });

  it("connectUpstreams stays strict for tools, scan and adopt's probe", async () => {
    dir = tempDir("degraded");
    const g = build([stdioUpstream("good"), stdioUpstream("broken", join(dir, "nope.mjs"))]);
    await expect(g.connectUpstreams()).rejects.toThrow(/"broken"/);
  });
});

describe("a tool switched off while an app is connected (UT5)", () => {
  it("tells the app its tool list changed, and the tool leaves the list", async () => {
    dir = tempDir("degraded");
    const g = build([stdioUpstream("good")]);
    await g.connectUpstreamsDegraded(() => undefined);
    g.announceServing();
    const agent = await connectAgent(g);
    expect(await agent.toolNames()).toContain("good__ping");
    const before = agent.changes();

    const { ApprovalStore, componentScope } = await import("hmcp-core");
    const store = new ApprovalStore(join(dir, "approvals.sqlite"));
    store.scoped(componentScope("gateway:degraded")).disableTool("good__ping", "ada", "not now");
    store.close();

    await waitFor(() => agent.changes() > before, 5000, "tools/list_changed after the switch");
    expect(await agent.toolNames()).not.toContain("good__ping");
    await agent.client.close();
  });
});
