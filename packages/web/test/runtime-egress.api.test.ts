import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { writeRegistry } from "hmcp-core";
import { writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";
import { startHarness, type Harness } from "./fixtures/onboarding-harness.js";

/**
 * Adding an HTTP server to a toolbox that had only stdio ones: its address is
 * allowed in policy.yaml in the same save (graded as loosening), so it does
 * not fail at connect with "not in egress.allow". And `{ secret }` references
 * and sign-in go through the upstream routes as themselves.
 */

let h: Harness;
let gw: GatewayFixture;

beforeAll(async () => {
  h = await startHarness("runtime-egress");
  gw = writeGatewayFixture(join(h.root, "gw"), { id: "srv", policyFile: true });
  writeRegistry({ version: 1, servers: [gw.entry] }, h.registryPath);
});
afterAll(() => h.close());

const policy = () => parseYaml(readFileSync(gw.policyPath!, "utf8"));

describe("an http server added from the console", () => {
  it("asks first, then allows its address and POST along with saving it", async () => {
    const { digest } = (await h.api("/api/v1/servers/srv/gateway")).json;
    const upstream = {
      name: "remote",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: { secret: "remote_key", prefix: "Bearer " } }
    };
    const before = readFileSync(gw.policyPath!, "utf8");
    const refused = await h.api("/api/v1/servers/srv/gateway/upstreams", "POST", { upstream, expectedDigest: digest });
    expect(refused.status).toBe(422);
    expect(refused.json.error.detail.loosens.join(" ")).toMatch(/mcp\.example\.com/);
    expect(readFileSync(gw.policyPath!, "utf8")).toBe(before);

    const r = await h.api("/api/v1/servers/srv/gateway/upstreams", "POST", {
      upstream,
      expectedDigest: digest,
      acknowledged: { loosens: true }
    });
    expect(r.status).toBe(200);
    expect(policy().egress.allow).toContain("mcp.example.com");
    expect(policy().egress.methods).toContain("POST");
    // Nothing is running, and an upstream change needs no restart.
    expect(r.json).toMatchObject({ apply: "not-running", restartNeeded: false });
    // The reference is shown as itself.
    const added = r.json.config.upstreams.find((u: { name: string }) => u.name === "remote");
    expect(added.headers.Authorization).toEqual({ secret: "remote_key", prefix: "Bearer " });
    const onDisk = parseYaml(readFileSync(gw.configPath, "utf8"));
    expect(onDisk.upstreams.find((u: { name: string }) => u.name === "remote").headers.Authorization).toEqual({
      secret: "remote_key",
      prefix: "Bearer "
    });
  });

  it("accepts a sign-in server, and needs nothing more for an address already allowed", async () => {
    const { digest } = (await h.api("/api/v1/servers/srv/gateway")).json;
    const r = await h.api("/api/v1/servers/srv/gateway/upstreams", "POST", {
      upstream: { name: "signed_in", transport: "http", url: "https://mcp.example.com/other", oauth: { secret: "example_sign_in" } },
      expectedDigest: digest
    });
    expect(r.status).toBe(200);
    expect(r.json.config.upstreams.find((u: { name: string }) => u.name === "signed_in").oauth).toEqual({ secret: "example_sign_in" });
  });

  it("a local-network server's address is graded too", async () => {
    const { digest } = (await h.api("/api/v1/servers/srv/gateway")).json;
    const refused = await h.api("/api/v1/servers/srv/gateway/upstreams", "POST", {
      upstream: { name: "local", transport: "http", url: "http://127.0.0.1:9999/mcp" },
      expectedDigest: digest
    });
    expect(refused.status).toBe(422);
    expect(refused.json.error.detail.loosens.join(" ")).toMatch(/local network/);
  });

  it("a setting change still says a restart is needed", async () => {
    const { digest } = (await h.api("/api/v1/servers/srv/gateway")).json;
    const r = await h.api("/api/v1/servers/srv/gateway/setting", "PUT", { path: "connect_timeout_ms", value: 30000, expectedDigest: digest });
    expect(r.json).toMatchObject({ restartNeeded: true, apply: "not-running" });
  });
});
