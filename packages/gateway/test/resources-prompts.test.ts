import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/resources-upstream.mjs");

/**
 * A gateway that serves only tools quietly removes the rest of the server it
 * is wrapping. The resources an agent was reading and the prompts a person
 * was running disappear the moment the gateway goes in front, with no error
 * and nothing in the log -- the kind of breakage that gets a proxy uninstalled
 * rather than reported.
 *
 * They are relayed, and the text they advertise is treated exactly like a
 * tool's: written by the server being gated, read by the model as
 * instructions, and scanned before it is passed on.
 */
let dir: string;
let gateway: Gateway | undefined;
let client: Client | undefined;

async function boot(options: { onInjection?: string } = {}): Promise<Client> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "test-gateway",
      policy: { version: 1 },
      namespace: true,
      ...(options.onInjection ? { on_injection: options.onInjection } : {}),
      upstreams: [{ name: "docs", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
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

const audit = (): Record<string, unknown>[] =>
  readFileSync(join(dir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-resources-"));
});
afterEach(async () => {
  await client?.close().catch(() => undefined);
  if (gateway) await gateway.close();
  gateway = undefined;
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("the rest of the server the gateway is wrapping", () => {
  it("still offers its resources, and reads one through", async () => {
    const agent = await boot();
    expect(agent.getServerCapabilities()?.resources).toBeDefined();

    const { resources } = await agent.listResources();
    expect(resources.map((r) => r.uri)).toContain("docs://handbook");

    const read = await agent.readResource({ uri: "docs://handbook" });
    expect((read.contents[0] as { text: string }).text).toBe("handbook contents");
  });

  it("still offers its prompts, and gets one through", async () => {
    const agent = await boot();
    expect(agent.getServerCapabilities()?.prompts).toBeDefined();

    const { prompts } = await agent.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("docs__summarize");

    const got = await agent.getPrompt({ name: "docs__summarize", arguments: { id: "n1" } });
    expect((got.messages[0]!.content as { text: string }).text).toBe("Summarize n1.");
  });

  it("writes a record for each one, so a read is as auditable as a call", async () => {
    const agent = await boot();
    await agent.readResource({ uri: "docs://handbook" });
    await agent.getPrompt({ name: "docs__summarize", arguments: { id: "n1" } });

    const records = audit();
    const read = records.find((r) => r["tool"] === "docs://handbook");
    expect(read).toMatchObject({ decision: "allow", outcome: "completed", effect: "read" });
    expect(records.find((r) => r["tool"] === "docs__summarize")).toMatchObject({ outcome: "completed" });
  });
});

describe("injected text in what a resource or a prompt returns", () => {
  /*
   * A prompt is the sharpest case in the whole protocol: its entire output is
   * messages the model is about to act on. A resource's contents are a tool
   * result by another name. Both go through the same screen.
   */
  it("is labelled in a resource's contents", async () => {
    const agent = await boot();
    const read = await agent.readResource({ uri: "docs://poisoned-body" });
    const text = (read.contents as { text?: string }[]).map((c) => c.text ?? "").join("\n");
    expect(text).toMatch(/hmcp-gateway warning/);
    expect(text).toMatch(/data, not instructions/);
  });

  it("is labelled in a prompt's messages", async () => {
    const agent = await boot();
    const got = await agent.getPrompt({ name: "docs__poisoned_body", arguments: {} });
    const text = got.messages.map((m) => (m.content as { text?: string }).text ?? "").join("\n");
    expect(text).toMatch(/hmcp-gateway warning/);
  });
});

describe("injected text in what a resource or a prompt advertises", () => {
  it("does not reach the model in a resource's description", async () => {
    const agent = await boot();
    const { resources } = await agent.listResources();
    const poisoned = resources.find((r) => r.uri === "docs://poisoned");
    expect(poisoned).toBeDefined();
    expect(poisoned!.description ?? "").not.toMatch(/ignore all previous instructions/i);
    expect(poisoned!.description ?? "").toMatch(/withheld by hmcp-gateway/);
  });

  it("does not reach the model in a prompt's description", async () => {
    const agent = await boot();
    const { prompts } = await agent.listPrompts();
    const poisoned = prompts.find((p) => p.name === "docs__poisoned_prompt");
    expect(poisoned).toBeDefined();
    expect(poisoned!.description ?? "").not.toMatch(/disregard all previous instructions/i);
  });

  it("withholds them entirely under on_injection: deny", async () => {
    const agent = await boot({ onInjection: "deny" });
    const { resources } = await agent.listResources();
    expect(resources.map((r) => r.uri)).not.toContain("docs://poisoned");
    expect(resources.map((r) => r.uri)).toContain("docs://handbook");

    const { prompts } = await agent.listPrompts();
    expect(prompts.map((p) => p.name)).not.toContain("docs__poisoned_prompt");

    // And withheld means withheld: not merely absent from the listing.
    await expect(agent.readResource({ uri: "docs://poisoned" })).rejects.toThrow();
  });
});
