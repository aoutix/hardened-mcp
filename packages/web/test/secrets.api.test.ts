import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SecretStore, writeRegistry } from "hmcp-core";
import { installSecretStoreFake, startHarness, type Harness } from "./fixtures/onboarding-harness.js";

/**
 * The locked-keys manager: names only, in and out. The SecretStore fake for
 * workstream A's store is in fixtures/onboarding-harness.ts and steps aside
 * once the real one is merged.
 */

const VALUE = "sk-live-secret-value-for-the-manager-test";
let h: Harness;
let restore: () => void;

beforeAll(async () => {
  restore = installSecretStoreFake();
  h = await startHarness("secrets");
  // A toolbox that uses one key, so "used by" and the delete refusal have something to find.
  const dir = join(h.root, "gw");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "policy.yaml"), "version: 1\nname: gw\n");
  writeFileSync(
    join(dir, "gateway.yaml"),
    [
      "version: 1",
      "name: gw",
      "policy: ./policy.yaml",
      "upstreams:",
      "  - name: github",
      "    transport: stdio",
      "    command: npx",
      "    env:",
      "      GITHUB_TOKEN: { secret: github_key }",
      ""
    ].join("\n")
  );
  writeRegistry(
    { version: 1, servers: [{ id: "gw", kind: "gateway", label: "gw", config_path: join(dir, "gateway.yaml"), added_at: new Date().toISOString() }] },
    h.registryPath
  );
});
afterAll(async () => {
  await h.close();
  restore();
});

describe("locked keys", () => {
  it("lists nothing at first, with where the file lives", async () => {
    const r = await h.api("/api/v1/secrets");
    expect(r.status).toBe(200);
    expect(r.json.secrets).toEqual([]);
    expect(r.json.path).toBe(join(h.home, ".hmcp", "secrets.json"));
  });

  it("saves a key under a name made from its label, and shows only the name", async () => {
    const r = await h.api("/api/v1/secrets", "POST", { label: "GitHub key", value: VALUE });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ name: "github_key" });
    const list = await h.api("/api/v1/secrets");
    expect(list.json.secrets).toHaveLength(1);
    expect(list.json.secrets[0]).toMatchObject({ name: "github_key", kind: "value", label: "GitHub key" });
    expect(list.json.secrets[0].usedBy).toEqual([{ gatewayId: "gw", upstream: "github" }]);
  });

  it("refuses a name that is taken, and picks a free one from a label", async () => {
    expect((await h.api("/api/v1/secrets", "POST", { name: "github_key", label: "x", value: "v" })).status).toBe(409);
    const r = await h.api("/api/v1/secrets", "POST", { label: "GitHub key", value: "another" });
    expect(r.json.name).toBe("github_key_2");
  });

  it("changes a value", async () => {
    const r = await h.api("/api/v1/secrets/github_key_2", "PUT", { value: "changed-value" });
    expect(r.status).toBe(200);
    expect(new SecretStore().resolve({ secret: "github_key_2" })).toBe("changed-value");
    expect((await h.api("/api/v1/secrets/nope", "PUT", { value: "x" })).status).toBe(404);
  });

  it("will not delete a key a server uses, and says which", async () => {
    const r = await h.api("/api/v1/secrets/github_key", "DELETE");
    expect(r.status).toBe(409);
    expect(r.json.error.message).toMatch(/"github" in gw/);
    expect(new SecretStore().has("github_key")).toBe(true);
  });

  it("deletes one nothing uses", async () => {
    const r = await h.api("/api/v1/secrets/github_key_2", "DELETE");
    expect(r.status).toBe(200);
    expect(new SecretStore().has("github_key_2")).toBe(false);
    expect((await h.api("/api/v1/secrets/github_key_2", "DELETE")).status).toBe(404);
  });

  it("refuses a bad name", async () => {
    expect((await h.api("/api/v1/secrets", "POST", { name: "Bad Name", label: "x", value: "v" })).status).toBe(422);
  });

  it("never sent a value back", () => {
    for (const body of h.bodies) {
      expect(body).not.toContain(VALUE);
      expect(body).not.toContain("changed-value");
    }
  });
});
