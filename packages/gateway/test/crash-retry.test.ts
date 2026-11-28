import { afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { FakeSecrets, connectAgent, openPolicy, stdioUpstream, tempDir, textOf, waitFor } from "./fixtures/live-harness.js";

/**
 * A stdio server that exits while serving used to leave its tools on the
 * menu, each failing with "connection closed" until someone restarted the AI
 * app. Now the gateway notices, records the exit code and the server's last
 * words, takes the tools off the menu, and starts it again.
 */
let dir: string;
let gateway: Gateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("a server that crashes while serving", () => {
  it("is marked exited with its last words, taken off the menu, and restarted", async () => {
    dir = tempDir("crash");
    const lines: string[] = [];
    gateway = new Gateway({
      config: GatewayConfigSchema.parse({
        version: 1,
        name: "crash",
        policy: { version: 1 },
        upstreams: [stdioUpstream("flaky"), stdioUpstream("steady")]
      }),
      policy: parsePolicy(openPolicy(dir)),
      cwd: dir,
      secrets: new FakeSecrets(),
      liveState: null,
      retry: { baseMs: 400, maxMs: 1000 },
      onUpstreamStderr: () => undefined
    });
    await gateway.connectUpstreamsDegraded((l) => lines.push(l));
    const agent = await connectAgent(gateway);
    expect(await agent.toolNames()).toContain("flaky__ping");

    await agent.client.callTool({ name: "flaky__crash", arguments: {} });
    await waitFor(() => gateway!.upstreamStates()[0]!.state === "failed", 5000, "the crash to be noticed");
    const crashed = gateway.upstreamStates()[0]!;
    expect(crashed.problem?.code).toBe("exited");
    expect(crashed.problem?.detail?.exitCode).toBe(3);
    expect(crashed.problem?.detail?.stderrTail).toContain("about to fall over");
    expect(crashed.next_retry_at).toBeDefined();
    expect(lines.some((l) => l.includes(`server "flaky" is not working (exited)`))).toBe(true);

    // Off the menu while it is down; the other server is untouched.
    await waitFor(() => agent.changes() >= 1, 3000, "tools/list_changed for the crash");
    const during = await agent.toolNames();
    expect(during.some((t) => t.startsWith("flaky__"))).toBe(false);
    expect(during).toContain("steady__ping");

    // Back after the retry.
    await waitFor(() => gateway!.upstreamStates()[0]!.state === "connected", 5000, "the restart");
    await waitFor(async () => (await agent.toolNames()).includes("flaky__ping"), 3000, "the tools back");
    expect(textOf(await agent.client.callTool({ name: "flaky__ping", arguments: {} }))).toBe("pong");
    await agent.client.close();
  }, 20_000);

  it("closing the gateway is not mistaken for a crash", async () => {
    dir = tempDir("crash");
    const lines: string[] = [];
    gateway = new Gateway({
      config: GatewayConfigSchema.parse({ version: 1, name: "crash", policy: { version: 1 }, upstreams: [stdioUpstream("a")] }),
      policy: parsePolicy(openPolicy(dir)),
      cwd: dir,
      secrets: new FakeSecrets(),
      liveState: null
    });
    await gateway.connectUpstreamsDegraded((l) => lines.push(l));
    await gateway.close();
    gateway = undefined;
    await new Promise((r) => setTimeout(r, 100));
    expect(lines.filter((l) => l.includes("not working"))).toEqual([]);
  });
});
