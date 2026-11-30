import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parsePolicy, verifyAuditLog } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");
const DOCS = resolve(import.meta.dirname, "./fixtures/resources-upstream.mjs");

/**
 * Each record about a call names the app that made it, as the app named
 * itself in `initialize`. Over HTTP one gateway serves many sessions at
 * once, each with its own `Server` and its own app, so the name has to come
 * from the session the call arrived on and never from another one.
 */
let dir: string;
let gateway: Gateway | undefined;
const clients: Client[] = [];

async function boot(upstream: { name: string; file: string } = { name: "notes", file: UPSTREAM }): Promise<Gateway> {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "client-gateway",
      policy: { version: 1 },
      namespace: true,
      upstreams: [{ name: upstream.name, transport: "stdio", command: process.execPath, args: [upstream.file] }]
    }),
    policy: parsePolicy({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules: [
        { id: "reads", match: "notes__get_*", effect: "read", decision: "allow" },
        { id: "never", match: "notes__delete_*", effect: "destructive", decision: "deny", reason: "no deletes" }
      ],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();
  return gateway;
}

/** A new MCP session on the running gateway, as an app with this name. */
async function session(info: { name: string; version: string }): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = gateway!.newSessionServer();
  await server.connect(serverTransport);
  const client = new Client(info, { capabilities: {} });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

const audit = (): Record<string, unknown>[] =>
  (existsSync(join(dir, "audit.jsonl")) ? readFileSync(join(dir, "audit.jsonl"), "utf8") : "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** Records of calls an app made, as opposed to the gateway's own startup findings. */
const calls = () => audit().filter((r) => r["actor"] === "agent");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-client-info-"));
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  if (gateway) await gateway.close();
  gateway = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("the app named on each call record", () => {
  it("records the name and version the app sent, on allowed, blocked, held and unknown calls", async () => {
    await boot();
    const desktop = await session({ name: "claude-ai", version: "0.12.3" });

    await desktop.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    await desktop.callTool({ name: "notes__delete_note", arguments: { id: "1" } });
    await desktop.callTool({ name: "notes__create_note", arguments: { body: "hi" } });
    await desktop.callTool({ name: "notes__no_such_tool", arguments: {} });

    const records = calls();
    expect(records.map((r) => [r["tool"], r["outcome"]])).toEqual([
      ["notes__get_note", "completed"],
      ["notes__delete_note", "denied"],
      ["notes__create_note", "pending-approval"],
      ["notes__no_such_tool", "denied"]
    ]);
    for (const r of records) expect(r["client"]).toEqual({ name: "claude-ai", version: "0.12.3" });
    // Startup findings, such as the injected text in one upstream tool, are about no call and name no app.
    const startup = audit().filter((r) => r["actor"] !== "agent");
    expect(startup.length).toBeGreaterThan(0);
    for (const r of startup) expect(r).not.toHaveProperty("client");
    expect(verifyAuditLog(join(dir, "audit.jsonl")).ok).toBe(true);
  });

  it("keeps two sessions' apps apart, however their calls interleave", async () => {
    await boot();
    const desktop = await session({ name: "claude-ai", version: "0.12.3" });
    const code = await session({ name: "claude-code", version: "2.0.1" });

    await code.callTool({ name: "notes__get_note", arguments: { id: "code-1" } });
    await desktop.callTool({ name: "notes__get_note", arguments: { id: "desk-1" } });
    await Promise.all([
      code.callTool({ name: "notes__get_note", arguments: { id: "code-2" } }),
      desktop.callTool({ name: "notes__get_note", arguments: { id: "desk-2" } }),
      code.callTool({ name: "notes__delete_note", arguments: { id: "code-3" } })
    ]);

    const records = calls();
    expect(records).toHaveLength(5);
    const sessions = new Map<string, unknown>();
    for (const r of records) {
      const id = String((r["args_redacted"] as { id: string })["id"]);
      expect(r["client"]).toEqual(
        id.startsWith("code") ? { name: "claude-code", version: "2.0.1" } : { name: "claude-ai", version: "0.12.3" }
      );
      // One app per session id, never two.
      const seen = sessions.get(String(r["session"]));
      if (seen) expect(r["client"]).toEqual(seen);
      sessions.set(String(r["session"]), r["client"]);
    }
    expect(sessions.size).toBe(2);
  });

  it("names the app on relayed resource reads and prompts, and on what the result scan finds", async () => {
    await boot({ name: "docs", file: DOCS });
    const desktop = await session({ name: "claude-ai", version: "0.12.3" });

    await desktop.readResource({ uri: "docs://handbook" });
    await desktop.readResource({ uri: "docs://poisoned-body" });
    await desktop.getPrompt({ name: "docs__summarize", arguments: { id: "n1" } });
    await desktop.getPrompt({ name: "docs__poisoned_body", arguments: {} });

    const records = calls();
    expect(records.map((r) => [r["tool"], r["rule_id"]])).toEqual([
      ["docs://handbook", "relay.resource"],
      ["docs://poisoned-body", "HMCP012"],
      ["docs://poisoned-body", "relay.resource"],
      ["docs__summarize", "relay.prompt"],
      ["docs__poisoned_body", "HMCP012"],
      ["docs__poisoned_body", "relay.prompt"]
    ]);
    for (const r of records) expect(r["client"]).toEqual({ name: "claude-ai", version: "0.12.3" });
  });

  it("cleans what the app sent before writing it", async () => {
    await boot();
    const odd = await session({ name: "my\napp‮​", version: "1.0\u0000" });
    await odd.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    expect(calls()[0]!["client"]).toEqual({ name: "myapp", version: "1.0" });
  });

  it("writes no client field for an app that sent no usable name", async () => {
    await boot();
    const blank = await session({ name: "​", version: "1" });
    await blank.callTool({ name: "notes__get_note", arguments: { id: "1" } });
    expect(calls()[0]).not.toHaveProperty("client");
  });
});
