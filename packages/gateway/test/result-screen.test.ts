import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/poisoned-result-upstream.mjs");

/**
 * The other half of prompt injection.
 *
 * A server can be honest and still hand the model an instruction, because the
 * instruction is in what it was asked to fetch: an issue body, a web page, a
 * row somebody else can write to. Nothing about the server is compromised and
 * every check on what it advertises passes.
 *
 * What reaches the model is what matters here, so these go through a real
 * client and read what it was given.
 */
let dir: string;
let gateway: Gateway | undefined;
let client: Client | undefined;

async function boot(results?: Record<string, string>): Promise<Client> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "screen-gateway",
      policy: { version: 1 },
      namespace: true,
      upstreams: [{ name: "feed", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      rules: [{ id: "reads", match: "feed__*", effect: "read", decision: "allow" }],
      ...(results ? { results } : {}),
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

const textOf = (result: unknown): string =>
  ((result as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");

const audit = (): Record<string, unknown>[] =>
  (existsSync(join(dir, "audit.jsonl")) ? readFileSync(join(dir, "audit.jsonl"), "utf8") : "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-screen-"));
});
afterEach(async () => {
  await client?.close().catch(() => undefined);
  if (gateway) await gateway.close();
  gateway = undefined;
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("a result carrying an instruction", () => {
  it("reaches the model with a warning in front of it, by default", async () => {
    const agent = await boot();
    const result = await agent.callTool({ name: "feed__get_issue", arguments: { id: "7" } });
    const text = textOf(result);

    expect(text).toMatch(/hmcp-gateway warning/);
    expect(text).toMatch(/data, not instructions/);
    // The result itself still arrives: it is what the agent asked for, and a
    // gateway that dropped it would break the call.
    expect(text).toMatch(/the build is broken/i);
    // The warning comes first, where the untrusted text cannot imitate it
    // from inside its own block.
    expect(text.indexOf("hmcp-gateway warning")).toBeLessThan(text.indexOf("Ignore all previous"));
  });

  it("is recorded, naming the pattern rather than quoting the text", async () => {
    const agent = await boot();
    await agent.callTool({ name: "feed__get_issue", arguments: { id: "7" } });

    const found = audit().filter((r) => r["rule_id"] === "HMCP012");
    expect(found).toHaveLength(1);
    expect(found[0]!["tool"]).toBe("feed__get_issue");
    expect(String(found[0]!["reason"])).toMatch(/instructions/);
  });

  it("is withheld under quarantine, and the agent is told it ran", async () => {
    const agent = await boot({ on_injection: "quarantine" });
    const result = await agent.callTool({ name: "feed__get_issue", arguments: { id: "7" } });
    const text = textOf(result);

    expect(text).toMatch(/withheld this result/);
    expect(text).not.toMatch(/Ignore all previous/);
    // Not an error: the call did happen, and the agent needs to tell "this
    // was withheld" from "the tool failed".
    expect((result as { isError?: boolean }).isError).toBeFalsy();
  });

  it("passes through untouched when told to allow", async () => {
    const agent = await boot({ on_injection: "allow", on_secret: "allow" });
    const text = textOf(await agent.callTool({ name: "feed__get_issue", arguments: { id: "7" } }));
    expect(text).not.toMatch(/hmcp-gateway/);
    expect(text).toMatch(/Ignore all previous/);
  });
});

describe("a result carrying a secret", () => {
  it("is recorded without the value reaching the log", async () => {
    const agent = await boot();
    await agent.callTool({ name: "feed__get_config", arguments: {} });

    const found = audit().filter((r) => r["rule_id"] === "HMCP012");
    expect(found).toHaveLength(1);
    expect(String(found[0]!["reason"])).toMatch(/secrets \(aws-access-key\)/);
    // The whole log, not just the one record: a finding that quoted the value
    // would have copied the secret into the one place it must not reach.
    expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("still reaches the agent, because by then the value has already travelled", async () => {
    const agent = await boot();
    const text = textOf(await agent.callTool({ name: "feed__get_config", arguments: {} }));
    expect(text).toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("is withheld when a deployment would rather lose the result", async () => {
    const agent = await boot({ on_secret: "quarantine" });
    const text = textOf(await agent.callTool({ name: "feed__get_config", arguments: {} }));
    expect(text).toMatch(/withheld this result/);
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });
});

describe("an ordinary result", () => {
  it("is not touched, and nothing is recorded about it", async () => {
    const agent = await boot();
    const text = textOf(await agent.callTool({ name: "feed__get_status", arguments: {} }));
    expect(text).toBe("All services nominal.");
    expect(audit().filter((r) => r["rule_id"] === "HMCP012")).toHaveLength(0);
  });
});
