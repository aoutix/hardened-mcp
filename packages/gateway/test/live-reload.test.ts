import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  PromptListChangedNotificationSchema,
  ToolListChangedNotificationSchema
} from "@modelcontextprotocol/sdk/types.js";
import { stringify } from "yaml";
import { Gateway } from "../src/gateway.js";
import { loadGatewayConfig } from "../src/config.js";
import { configTextDigest, diffUpstreams, nonUpstreamChanges, parseConfigText } from "../src/config-source.js";
import {
  FakeLiveSink,
  FakeSecrets,
  MOCK_UPSTREAM,
  openPolicy,
  stdioUpstream,
  tempDir,
  waitFor
} from "./fixtures/live-harness.js";

const RESOURCES_UPSTREAM = join(import.meta.dirname, "fixtures/resources-upstream.mjs");

/**
 * The console's "Save and turn on" writes gateway.yaml while an AI app is
 * already running this gateway. The server has to appear in that app without
 * the app being restarted: the gateway notices, connects it, and sends
 * tools/list_changed. Anything else in the file is refused, whole.
 */
let dir: string;
let gateway: Gateway | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close().catch(() => undefined);
  await gateway?.close();
  gateway = undefined;
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(upstreams: unknown[], extra: Record<string, unknown> = {}): void {
  // Written to a temporary file and renamed, the way the console writes it.
  const path = join(dir, "gateway.yaml");
  writeFileSync(`${path}.tmp`, stringify({ version: 1, name: "live", policy: "./policy.yaml", upstreams, ...extra }));
  renameSync(`${path}.tmp`, path);
}

async function boot(upstreams: unknown[], sink?: FakeLiveSink): Promise<{ changes: () => number; prompts: () => number }> {
  writeFileSync(join(dir, "policy.yaml"), stringify(openPolicy(dir)));
  writeConfig(upstreams);
  const path = join(dir, "gateway.yaml");
  const { config, policy } = loadGatewayConfig(path);
  gateway = new Gateway({
    config,
    policy,
    cwd: dir,
    policyPath: path,
    secrets: new FakeSecrets(),
    liveState: sink ?? null,
    heartbeatMs: 100
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  // `start` is the stdio serve path: degraded connect, then the watchers.
  await gateway.start(a);
  client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: {} });
  let changes = 0;
  let prompts = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    changes += 1;
  });
  client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
    prompts += 1;
  });
  await client.connect(b);
  return { changes: () => changes, prompts: () => prompts };
}

const tools = async () => (await client!.listTools()).tools.map((t) => t.name).sort();

