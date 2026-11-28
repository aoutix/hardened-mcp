import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/paging-upstream.mjs");

/**
 * An upstream that answers a list call in pages.
 *
 * Every list in the protocol may be paginated, and a server does it once its
 * inventory outgrows one response. A client that reads the first page and
 * stops sees part of the server and no indication that there was more.
 *
 * For a gateway that is worse than a missing feature. A tool it never saw is a
 * tool no rule classified, nothing pinned and no audit record mentions; from
 * the agent's side the tool simply is not there, and the server it is talking
 * to says otherwise. The failure is silent at every layer, which is why it is
 * tested against a server that genuinely paginates rather than a mock of one.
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
      upstreams: [{ name: "paged", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      // A rule for the second page's tool, so a refusal here means the tool
      // was never wrapped rather than that policy declined it.
      rules: [{ id: "paged-reads", match: "paged__*_tool", effect: "read", decision: "allow" }],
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
  dir = mkdtempSync(join(tmpdir(), "hmcp-paging-"));
});
afterEach(async () => {
  await client?.close().catch(() => undefined);
  if (gateway) await gateway.close();
  gateway = undefined;
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("an upstream that answers in pages", () => {
  it("has every one of its tools wrapped, not just the first page", async () => {
    const agent = await boot();
    const names = (await agent.listTools()).tools.map((t) => t.name);

    // Both, under the namespace the gateway applies.
    expect(names.some((n) => n.endsWith("first_tool"))).toBe(true);
    expect(names.some((n) => n.endsWith("second_tool"))).toBe(true);
  });

  it("serves a tool that was on the second page", async () => {
    const agent = await boot();
    const names = (await agent.listTools()).tools.map((t) => t.name);
    const second = names.find((n) => n.endsWith("second_tool"));
    expect(second, "the second page's tool was never wrapped").toBeDefined();

    const result = (await agent.callTool({ name: second as string, arguments: { id: "1" } })) as {
      content: { type: string; text: string }[];
    };
    expect(result.content[0]?.text).toContain("called second_tool");
  });

  it("relays every resource and every template", async () => {
    const agent = await boot();
    const uris = (await agent.listResources()).resources.map((r) => r.uri);
    expect(uris).toContain("docs://first");
    expect(uris).toContain("docs://second");

    const templates = (await agent.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate);
    expect(templates.length).toBe(2);
  });

  it("relays every prompt", async () => {
    const agent = await boot();
    const names = (await agent.listPrompts()).prompts.map((p) => p.name);
    expect(names.some((n) => n.endsWith("first_prompt"))).toBe(true);
    expect(names.some((n) => n.endsWith("second_prompt"))).toBe(true);
  });
});
