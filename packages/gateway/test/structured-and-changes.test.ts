import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/structured-upstream.mjs");

/**
 * Two more things a gateway can quietly take away.
 *
 * A tool's output schema is half its contract: with it the model knows what
 * comes back and a client can validate it. Dropping it is not a refusal
 * anyone sees -- the tool still works, slightly worse, for as long as the
 * gateway is in front.
 *
 * And a tool list is not fixed. An upstream that gains a tool says so, and a
 * gateway that does not pass that on serves a list that is quietly wrong
 * until someone restarts it.
 */
let dir: string;
let gateway: Gateway | undefined;
let client: Client | undefined;

async function boot(): Promise<Client> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "test-gateway",
      policy: { version: 1 },
      namespace: true,
      upstreams: [{ name: "w", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      rules: [
        { id: "reads", match: "w__get_*", effect: "read", decision: "allow" },
        { id: "adder", match: "w__add_tool", effect: "read", decision: "allow" }
      ],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = gateway.newSessionServer();
  await server.connect(serverTransport);
  client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  return client;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-structured-"));
});
afterEach(async () => {
  await client?.close().catch(() => undefined);
  if (gateway) await gateway.close();
  gateway = undefined;
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("a tool's output schema", () => {
  it("reaches the model exactly as the upstream wrote it", async () => {
    const agent = await boot();
    const { tools } = await agent.listTools();
    const weather = tools.find((t) => t.name === "w__get_weather");
    expect(weather?.outputSchema).toMatchObject({
      type: "object",
      properties: { tempC: { type: "number" }, summary: { type: "string" } }
    });
  });

  it("and so does the structured result of calling it", async () => {
    const agent = await boot();
    const result = await agent.callTool({ name: "w__get_weather", arguments: { city: "London" } });
    expect((result as { structuredContent?: unknown }).structuredContent).toMatchObject({ tempC: 11 });
  });
});

describe("an upstream that gains a tool", () => {
  it("is passed on, so the list the model holds stops being wrong", async () => {
    const agent = await boot();
    const changed: number[] = [];
    agent.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed.push(Date.now());
    });

    expect((await agent.listTools()).tools.map((t) => t.name)).not.toContain("w__get_forecast");
    await agent.callTool({ name: "w__add_tool", arguments: {} });

    // The upstream's notification arrives out of band; give it a moment.
    for (let i = 0; i < 50 && changed.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(changed.length).toBeGreaterThan(0);

    const after = (await agent.listTools()).tools.map((t) => t.name);
    expect(after).toContain("w__get_forecast");
  });

  it("classifies the new tool like any other, rather than trusting it in", async () => {
    const agent = await boot();
    await agent.callTool({ name: "w__add_tool", arguments: {} });
    for (let i = 0; i < 50; i++) {
      if ((await agent.listTools()).tools.some((t) => t.name === "w__get_forecast")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const forecast = (await agent.listTools()).tools.find((t) => t.name === "w__get_forecast");
    // `w__get_*` is a read by policy, so it arrives classified, not refused.
    expect(forecast?.annotations?.readOnlyHint).toBe(true);
  });
});
