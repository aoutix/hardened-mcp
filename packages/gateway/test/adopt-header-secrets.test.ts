import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { SecretStore } from "hmcp-core";
import { adoptApply, adoptRevert } from "../src/adopt-cli.js";
import { startMockHttpUpstream, type MockHttpUpstream } from "./fixtures/mock-http-upstream.js";

/**
 * UT5: a remote server's API key header was written in plain text into the
 * generated gateway.yaml, under a header comment saying the file is safe to
 * commit. Now the key goes to the locked keys and gateway.yaml names it.
 */
let root: string;
let home: string;
let project: string;
let mock: MockHttpUpstream;
const KEY = "linear-live-key-123";
const saved = process.env.HMCP_SECRETS_FILE;

beforeAll(async () => {
  mock = await startMockHttpUpstream();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  delete process.env.HMCP_SECRETS_FILE;
  root = mkdtempSync(join(tmpdir(), "hmcp-adopt-hdr-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(project, ".cursor"), { recursive: true });
});
afterEach(() => {
  if (saved !== undefined) process.env.HMCP_SECRETS_FILE = saved;
  rmSync(root, { recursive: true, force: true });
});

describe("adopting a remote server with a key in a header", () => {
  it("keeps the key in the locked keys and out of gateway.yaml, from Cursor's own url-only shape", async () => {
    writeFileSync(
      join(project, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { issues: { url: mock.url, headers: { "x-api-key": KEY, Authorization: `Bearer ${KEY}-2` } } } })
    );
    const result = await adoptApply({
      cwd: project,
      home,
      scope: "cursor-project",
      registry: join(root, "servers.json"),
      local: true,
      allowLocalHttp: true
    });
    const yamlText = readFileSync(result.applied!.configPath, "utf8");
    expect(yamlText).not.toContain(KEY);
    expect(yamlText).toMatch(/no\s+# secret is written here/);
    const config = parseYaml(yamlText) as { upstreams: { name: string; headers: Record<string, unknown> }[] };
    const issues = config.upstreams.find((u) => u.name === "issues")!;
    expect(issues.headers["x-api-key"]).toEqual({ secret: "issues.x_api_key" });
    expect(issues.headers["Authorization"]).toEqual({ secret: "issues.authorization", prefix: "Bearer " });

    const secretsFile = join(home, ".hmcp", "secrets.json");
    const store = new SecretStore(secretsFile);
    expect(store.get("issues.x_api_key")).toMatchObject({ kind: "value", value: KEY });
    expect(store.get("issues.authorization")).toMatchObject({ kind: "value", value: `${KEY}-2` });

    // The app's entry points the gateway at that same file.
    const entry = JSON.parse(readFileSync(join(project, ".cursor", "mcp.json"), "utf8")).mcpServers.hmcp;
    expect(entry.env.HMCP_SECRETS_FILE).toBe(secretsFile);

    // Undo puts the app's file back, and says the keys stay in the locked keys (R2 N7).
    const undone = await adoptRevert({ cwd: project, home, scope: "cursor-project", registry: join(root, "servers.json"), purge: true });
    expect(undone.keysKept).toEqual(["issues.authorization", "issues.x_api_key"]);
  });
});

describe("a project's toolbox folder (UT5)", () => {
  it("is kept out of git, and its app entry doesn't name the usual locked-keys file", async () => {
    writeFileSync(join(project, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { issues: { url: mock.url, headers: { "x-api-key": KEY } } } }));
    // The app runs with this home folder, so its locked keys are the usual ones (never the real home: HOME is the temp one).
    const realHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await adoptApply({ cwd: project, home, scope: "cursor-project", registry: join(root, "servers.json"), local: true, allowLocalHttp: true });
    } finally {
      process.env.HOME = realHome;
    }
    expect(readFileSync(join(project, ".hmcp", ".gitignore"), "utf8")).toMatch(/^\*$/m);
    const entry = JSON.parse(readFileSync(join(project, ".cursor", "mcp.json"), "utf8")).mcpServers.hmcp;
    expect(entry.env?.HMCP_SECRETS_FILE).toBeUndefined();
    expect(new SecretStore(join(home, ".hmcp", "secrets.json")).get("issues.x_api_key")).toMatchObject({ value: KEY });
  });
});
