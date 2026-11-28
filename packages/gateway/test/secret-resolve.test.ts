import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { FakeLiveSink, FakeSecrets, connectAgent, openPolicy, stdioUpstream, tempDir, textOf, waitFor } from "./fixtures/live-harness.js";

/**
 * gateway.yaml holds `{ secret: name }`, never the key. The gateway resolves
 * it from the locked-keys file when it starts the server -- and the key must
 * not come back out anywhere: not in the gateway's log of the server's
 * stderr, not in a problem report.
 */
let dir: string;
let gateway: Gateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function build(secrets: FakeSecrets, lines: string[], sink: FakeLiveSink | null = null): Gateway {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "secrets",
      policy: { version: 1 },
      upstreams: [stdioUpstream("notes", undefined, { env: { NOTE_TOKEN: { secret: "notes_key" } } })]
    }),
    policy: parsePolicy(openPolicy(dir)),
    cwd: dir,
    secrets,
    liveState: sink,
    heartbeatMs: 50,
    onUpstreamStderr: (_name, line) => lines.push(line)
  });
  return gateway;
}

describe("locked keys at connect time", () => {
  it("resolves a reference into the server's environment, and keeps it out of the log", async () => {
    dir = tempDir("secret");
    const secrets = new FakeSecrets();
    secrets.put("notes_key", "ghp_s3cret_value");
    const lines: string[] = [];
    const g = build(secrets, lines);
    await g.connectUpstreams();
    const agent = await connectAgent(g);

    const result = await agent.client.callTool({ name: "notes__whoami", arguments: {} });
    expect(textOf(result)).toBe("ghp_s3cret_value");

    await waitFor(() => lines.some((l) => l.startsWith("starting with token")), 2000, "the stderr line");
    expect(lines.join("\n")).not.toContain("ghp_s3cret_value");
    expect(lines).toContain("starting with token [redacted]");
    // Nor in the audit log, where the call was recorded.
    expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).not.toContain("ghp_s3cret_value");
    await agent.client.close();
  });

  it("a missing key is secret-missing, names the key, and is retried once the key is saved", async () => {
    dir = tempDir("secret");
    const secrets = new FakeSecrets();
    const sink = new FakeLiveSink();
    const g = build(secrets, [], sink);
    await g.connectUpstreamsDegraded(() => undefined);
    const state = g.upstreamStates()[0]!;
    expect(state.state).toBe("failed");
    expect(state.problem).toMatchObject({ code: "secret-missing", detail: { secret: "notes_key" } });
    // No timer: waiting is for the file to change, not for time to pass.
    expect(state.next_retry_at).toBeUndefined();

    g.announceServing();
    await new Promise((r) => setTimeout(r, 300));
    expect(g.upstreamStates()[0]!.attempts).toBe(1);

    secrets.put("notes_key", "now-it-is-here");
    await waitFor(() => g.upstreamStates()[0]!.state === "connected", 5000, "the retry after saving the key");
  });

  it("strict startup still throws on a missing key", async () => {
    dir = tempDir("secret");
    await expect(build(new FakeSecrets(), []).connectUpstreams()).rejects.toThrow(/notes_key/);
  });
});
