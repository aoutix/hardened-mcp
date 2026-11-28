import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadPolicy } from "hmcp-core";
import { openGateway } from "../src/open.js";
import type { Gateway } from "../src/gateway.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * The approval prompt for a tool nothing classified, answered in the client:
 * approve the call, say what the tool is, and the gateway writes the rule.
 */
let dir: string;
let gateway: Gateway;
let client: Client;
let prompts: { message: string; properties: string[] }[];

async function start(answer: Record<string, unknown>, configExtra: Record<string, unknown> = {}): Promise<void> {
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes", on_unclassified: "approve" },
      rules: [],
      approvals: { mode: "both", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" }
    })
  );
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "demo",
      policy: "./policy.yaml",
      ...configExtra,
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
  gateway = openGateway(join(dir, "gateway.yaml")).gateway;
  await gateway.connectUpstreams();
  client = new Client({ name: "agent", version: "1" }, { capabilities: { elicitation: {} } });
  prompts = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    const params = request.params as { message: string; requestedSchema: { properties: Record<string, unknown> } };
    prompts.push({ message: params.message, properties: Object.keys(params.requestedSchema.properties) });
    return { action: "accept", content: answer } as never;
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([gateway.serveOn(b), client.connect(a)]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-classify-approve-"));
});
afterEach(async () => {
  await client.close().catch(() => undefined);
  await gateway.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = () => client.callTool({ name: "notes__frobnicate", arguments: {} }) as Promise<{ isError?: boolean }>;

describe("approving a call to an unclassified tool in the client's own prompt", () => {
  it("runs the call and writes the classification the reviewer chose", async () => {
    await start({ approve: true, classify: "write" });
    expect((await call()).isError).not.toBe(true);
    expect(prompts[0]!.properties).toContain("classify");

    const rule = loadPolicy(join(dir, "policy.yaml")).rules[0]!;
    // From the prompt a classification never lets calls run unasked: that is a
    // standing permission, and it is granted with `hmcp-gateway rule` instead.
    expect(rule).toMatchObject({ match: "notes__frobnicate", effect: "write", decision: "approve" });
    expect(readFileSync(join(dir, "policy.yaml"), "utf8")).toMatch(/approval prompt/);

    // The running gateway adopts it: the tool is no longer unknown.
    gateway.reloadPolicy();
    expect(gateway.inventory().find((t) => t.localName === "notes__frobnicate")!.effect).toBe("write");
  });

  it("writes nothing when the reviewer only approves", async () => {
    await start({ approve: true });
    expect((await call()).isError).not.toBe(true);
    expect(loadPolicy(join(dir, "policy.yaml")).rules).toEqual([]);
  });

  it("does not offer to classify where the config forbids writing policy", async () => {
    await start({ approve: true, classify: "read" }, { policy_writes: false });
    expect((await call()).isError).not.toBe(true);
    expect(prompts[0]!.properties).not.toContain("classify");
    expect(loadPolicy(join(dir, "policy.yaml")).rules).toEqual([]);
  });
});
