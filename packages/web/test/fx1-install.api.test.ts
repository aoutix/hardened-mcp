import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { SecretStore, readRegistry, writeRegistry } from "hmcp-core";
import type { DraftServer, FieldValues, ProbeOutcome, ProbeUpstreamOptions, Upstream } from "hmcp-gateway";
import { writeGatewayFixture, type GatewayFixture } from "./fixtures/gateway.js";
import { installSecretStoreFake, startHarness, type Harness } from "./fixtures/onboarding-harness.js";
import { clearProbes } from "../src/model/probe.js";

/**
 * Save and turn on, for the cases the review found: a plain-http server, a
 * toolbox whose policy the console may not loosen, what the summary claims,
 * and keys left behind when saving fails partway.
 *
 * Test it runs a fake probe here (whatever the hook says), so the cases are
 * about what install writes, not about reaching a real server.
 */

const state: {
  probeHook: (spec: Upstream, options: ProbeUpstreamOptions) => Promise<ProbeOutcome>;
  lastPolicy: ProbeUpstreamOptions["policy"] | null;
} = { probeHook: async () => ok([]), lastPolicy: null };

function ok(tools: string[], name = "x"): ProbeOutcome {
  return {
    ok: true,
    tools: tools.map((t) => ({ name: t, exposedName: `${name}__${t}`, description: "", effect: "unknown" as const, verdict: "ask" as const })),
    resources: 0,
    prompts: 0,
    findings: [],
    elapsedMs: 1
  };
}

vi.mock("hmcp-gateway", async (importOriginal) => {
  const real = await importOriginal<typeof import("hmcp-gateway")>();
  return {
    ...real,
    probeUpstream: async (spec: Upstream, options: ProbeUpstreamOptions) => {
      state.lastPolicy = options.policy;
      return state.probeHook(spec, options);
    }
  };
});

let h: Harness;
let restoreSecrets: () => void;

beforeAll(async () => {
  restoreSecrets = installSecretStoreFake();
  h = await startHarness("fx1-install");
});
afterAll(async () => {
  await h.close();
  restoreSecrets();
});
beforeEach(() => {
  state.probeHook = async () => ok([]);
  state.lastPolicy = null;
  clearProbes();
});

const mainDir = () => join(h.home, ".hmcp", "gateways", "main");
const policyPath = () => join(mainDir(), "policy.yaml");
const gatewayPath = () => join(mainDir(), "gateway.yaml");

function httpDraft(name: string, url: string): DraftServer {
  return {
    source: { kind: "manual" },
    name,
    displayName: name,
    launch: { transport: "http", url },
    fields: [],
    guide: [],
    requires: [],
    warnings: []
  };
}

async function testServer(draft: DraftServer, values: FieldValues = {}, gatewayId?: string) {
  return h.api("/api/v1/test-server", "POST", { draft, values, ...(gatewayId ? { gatewayId } : {}) });
}

async function expected(id = "main") {
  const view = (await h.api(`/api/v1/servers/${id}/gateway`)).json;
  const policyView = (await h.api(`/api/v1/servers/${id}/policy/file`)).json;
  return { gateway: view.digest as string, policy: policyView.digest as string };
}

async function install(probeId: string, ack: boolean, withExpected = true, id = "main") {
  return h.api(`/api/v1/servers/${id}/gateway/install`, "POST", {
    probeId,
    ...(withExpected ? { expected: await expected(id) } : {}),
    ...(ack ? { acknowledged: { loosens: true } } : {})
  });
}

/** A registered toolbox with its own policy.yaml, beside "main". */
function addFixture(id: string, extraGatewayLines: string[] = [], more: Parameters<typeof writeGatewayFixture>[1] = {}): GatewayFixture {
  const gw = writeGatewayFixture(join(h.root, id), { id, name: id, policyFile: true, ...more });
  if (extraGatewayLines.length > 0) {
    const text = readFileSync(gw.configPath, "utf8").replace("version: 1\n", `version: 1\n${extraGatewayLines.join("\n")}\n`);
    writeFileSync(gw.configPath, text);
  }
  const reg = readRegistry(h.registryPath);
  writeRegistry({ ...reg, servers: [...reg.servers, gw.entry] }, h.registryPath);
  return gw;
}

