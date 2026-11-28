import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApprovalStore, normalizeTenantKey, parsePolicy, readAuditLog } from "hmcp-core";
import { GatewayConfigSchema } from "../src/config.js";
import { Gateway } from "../src/gateway.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");
const VAR = "HMCP_TEST_TENANT_KEY";

/**
 * The kill switch is a row keyed by (component, tenant, tool). The CLI and
 * the console write that row under the *normalised* tenant; the gateway read
 * it under whatever string its environment happened to contain. A trailing
 * newline -- the usual result of `export ORG=$(cat org.txt)` done slightly
 * wrong -- was enough for `exposure off` to report success and change nothing.
 */
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-tenantkey-"));
});
afterEach(() => {
  delete process.env[VAR];
  rmSync(dir, { recursive: true, force: true });
});

function build() {
  const config = GatewayConfigSchema.parse({
    version: 1,
    name: "tenant-key",
    policy: { version: 1 },
    upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
  });
  const policy = parsePolicy({
    version: 1,
    rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
    tenant: { field: "org_id", source: { kind: "env", name: VAR }, inject: [] },
    approvals: { store_path: join(dir, "approvals.sqlite") },
    audit: { path: join(dir, "audit.jsonl") }
  });
  return new Gateway({ config, policy, cwd: dir });
}

describe("a tenant value that is not already in its normal form", () => {
  it("is read under the same key the kill switch is written under", async () => {
    process.env[VAR] = "acme\n";
    const gateway = build();
    await gateway.connectUpstreams();
    const client = new Client({ name: "agent", version: "1" }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.serveOn(b), client.connect(a)]);
    try {
      // What `hmcp-gateway exposure off` does: normalise, then write.
      const store = new ApprovalStore(join(dir, "approvals.sqlite"));
      store
        .scoped({ component: "gateway:tenant-key", tenant: normalizeTenantKey(process.env[VAR]!) })
        .disableTool("notes__get_note", "operator", "incident");
      store.close();

      const result = (await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(/switched off/);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).not.toContain("notes__get_note");

      const refusal = readAuditLog(join(dir, "audit.jsonl")).find((r) => r.rule_id === "exposure.disabled");
      expect(refusal?.tenant).toBe("acme");
    } finally {
      await client.close().catch(() => undefined);
      await gateway.close();
    }
  });

  it("stops the gateway starting when no switch could ever be written for it", () => {
    // The CLI and the console both refuse this value, so a gateway that
    // accepted it would be one whose tools could not be switched off at all.
    process.env[VAR] = "Acme Corp";
    expect(() => build()).toThrow(/tenant identifier/);
  });
});