describe("live reload of servers", () => {
  it("adds, changes and removes a server while the agent is connected, and tells it each time", async () => {
    dir = tempDir("reload");
    const sink = new FakeLiveSink();
    const seen = await boot([stdioUpstream("first")], sink);
    expect(await tools()).toEqual(["first__crash", "first__ping", "first__whoami"]);

    // Added.
    writeConfig([stdioUpstream("first"), stdioUpstream("notes", MOCK_UPSTREAM)]);
    await waitFor(() => seen.changes() >= 1, 5000, "tools/list_changed after adding");
    await waitFor(async () => (await tools()).includes("notes__get_note"), 5000, "the new tools");
    const call = await client!.callTool({ name: "notes__get_note", arguments: { id: "n1" } });
    expect(JSON.stringify(call)).toContain("note contents");
    // The published digest follows the file, so the console can tell it was applied.
    const text = readFileSync(join(dir, "gateway.yaml"), "utf8");
    await waitFor(() => sink.last?.config_digest === configTextDigest(text), 3000, "the applied digest");
    expect(sink.last!.upstreams.map((u) => u.name)).toEqual(["first", "notes"]);

    // Changed: the server is reconnected with its new settings.
    const before = seen.changes();
    writeConfig([stdioUpstream("first", undefined, { env: { NOTE_TOKEN: "changed-value-1" } }), stdioUpstream("notes", MOCK_UPSTREAM)]);
    await waitFor(() => seen.changes() > before, 5000, "tools/list_changed after a change");
    await waitFor(async () => {
      const r = await client!.callTool({ name: "first__whoami", arguments: {} });
      return JSON.stringify(r).includes("changed-value-1");
    }, 5000, "the changed server");

    // Removed.
    const beforeRemove = seen.changes();
    writeConfig([stdioUpstream("first", undefined, { env: { NOTE_TOKEN: "changed-value-1" } })]);
    await waitFor(() => seen.changes() > beforeRemove, 5000, "tools/list_changed after removing");
    await waitFor(async () => !(await tools()).some((t) => t.startsWith("notes__")), 5000, "the tools gone");
    expect(gateway!.upstreamStates().map((u) => u.name)).toEqual(["first"]);
  }, 30_000);

  it("refuses a change outside upstreams, and changes nothing", async () => {
    dir = tempDir("reload");
    const sink = new FakeLiveSink();
    await boot([stdioUpstream("first")], sink);
    const appliedDigest = gateway!.liveStateRow().config_digest;

    // A server added in the same edit as a setting that needs a restart: neither is applied.
    writeConfig([stdioUpstream("first"), stdioUpstream("notes", MOCK_UPSTREAM)], { namespace: false });
    await waitFor(() => gateway!.liveStateRow().refusal !== null, 5000, "the refusal");
    const row = gateway!.liveStateRow();
    expect(row.refusal).toMatch(/namespace/);
    expect(row.config_digest).toBe(appliedDigest);
    expect(await tools()).toEqual(["first__crash", "first__ping", "first__whoami"]);
    expect(gateway!.upstreamStates().map((u) => u.name)).toEqual(["first"]);
    await waitFor(() => sink.last?.refusal !== null && sink.last?.refusal !== undefined, 2000, "the published refusal");

    // Putting it right clears the refusal and applies the server change.
    writeConfig([stdioUpstream("first"), stdioUpstream("notes", MOCK_UPSTREAM)]);
    await waitFor(async () => (await tools()).includes("notes__get_note"), 5000, "the server after the fix");
    expect(gateway!.liveStateRow().refusal).toBeNull();
  }, 20_000);

  /*
   * R3 P1: one setting change that needs a restart (a timeout) must not
   * freeze every later "Save and turn on". A server added after it is picked
   * up live, while the refusal for the timeout is still reported.
   */
  it("applies a server added after a refused setting, and keeps reporting the refusal", async () => {
    dir = tempDir("reload");
    const sink = new FakeLiveSink();
    const seen = await boot([stdioUpstream("first")], sink);
    const appliedDigest = gateway!.liveStateRow().config_digest;

    writeConfig([stdioUpstream("first")], { connect_timeout_ms: 5000 });
    await waitFor(() => gateway!.liveStateRow().refusal !== null, 5000, "the refusal");
    expect(gateway!.liveStateRow().refusal).toMatch(/connect_timeout_ms/);

    const before = seen.changes();
    writeConfig([stdioUpstream("first"), stdioUpstream("notes", MOCK_UPSTREAM)], { connect_timeout_ms: 5000 });
    await waitFor(() => seen.changes() > before, 5000, "tools/list_changed after adding");
    await waitFor(async () => (await tools()).includes("notes__get_note"), 5000, "the new tools");
    const row = gateway!.liveStateRow();
    expect(row.refusal).toMatch(/connect_timeout_ms/);
    // The file as a whole is still not in force.
    expect(row.config_digest).toBe(appliedDigest);
    expect(row.upstreams.map((u) => u.name)).toEqual(["first", "notes"]);
  }, 20_000);

  it("an invalid file leaves the running servers alone and says why", async () => {
    dir = tempDir("reload");
    await boot([stdioUpstream("first")]);
    writeFileSync(join(dir, "gateway.yaml"), "version: 1\nupstreams: [ {name: BAD!, transport: stdio} ]\npolicy: x\n");
    await waitFor(() => gateway!.liveStateRow().refusal !== null, 5000, "the refusal");
    expect(gateway!.liveStateRow().refusal).toMatch(/could not be used/);
    expect(await tools()).toEqual(["first__crash", "first__ping", "first__whoami"]);
  }, 15_000);

  it("announces resources and prompts from the start, so a server added later can bring them", async () => {
    dir = tempDir("reload");
    const seen = await boot([stdioUpstream("first")]);
    expect(client!.getServerCapabilities()?.resources?.listChanged).toBe(true);
    expect(client!.getServerCapabilities()?.prompts?.listChanged).toBe(true);
    expect((await client!.listResources()).resources).toEqual([]);

    writeConfig([stdioUpstream("first"), stdioUpstream("docs", RESOURCES_UPSTREAM)]);
    await waitFor(async () => (await client!.listResources()).resources.length > 0, 5000, "the new resources");
    expect((await client!.listResources()).resources.map((r) => r.uri)).toContain("docs://handbook");
    await waitFor(() => seen.prompts() > 0, 3000, "prompts/list_changed");
  }, 15_000);

  it("does not watch when upstream_reload is off", async () => {
    dir = tempDir("reload");
    writeFileSync(join(dir, "policy.yaml"), stringify(openPolicy(dir)));
    writeConfig([stdioUpstream("first")], { upstream_reload: false });
    const path = join(dir, "gateway.yaml");
    const { config, policy } = loadGatewayConfig(path);
    gateway = new Gateway({ config, policy, cwd: dir, policyPath: path, secrets: new FakeSecrets(), liveState: null });
    const [a] = InMemoryTransport.createLinkedPair();
    await gateway.start(a);
    writeConfig([stdioUpstream("first"), stdioUpstream("notes", MOCK_UPSTREAM)], { upstream_reload: false });
    await new Promise((r) => setTimeout(r, 1500));
    expect(gateway.upstreamStates().map((u) => u.name)).toEqual(["first"]);
  }, 10_000);
});

describe("config diffing", () => {
  const base = (extra: Record<string, unknown> = {}, upstreams: unknown[] = [stdioUpstream("a")]) =>
    parseConfigText(stringify({ version: 1, policy: "./p.yaml", upstreams, ...extra }));

  it("names what was added, removed and changed, by server name", () => {
    const from = base({}, [stdioUpstream("a"), stdioUpstream("b")]);
    const to = base({}, [stdioUpstream("a", undefined, { args: ["x"] }), stdioUpstream("c")]);
    expect(diffUpstreams(from, to)).toEqual({ added: ["c"], removed: ["b"], changed: ["a"] });
  });

  it("finds a change outside upstreams, including one that only sets a default explicitly as something else", () => {
    expect(nonUpstreamChanges(base(), base({ connect_timeout_ms: 1000 }))).toEqual(["connect_timeout_ms"]);
    expect(nonUpstreamChanges(base(), base({ connect_timeout_ms: 20000 }))).toEqual([]);
  });
});