describe("a plain http:// server on a public host", () => {
  it("is saved with plain http allowed, as Test it ran it, and says so first", async () => {
    const tested = await testServer(httpDraft("plain", "http://mcp.example.com/mcp"));
    expect(tested.status).toBe(200);
    expect(tested.json.outcome.ok).toBe(true);
    // Test it ran with plain http allowed...
    expect(state.lastPolicy?.egress.allow_http).toBe(true);
    // ...but a public host needs no private addresses.
    expect(state.lastPolicy?.egress.block_private_ips).toBe(true);

    const first = await install(tested.json.probeId, false, false);
    expect(first.status).toBe(422);
    expect(first.json.error.detail.needs).toBe("loosens");
    expect(first.json.error.detail.loosens.join(" ")).toMatch(/unencrypted http/);

    const r = await install(tested.json.probeId, true, false);
    expect(r.status).toBe(200);
    const policy = parseYaml(readFileSync(policyPath(), "utf8"));
    expect(policy.egress.allow_http).toBe(true);
    expect(policy.egress.allow).toContain("mcp.example.com");
    expect(policy.egress.block_private_ips ?? true).toBe(true);
  });
});

describe("a toolbox set so the console can't loosen its protection", () => {
  let gw: GatewayFixture;
  beforeAll(() => {
    gw = addFixture("locked", ["policy_overrides: false"]);
  });

  it("refuses to save a server that needs its network rules loosened, even when confirmed", async () => {
    const tested = await testServer(httpDraft("remote", "https://mcp.locked.example/mcp"), {}, "locked");
    expect(tested.json.outcome.ok).toBe(true);
    const policyBefore = readFileSync(gw.policyPath!, "utf8");
    const gatewayBefore = readFileSync(gw.configPath, "utf8");
    for (const ack of [false, true]) {
      const r = await install(tested.json.probeId, ack, true, "locked");
      expect(r.status).toBe(422);
      expect(r.json.error.message).toMatch(/can't loosen its protection/);
      expect(r.json.error.message).toMatch(/mcp\.locked\.example/);
      // Confirming would not help, so the page is not asked to.
      expect(r.json.error.detail?.needs).toBeUndefined();
    }
    expect(readFileSync(gw.policyPath!, "utf8")).toBe(policyBefore);
    expect(readFileSync(gw.configPath, "utf8")).toBe(gatewayBefore);
  });

  it("refuses the same when a server is added or changed from the toolbox's settings", async () => {
    const policyBefore = readFileSync(gw.policyPath!, "utf8");
    const gatewayBefore = readFileSync(gw.configPath, "utf8");
    const { digest } = (await h.api("/api/v1/servers/locked/gateway")).json;
    const upstream = { name: "remote", transport: "http", url: "https://mcp.locked.example/mcp" };
    const added = await h.api("/api/v1/servers/locked/gateway/upstreams", "POST", {
      upstream,
      expectedDigest: digest,
      acknowledged: { loosens: true }
    });
    expect(added.status).toBe(422);
    expect(added.json.error.message).toMatch(/can't loosen its protection/);

    const changed = await h.api("/api/v1/servers/locked/gateway/upstreams/notes", "PUT", {
      upstream: { transport: "http", url: "https://mcp.locked.example/mcp" },
      expectedDigest: digest,
      acknowledged: { loosens: true }
    });
    expect(changed.status).toBe(422);
    expect(changed.json.error.message).toMatch(/can't loosen its protection/);
    expect(readFileSync(gw.policyPath!, "utf8")).toBe(policyBefore);
    expect(readFileSync(gw.configPath, "utf8")).toBe(gatewayBefore);
  });
});

function filesDraft(name: string): DraftServer {
  return {
    source: { kind: "manual" },
    name,
    displayName: "Files",
    launch: { transport: "stdio", command: "node", args: ["--version"] },
    fields: [],
    guide: [],
    requires: [],
    warnings: [],
    pack: "filesystem"
  };
}

describe("what the summary says about ready-made rules", () => {
  it("counts only the rules written, and says when a person's own rule was kept", async () => {
    const gw = addFixture("handrules", [], {
      rules: [
        "- id: my-read",
        '  match: "read_file"',
        "  effect: read",
        "  decision: approve"
      ],
      audit: true
    });
    state.probeHook = async (spec) => ok(["read_file", "list_directory"], spec.name);
    const tested = await testServer(filesDraft("files"), {}, "handrules");
    expect(tested.json.outcome.ok).toBe(true);
    const r = await install(tested.json.probeId, true, true, "handrules");
    expect(r.status).toBe(200);
    const summary = r.json.summary.join("\n");
    expect(summary).toMatch(/Added 1 ready-made rule for Files\./);
    expect(summary).not.toMatch(/Added 2 ready-made rules/);
    expect(summary).toMatch(/your own rule/i);
    expect(summary).toMatch(/read_file/);
    const policy = parseYaml(readFileSync(gw.policyPath!, "utf8"));
    const ids = policy.rules.map((x: { id: string }) => x.id);
    expect(ids).toContain("my-read");
    expect(ids).toContain("pack-filesystem-list_directory");
    expect(ids).not.toContain("pack-filesystem-read_file");

    // The audit names what was really written, and what was not.
    const audit = readFileSync(gw.auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const record = audit.find((a: { rule_id: string }) => a.rule_id === "gateway.install.policy");
    expect(record.args_redacted.rules).toEqual(["pack-filesystem-list_directory"]);
    expect(record.args_redacted.rules_skipped).toEqual(["pack-filesystem-read_file"]);
  });

  it("says the rules were not added when the console may not write this toolbox's policy", async () => {
    addFixture("nowrites", [], { policyWrites: false });
    state.probeHook = async (spec) => ok(["read_file"], spec.name);
    const tested = await testServer(filesDraft("files"), {}, "nowrites");
    const r = await install(tested.json.probeId, true, true, "nowrites");
    expect(r.status).toBe(200);
    const summary = r.json.summary.join("\n");
    expect(summary).not.toMatch(/Added \d+ ready-made rule/);
    expect(summary).toMatch(/ready-made rules for Files were not added/);
  });
});

describe("keys saved before a failure partway", () => {
  it("are taken back out, and the failure is said plainly", async () => {
    const draft: DraftServer = {
      source: { kind: "manual" },
      name: "twokeys",
      displayName: "Two keys",
      launch: { transport: "stdio", command: "node", args: ["--version"], env: { A_KEY: { field: "a" }, B_KEY: { field: "b" } } },
      fields: [
        { id: "a", kind: "secret", label: "First key", required: true },
        { id: "b", kind: "secret", label: "Second key", required: true }
      ],
      guide: [],
      requires: [],
      warnings: []
    } as DraftServer;
    const tested = await testServer(draft, { a: "first-key-value-1234", b: "second-key-value-5678" }, "main");
    expect(tested.json.outcome.ok).toBe(true);
    const store = new SecretStore();
    const namesBefore = store.list().map((s) => s.name).sort();
    const gatewayBefore = readFileSync(gatewayPath(), "utf8");

    const real = SecretStore.prototype.set;
    let calls = 0;
    const spy = vi.spyOn(SecretStore.prototype, "set").mockImplementation(function (this: SecretStore, ...args) {
      calls++;
      if (calls === 2) throw new Error("disk full");
      return real.apply(this, args);
    });
    let r;
    try {
      r = await install(tested.json.probeId, true);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(r.status).toBe(422);
    expect(r.json.error.message).toMatch(/keys couldn't be saved/);
    expect(r.json.error.message).toMatch(/disk full/);
    expect(new SecretStore().list().map((s) => s.name).sort()).toEqual(namesBefore);
    expect(readFileSync(gatewayPath(), "utf8")).toBe(gatewayBefore);
  });
});

describe("a signed-in server's token address", () => {
  it("is allowed with its port, not every port on that host", async () => {
    const stamp = new Date().toISOString();
    new SecretStore().set("ported.signin", {
      kind: "oauth",
      created_at: stamp,
      updated_at: stamp,
      server_url: "https://mcp.ported.example:8443/mcp",
      authorization_server: "https://auth.ported.example:9443",
      metadata: {
        issuer: "https://auth.ported.example:9443",
        authorization_endpoint: "https://auth.ported.example:9443/authorize",
        token_endpoint: "https://auth.ported.example:9443/token"
      },
      client: { client_id: "abc", redirect_uris: ["http://127.0.0.1:1/oauth/callback"] },
      tokens: { access_token: "at-ported-123456", token_type: "Bearer" },
      status: "signed-in"
    } as never);
    const draft = httpDraft("ported", "https://mcp.ported.example:8443/mcp");
    const tested = await testServer({ ...draft, launch: { transport: "http", url: "https://mcp.ported.example:8443/mcp", oauth: true } }, {}, "main");
    expect(tested.json.outcome.ok).toBe(true);
    const allow = state.lastPolicy!.egress.allow;
    expect(allow).toContain("auth.ported.example:9443");
    expect(allow).not.toContain("auth.ported.example");

    const r = await install(tested.json.probeId, true);
    expect(r.status).toBe(200);
    const policy = parseYaml(readFileSync(policyPath(), "utf8"));
    expect(policy.egress.allow).toContain("auth.ported.example:9443");
    expect(policy.egress.allow).not.toContain("auth.ported.example");
  });
});

describe("removing a server", () => {
  it("removes the ready-made rules written for it, keeps a person's, and leaves addresses alone", async () => {
    const gw = addFixture("cleanup", [], {
      rules: [
        "# kept: the notes server's reads",
        "- id: allow-reads",
        '  match: "notes__get_*"',
        "  effect: read",
        "  decision: allow",
        "# written when files was added",
        "- id: pack-filesystem-read_file",
        "  match: files__read_file",
        "  effect: read",
        "  decision: allow",
        "- id: console-files-write",
        "  match: files__write_file",
        "  effect: write",
        "  decision: approve",
        "- id: my-files-rule",
        "  match: files__list_directory",
        "  effect: read",
        "  decision: allow",
        "- id: pack-notes-get_note",
        "  match: notes__get_note",
        "  effect: read",
        "  decision: allow",
        "- id: pack-filesystemish",
        "  match: filesx__read_file",
        "  effect: read",
        "  decision: allow"
      ]
    });
    const text = readFileSync(gw.configPath, "utf8")
      .replace("namespace: false", "namespace: true")
      .replace("upstreams:\n", "upstreams:\n  - name: files\n    transport: stdio\n    command: node\n    args: [\"--version\"]\n");
    writeFileSync(gw.configPath, text);
    const policyBefore = parseYaml(readFileSync(gw.policyPath!, "utf8"));

    const { digest } = (await h.api("/api/v1/servers/cleanup/gateway")).json;
    const r = await h.api(`/api/v1/servers/cleanup/gateway/upstreams/files?expectedDigest=${encodeURIComponent(digest)}`, "DELETE");
    expect(r.status).toBe(200);
    expect(r.json.removedRules).toEqual(["pack-filesystem-read_file", "console-files-write"]);
    expect(r.json.warning).toMatch(/2 ready-made rules/);
    expect(r.json.warning).toMatch(/allowed addresses were left/);

    const policyText = readFileSync(gw.policyPath!, "utf8");
    const policy = parseYaml(policyText);
    expect(policy.rules.map((x: { id: string }) => x.id)).toEqual([
      "allow-reads",
      "my-files-rule",
      "pack-notes-get_note",
      "pack-filesystemish"
    ]);
    // Comments people wrote survive, and the network rules are as they were.
    expect(policyText).toContain("# kept: the notes server's reads");
    expect(policy.egress).toEqual(policyBefore.egress);
    expect(parseYaml(readFileSync(gw.configPath, "utf8")).upstreams.map((u: { name: string }) => u.name)).toEqual(["notes"]);
  });
});
