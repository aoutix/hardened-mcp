import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRoutes } from "../src/api.js";
import { closeStores } from "../src/model/server.js";
import { writeGatewayFixture } from "./fixtures/gateway.js";

/**
 * The console is where an operator goes to see what their gateway is doing,
 * so it has to be told when the answer is "recording, not enforcing". The
 * page-level banner is drawn from this field.
 */
let dir: string;
let servers: Array<{ id: string; enforcement?: string }>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-observe-api-"));
  const observing = writeGatewayFixture(join(dir, "a"), {
    id: "watching",
    name: "watching",
    audit: true,
    policyLines: ["enforcement: observe"]
  });
  const enforcing = writeGatewayFixture(join(dir, "b"), { id: "guarding", name: "guarding", audit: true });
  const registryPath = join(dir, "servers.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, servers: [observing.entry, enforcing.entry] }));

  const list = buildRoutes({ registryPath }).find(
    (r) => r.method === "GET" && r.pattern.join("/") === "api/v1/servers"
  )!;
  servers = (await list.handler({
    method: "GET",
    path: "/api/v1/servers",
    params: {},
    query: new URLSearchParams(),
    body: undefined,
    actor: "reviewer"
  })) as typeof servers;
});

afterAll(() => {
  closeStores();
  rmSync(dir, { recursive: true, force: true });
});

describe("the console's list of servers", () => {
  it("says which gateways are only observing", () => {
    expect(servers.find((s) => s.id === "watching")?.enforcement).toBe("observe");
    expect(servers.find((s) => s.id === "guarding")?.enforcement).toBe("enforce");
  });
});
