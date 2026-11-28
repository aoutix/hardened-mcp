import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  ApprovalStore,
  SecretStore,
  isSecretRef,
  resolveSecretRecord,
  readRegistry,
  type LiveConfigStateRow,
  type SecretValue
} from "hmcp-core";
import type { DraftServer, FieldValues, MaterializeOptions, MaterializedDraft, ProbeOutcome, ProbeUpstreamOptions, Upstream } from "hmcp-gateway";
import { installSecretStoreFake, startHarness, type Harness } from "./fixtures/onboarding-harness.js";
import { clearProbes } from "../src/model/probe.js";

/**
 * "Test it" and "Save and turn on", end to end over HTTP.
 *
 * FAKES (until workstreams D and F merge, after which the real functions run
 * because each fake is used only when the real one throws "not implemented"):
 * - materializeDraft (D): a stdio-only template expander below.
 * - probeUpstream (F): starts the gateway package's real mock upstream over
 *   stdio with the SDK client, resolving `{ secret }` env from the scratch
 *   store it is given, and lists its tools. `probeHook` lets a test replace it.
 * The SecretStore fake (A) lives in fixtures/onboarding-harness.ts.
 */

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "gateway", "test", "fixtures", "mock-upstream.mjs");
const KEY = "ghp_onboarding_secret_value_never_shown_1234";

const state: {
  probeHook: ((spec: Upstream, options: ProbeUpstreamOptions) => Promise<ProbeOutcome>) | null;
  lastProbeEnv: Record<string, string> | null;
  lastProbePolicyAllow: string[] | null;
  lastSecretsPath: string | null;
  failCommit: boolean;
  policyAtCommit: string | null;
} = { probeHook: null, lastProbeEnv: null, lastProbePolicyAllow: null, lastSecretsPath: null, failCommit: false, policyAtCommit: null };

/*
 * gateway.yaml's commit, wrapped so a test can see policy.yaml at the moment
 * it runs (written first) and make it fail (rollback).
 */
vi.mock("../src/model/gateway-config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/model/gateway-config.js")>();
  const { readFileSync: read } = await import("node:fs");
  const { join: j, dirname: d } = await import("node:path");
  const { HttpError } = await import("hmcp-core");
  return {
    ...real,
    commitGatewayText: (args: Parameters<typeof real.commitGatewayText>[0]) => {
      try {
        state.policyAtCommit = read(j(d(args.file.path), "policy.yaml"), "utf8");
      } catch {
        state.policyAtCommit = null;
      }
      if (state.failCommit) throw new HttpError(422, "unprocessable", "refused for the test");
      return real.commitGatewayText(args);
    }
  };
});

vi.mock("hmcp-gateway", async (importOriginal) => {
  const real = await importOriginal<typeof import("hmcp-gateway")>();
  const notImplemented = (err: unknown) => String((err as Error)?.message ?? "").includes("not implemented");

  function fakeMaterialize(draft: DraftServer, values: FieldValues, options: MaterializeOptions = {}): MaterializedDraft {
    const launch = draft.launch;
    if (launch.transport !== "stdio") throw new Error("the test fake only does stdio");
    const problems: Record<string, string> = {};
    for (const f of draft.fields) if (f.required && (values[f.id] === undefined || values[f.id] === "")) problems[f.id] = "Fill this in.";
    const secretsToCreate: MaterializedDraft["secretsToCreate"] = [];
    const env: Record<string, SecretValue> = {};
    for (const [k, v] of Object.entries(launch.env ?? {})) {
      if (typeof v === "string") env[k] = v;
      else {
        let name = `${draft.name}_${v.field}`;
        for (let n = 2; options.existingSecrets?.includes(name); n++) name = `${draft.name}_${v.field}_${n}`;
        if (typeof values[v.field] === "string" && values[v.field]) {
          secretsToCreate.push({ name, label: `${draft.displayName} key`, value: values[v.field] as string });
        }
        env[k] = { secret: name, ...(v.prefix ? { prefix: v.prefix } : {}) };
      }
    }
    let name = options.name ?? draft.name;
    for (let n = 2; options.takenNames?.includes(name); n++) name = `${draft.name}_${n}`;
    const upstream = real.UpstreamSchema.parse({
      name,
      transport: "stdio",
      command: options.commandPaths?.[launch.command] ?? launch.command,
      args: launch.args ?? [],
      env
    });
    const folders = draft.pack_within_field ? values[draft.pack_within_field] : undefined;
    return {
      upstream,
      secretsToCreate,
      secretsReferenced: [],
      egressHosts: [],
      localNetwork: false,
      ...(draft.pack ? { packId: draft.pack } : {}),
      ...(Array.isArray(folders) ? { within: folders } : {}),
      problems
    };
  }

  async function fakeProbe(spec: Upstream, options: ProbeUpstreamOptions): Promise<ProbeOutcome> {
    state.lastProbePolicyAllow = [...options.policy.egress.allow];
    state.lastSecretsPath = options.secrets?.path ?? null;
    if (state.probeHook) return state.probeHook(spec, options);
    if (spec.transport !== "stdio") throw new Error("the test fake only does stdio");
    const env = resolveSecretRecord(spec.env, options.secrets);
    state.lastProbeEnv = env;
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "probe-fake", version: "1" });
    const started = Date.now();
    await client.connect(new StdioClientTransport({ command: spec.command, args: spec.args, env: { ...env, PATH: process.env["PATH"] ?? "" } }));
    try {
      const { tools } = await client.listTools();
      return {
        ok: true,
        tools: tools.map((t) => ({
          name: t.name,
          exposedName: `${spec.name}__${t.name}`,
          description: t.description ?? "",
          effect: "unknown",
          verdict: "ask"
        })),
        resources: 0,
        prompts: 0,
        findings: [],
        elapsedMs: Date.now() - started
      };
    } finally {
      await client.close();
    }
  }

  return {
    ...real,
    materializeDraft: (d: DraftServer, v: FieldValues, o?: MaterializeOptions) => {
      try {
        return real.materializeDraft(d, v, o);
      } catch (err) {
        if (notImplemented(err)) return fakeMaterialize(d, v, o);
        throw err;
      }
    },
    probeUpstream: async (spec: Upstream, options: ProbeUpstreamOptions) => {
      if (state.probeHook) return fakeProbe(spec, options);
      // Watch what the real probe is handed: the scratch file exists only for
      // the length of the call, so resolve the key from it now.
      state.lastProbePolicyAllow = [...options.policy.egress.allow];
      state.lastSecretsPath = options.secrets?.path ?? null;
      if (spec.transport === "stdio") state.lastProbeEnv = resolveSecretRecord(spec.env, options.secrets);
      try {
        return await real.probeUpstream(spec, options);
      } catch (err) {
        if (notImplemented(err)) return fakeProbe(spec, options);
        throw err;
      }
    }
  };
});

let h: Harness;
let restoreSecrets: () => void;

beforeAll(async () => {
  restoreSecrets = installSecretStoreFake();
  h = await startHarness("servers-add");
});
afterAll(async () => {
  await h.close();
  restoreSecrets();
});
beforeEach(() => {
  state.probeHook = null;
  clearProbes();
});

function notesDraft(over: Partial<DraftServer> = {}): DraftServer {
  return {
    source: { kind: "manual" },
    name: "notes",
    displayName: "Notes",
    launch: { transport: "stdio", command: "node", args: [MOCK], env: { NOTES_TOKEN: { field: "token" } } },
    fields: [{ id: "token", kind: "secret", label: "Your notes key", required: true, technical: "NOTES_TOKEN" }],
    guide: [],
    requires: ["node"],
    warnings: [],
    ...over
  };
}

const secretsFile = () => join(h.home, ".hmcp", "secrets.json");
const mainDir = () => join(h.home, ".hmcp", "gateways", "main");

async function testServer(draft = notesDraft(), values: FieldValues = { token: KEY }, gatewayId?: string) {
  return h.api("/api/v1/test-server", "POST", { draft, values, ...(gatewayId ? { gatewayId } : {}) });
}

describe("Test it", () => {
  it("says what is missing without running anything", async () => {
    const r = await testServer(notesDraft(), {});
    expect(r.status).toBe(200);
    expect(r.json.problems).toEqual({ token: "Paste the key here." });
    expect(r.json.probeId).toBe("");
    expect(state.lastProbeEnv).toBeNull();
  });

  it("runs the server with the typed key from a scratch file, never the real one", async () => {
    const r = await testServer();
    expect(r.status).toBe(200);
    expect(r.json.outcome.ok).toBe(true);
    expect(r.json.outcome.tools.map((t: { name: string }) => t.name)).toContain("get_note");
    expect(r.json.probeId).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    // The key reached the server...
    expect(state.lastProbeEnv?.["NOTES_TOKEN"]).toBe(KEY);
    // ...from a scratch file that is gone, and the real locked-keys file was not written.
    expect(state.lastSecretsPath).not.toBe(secretsFile());
    expect(existsSync(state.lastSecretsPath!)).toBe(false);
    expect(existsSync(secretsFile())).toBe(false);
    // The upstream shown is a reference, not the key.
    expect(r.json.upstream.env.NOTES_TOKEN).toEqual({ secret: "notes.token" });
    expect(r.json.upstream.command).toMatch(/node(\.exe)?$/);
  });

  it("keeps a key the server printed out of the response", async () => {
    state.probeHook = async () => {
      throw new Error(`server said: invalid token ${KEY}`);
    };
    const r = await testServer();
    expect(r.json.outcome.ok).toBe(false);
    expect(r.json.outcome.problem.message).toContain("[locked key]");
  });

  it("refuses a third test at once in plain words", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    state.probeHook = async () => {
      await gate;
      return { ok: true, tools: [], resources: 0, prompts: 0, findings: [], elapsedMs: 1 };
    };
    const a = testServer();
    const b = testServer();
    await new Promise((done) => setTimeout(done, 100));
    const c = await testServer();
    expect(c.status).toBe(429);
    expect(c.json.error.message).toMatch(/already being tested/);
    release();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
  });
});

describe("Save and turn on", () => {
  it("needs a fresh test", async () => {
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", { probeId: "nope" });
    expect(r.status).toBe(410);
    expect(r.json.error.code).toBe("probe-expired");
  });

  it("makes the main toolbox, after confirming what it loosens", async () => {
    const tested = await testServer();
    const probeId = tested.json.probeId;

    // A new toolbox allows nothing yet; this server needs nothing loosened, but
    // the response is checked for the gate either way below with an http server.
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", { probeId });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ gatewayId: "main", upstreamName: "notes", displayName: "Notes", created: true, apply: "not-running" });
    expect(r.json.summary).not.toContain("Made your toolbox."); // said once, by the result screen
    expect(r.json.summary.join(" ")).toMatch(/For now it only watches/);
    // Plain words, and nothing the result screen's own title says already (UT1/UT6: "Saved" said twice).
    expect(r.json.summary).toContain("Added Notes to your toolbox.");
    expect(r.json.summary.join(" ")).not.toMatch(/If you haven't connected an app yet/);

    const gateway = parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8"));
    expect(gateway.upstreams[0].env.NOTES_TOKEN).toEqual({ secret: "notes.token" });
    expect(readFileSync(join(mainDir(), "gateway.yaml"), "utf8")).not.toContain(KEY);
    const policy = parseYaml(readFileSync(join(mainDir(), "policy.yaml"), "utf8"));
    expect(policy.enforcement).toBe("observe");
    // A held call waits for the person's answer for a while (FX-PROTECT).
    expect(policy.approvals.wait_seconds).toBe(25);
    const reg = readRegistry(h.registryPath);
    expect(reg.servers.find((s) => s.id === "main")).toMatchObject({ label: "My toolbox" });
    // The key went to the real locked-keys file.
    expect(new SecretStore(secretsFile()).resolve({ secret: "notes.token" })).toBe(KEY);
    // A probe is single use.
    const again = await h.api("/api/v1/servers/main/gateway/install", "POST", { probeId });
    expect(again.status).toBe(410);

    // Both writes audited, without the key.
    const audit = readFileSync(join(h.home, ".hmcp", "audit.jsonl"), "utf8");
    expect(audit).toContain("gateway.install.policy");
    expect(audit).toContain("gateway.upstream.add");
    expect(audit).not.toContain(KEY);
  });

  it("previews what saving would loosen without writing anything or answering 422 (UT1/UT4)", async () => {
    const tested = await testServer(notesDraft({ name: "prev" }));
    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const before = readFileSync(join(mainDir(), "gateway.yaml"), "utf8");
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: tested.json.probeId,
      expected: { gateway: view.digest, policy: policyView.digest },
      preview: true
    });
    expect(r.status).toBe(200);
    expect(r.json.preview).toBe(true);
    expect(Array.isArray(r.json.loosens)).toBe(true);
    expect(readFileSync(join(mainDir(), "gateway.yaml"), "utf8")).toBe(before);
  });

  it("refuses stale or missing digests with 409", async () => {
    const tested = await testServer();
    const missing = await h.api("/api/v1/servers/main/gateway/install", "POST", { probeId: tested.json.probeId });
    expect(missing.status).toBe(409);
    expect(missing.json.error.message).toMatch(/Reload/);
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: tested.json.probeId,
      expected: { gateway: "old", policy: "old" }
    });
    expect(r.status).toBe(409);
  });

  it("adds a filesystem server with its pack rules, policy first, after confirmation", async () => {
    const folder = join(h.root, "work");
    mkdirSync(folder, { recursive: true });
    state.probeHook = async (spec) => ({
      ok: true,
      tools: ["read_file", "write_file", "list_directory"].map((name) => ({
        name,
        exposedName: `${spec.name}__${name}`,
        description: "",
        effect: "unknown" as const,
        verdict: "ask" as const
      })),
      resources: 0,
      prompts: 0,
      findings: [],
      elapsedMs: 1
    });
    const draft = notesDraft({
      name: "files",
      displayName: "Filesystem",
      launch: { transport: "stdio", command: "node", args: [MOCK] },
      fields: [{ id: "folders", kind: "folders", label: "Folders" }],
      pack: "filesystem",
      pack_within_field: "folders"
    });
    const tested = await testServer(draft, { folders: [folder] }, "main");
    expect(tested.status).toBe(200);
    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const expected = { gateway: view.digest, policy: policyView.digest };

    state.policyAtCommit = null;
    // The pack only tightens -- reads run, changes inside the folder ask,
    // changes outside it are blocked -- so nothing needs confirming.
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", { probeId: tested.json.probeId, expected });
    // policy.yaml already held the rules when gateway.yaml was committed.
    expect(state.policyAtCommit).toContain("pack-filesystem-read_file");
    expect(r.status).toBe(200);
    const policy = parseYaml(readFileSync(join(mainDir(), "policy.yaml"), "utf8"));
    const ruleIds = (policy.rules ?? []).map((x: { id: string }) => x.id);
    expect(ruleIds).toContain("pack-filesystem-read_file");
    expect(ruleIds).not.toContain("pack-filesystem-directory_tree");
    const gateway = parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8"));
    expect(gateway.upstreams.map((u: { name: string }) => u.name)).toEqual(["notes", "files"]);
  });

  it("sets a server up again in its own place, with its folder rules moved to the new folder (UT3 P1)", async () => {
    const folder = join(h.root, "work2");
    mkdirSync(folder, { recursive: true });
    state.probeHook = async (spec) => ({
      ok: true,
      tools: ["read_file", "write_file"].map((name) => ({ name, exposedName: `${spec.name}__${name}`, description: "", effect: "unknown" as const, verdict: "ask" as const })),
      resources: 0,
      prompts: 0,
      findings: [],
      elapsedMs: 1
    });
    const draft = notesDraft({
      name: "files",
      displayName: "Filesystem",
      launch: { transport: "stdio", command: "node", args: [MOCK, "{{...fields.folders}}"] },
      fields: [{ id: "folders", kind: "folders", label: "Folders" }],
      pack: "filesystem",
      pack_within_field: "folders"
    });
    const missing = await h.api("/api/v1/test-server", "POST", { draft, values: { folders: [folder] }, gatewayId: "main", replacing: "nope" });
    expect(missing.status).toBe(404);
    const tested = await h.api("/api/v1/test-server", "POST", { draft, values: { folders: [folder] }, gatewayId: "main", replacing: "files" });
    expect(tested.status).toBe(200);
    expect(tested.json.upstream.name).toBe("files");
    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: tested.json.probeId,
      expected: { gateway: view.digest, policy: policyView.digest },
      acknowledged: { loosens: true }
    });
    expect(r.status).toBe(200);
    expect(r.json.summary).toContain("Saved the new settings for Filesystem.");
    const gateway = parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8"));
    expect(gateway.upstreams.map((u: { name: string }) => u.name)).toEqual(["notes", "files"]);
    expect(gateway.upstreams[1].args).toContain(folder);
    const policy = readFileSync(join(mainDir(), "policy.yaml"), "utf8");
    expect(policy).toContain(folder);
  });

  it("puts policy.yaml and new keys back when gateway.yaml cannot be written", async () => {
    state.probeHook = async (spec) => ({
      ok: true,
      tools: [{ name: "read_file", exposedName: `${spec.name}__read_file`, description: "", effect: "unknown", verdict: "ask" }],
      resources: 0,
      prompts: 0,
      findings: [],
      elapsedMs: 1
    });
    const tested = await testServer(notesDraft({ name: "notes_two", pack: "filesystem" }), { token: `${KEY}-two` }, "main");
    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const policyBefore = readFileSync(join(mainDir(), "policy.yaml"), "utf8");
    state.failCommit = true;
    state.policyAtCommit = null;
    try {
      const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
        probeId: tested.json.probeId,
        expected: { gateway: view.digest, policy: policyView.digest },
        acknowledged: { loosens: true }
      });
      expect(r.status).toBe(422);
    } finally {
      state.failCommit = false;
    }
    // The policy had been written (with the new rule) before the refusal, and was put back.
    expect(state.policyAtCommit).toContain("pack-filesystem-read_file");
    expect(readFileSync(join(mainDir(), "policy.yaml"), "utf8")).toBe(policyBefore);
    expect(parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8")).upstreams).toHaveLength(2);
    expect(new SecretStore(secretsFile()).has("notes_two_token")).toBe(false);
  });

  it("reports pending when a gateway is running, and applied once it reports the new file", async () => {
    const proto = ApprovalStore.prototype as unknown as Record<string, unknown>;
    const saved = { read: proto["readLiveState"], request: proto["requestLive"] };
    let rows: LiveConfigStateRow[] = [];
    const requests: string[] = [];
    proto["readLiveState"] = () => rows;
    proto["requestLive"] = (_c: string, upstream: string) => requests.push(upstream);
    try {
      const heartbeat = () => new Date().toISOString();
      rows = [
        {
          component: "gateway:main",
          pid: 4242,
          config_digest: "older",
          applied_at: heartbeat(),
          refusal: null,
          upstreams: [{ name: "notes", state: "connected", since: heartbeat(), attempts: 0, tool_count: 5 }],
          heartbeat_at: heartbeat()
        }
      ];
      const tested = await testServer(notesDraft({ name: "notes_three" }), { token: `${KEY}-3` }, "main");
      const view = (await h.api("/api/v1/servers/main/gateway")).json;
      const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
      const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
        probeId: tested.json.probeId,
        expected: { gateway: view.digest, policy: policyView.digest },
        acknowledged: { loosens: true }
      });
      expect(r.status).toBe(200);
      expect(r.json.apply).toBe("pending");

      let live = (await h.api("/api/v1/servers/main/live")).json;
      expect(live).toMatchObject({ running: true, applied: false });
      rows = [{ ...rows[0]!, config_digest: r.json.digests.gateway }];
      live = (await h.api("/api/v1/servers/main/live")).json;
      expect(live.applied).toBe(true);
      expect(live.upstreams[0]).toMatchObject({ name: "notes", state: "connected" });

      const retry = await h.api("/api/v1/servers/main/upstreams/notes/retry", "POST", {});
      expect(retry.status).toBe(202);
      expect(requests).toEqual(["notes"]);
      expect((await h.api("/api/v1/servers/main/upstreams/nope/retry", "POST", {})).status).toBe(404);
    } finally {
      proto["readLiveState"] = saved.read;
      proto["requestLive"] = saved.request;
    }
  });
});

describe("move to the locked file", () => {
  it("turns literal values into references", async () => {
    const path = join(mainDir(), "gateway.yaml");
    const text = readFileSync(path, "utf8").replace(
      /upstreams:\n/,
      `upstreams:\n  - name: legacy\n    transport: stdio\n    command: node\n    env:\n      LEGACY_TOKEN: legacy-literal-value-123\n`
    );
    writeFileSync(path, text);
    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    expect(JSON.stringify(view)).not.toContain("legacy-literal-value-123");
    expect(view.config.upstreams[0].env.LEGACY_TOKEN).toBe("[kept secret]");
    // A reference is shown as itself.
    expect(view.config.upstreams[1].env.NOTES_TOKEN).toEqual({ secret: "notes.token" });

    const stale = await h.api("/api/v1/servers/main/gateway/secrets/move", "POST", { expectedDigest: "old" });
    expect(stale.status).toBe(409);
    const r = await h.api("/api/v1/servers/main/gateway/secrets/move", "POST", { expectedDigest: view.digest });
    expect(r.status).toBe(200);
    expect(r.json.moved).toEqual([{ upstream: "legacy", key: "LEGACY_TOKEN", secret: "legacy_legacy_token" }]);
    const after = parseYaml(readFileSync(path, "utf8"));
    expect(isSecretRef(after.upstreams[0].env.LEGACY_TOKEN)).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain("legacy-literal-value-123");
    expect(new SecretStore(secretsFile()).resolve({ secret: "legacy_legacy_token" })).toBe("legacy-literal-value-123");
    expect(Array.isArray(r.json.stillIn)).toBe(true);
  });
});

describe("Replace the key", () => {
  /*
   * UT5 round 4: "Replace the key" saved the new value as a second locked key
   * (issues.key_x_api_key) and left the turned-down one behind. The new value
   * now goes into the key the server already had, under the same name.
   */
  it("replaces a server's own key in place when it is set up again with a new value", async () => {
    const before = parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8"));
    const notes = before.upstreams.find((u: { name: string }) => u.name === "notes");
    const ref = notes.env.NOTES_TOKEN as { secret: string };
    expect(isSecretRef(ref)).toBe(true);
    const namesBefore = new SecretStore(secretsFile()).list().map((x) => x.name).sort();

    const NEW = "ghp_the_new_value_after_replace_000000000000";
    const tested = await h.api("/api/v1/test-server", "POST", { draft: notesDraft(), values: { token: NEW }, gatewayId: "main", replacing: "notes" });
    expect(tested.status).toBe(200);
    expect(tested.json.upstream.env.NOTES_TOKEN).toEqual({ secret: ref.secret });
    // The test ran with the new value.
    expect(state.lastProbeEnv?.["NOTES_TOKEN"]).toBe(NEW);

    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: tested.json.probeId,
      expected: { gateway: view.digest, policy: policyView.digest },
      acknowledged: { loosens: true }
    });
    expect(r.status).toBe(200);
    expect(r.json.summary).toContain("Saved the new settings for Notes.");
    expect(r.json.summary.join(" ")).toMatch(/Replaced the key in your locked keys/);
    expect(r.json.summary.join(" ")).not.toMatch(/Saved 1 key/);

    const after = parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8"));
    expect(after.upstreams.find((u: { name: string }) => u.name === "notes").env.NOTES_TOKEN).toEqual({ secret: ref.secret });
    const store = new SecretStore(secretsFile());
    // No second key, and the old value is gone.
    expect(store.list().map((x) => x.name).sort()).toEqual(namesBefore);
    const entry = store.get(ref.secret);
    expect(entry?.kind === "value" ? entry.value : null).toBe(NEW);
    const values = Object.values((JSON.parse(readFileSync(secretsFile(), "utf8")) as { secrets: Record<string, { value?: string }> }).secrets).map((e) => e.value);
    expect(values).not.toContain(KEY);
  });

  it("says an address it allowed once, even when the server's own and its setup's are the same", async () => {
    state.probeHook = async (spec) => ({
      ok: true,
      tools: [{ name: "list_issues", exposedName: `${spec.name}__list_issues`, description: "", effect: "unknown" as const, verdict: "ask" as const }],
      resources: 0,
      prompts: 0,
      findings: [],
      elapsedMs: 1
    });
    const draft: DraftServer = {
      source: { kind: "manual" },
      name: "issues",
      displayName: "Issues",
      launch: { transport: "http", url: "http://127.0.0.1:47811/mcp", headers: { "x-api-key": { field: "k" } } },
      fields: [{ id: "k", kind: "secret", label: "Value for x-api-key", required: true, technical: "x-api-key" }],
      guide: [],
      requires: [],
      warnings: []
    };
    const tested = await h.api("/api/v1/test-server", "POST", { draft, values: { k: "issues-key-123", __local_ok: true }, gatewayId: "main" });
    expect(tested.status).toBe(200);
    const view = (await h.api("/api/v1/servers/main/gateway")).json;
    const policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: tested.json.probeId,
      expected: { gateway: view.digest, policy: policyView.digest },
      acknowledged: { loosens: true }
    });
    expect(r.status).toBe(200);
    const said = (r.json.summary as string[]).filter((line) => line.includes("127.0.0.1:47811"));
    expect(said).toEqual(["Added 127.0.0.1:47811 to the allowed addresses."]);
  });

  it("keeps a key another server also uses, and saves the new value beside it", async () => {
    const store = new SecretStore(secretsFile());
    const gw = parseYaml(readFileSync(join(mainDir(), "gateway.yaml"), "utf8"));
    const shared = (gw.upstreams.find((u: { name: string }) => u.name === "notes").env.NOTES_TOKEN as { secret: string }).secret;
    const kept = store.get(shared);
    // A second server naming the same key.
    const drafted = await h.api("/api/v1/test-server", "POST", {
      draft: notesDraft({ name: "notes2", displayName: "Notes two" }),
      values: { [`__saved.token`]: shared },
      gatewayId: "main"
    });
    expect(drafted.status).toBe(200);
    let view = (await h.api("/api/v1/servers/main/gateway")).json;
    let policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const added = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: drafted.json.probeId,
      expected: { gateway: view.digest, policy: policyView.digest },
      acknowledged: { loosens: true }
    });
    expect(added.status).toBe(200);

    const tested = await h.api("/api/v1/test-server", "POST", { draft: notesDraft(), values: { token: "ghp_another_value_0000000000000000000000" }, gatewayId: "main", replacing: "notes" });
    expect(tested.status).toBe(200);
    expect(tested.json.upstream.env.NOTES_TOKEN.secret).not.toBe(shared);
    view = (await h.api("/api/v1/servers/main/gateway")).json;
    policyView = (await h.api("/api/v1/servers/main/policy/file")).json;
    const r = await h.api("/api/v1/servers/main/gateway/install", "POST", {
      probeId: tested.json.probeId,
      expected: { gateway: view.digest, policy: policyView.digest },
      acknowledged: { loosens: true }
    });
    expect(r.status).toBe(200);
    // The shared key keeps its value for the other server.
    expect(new SecretStore(secretsFile()).get(shared)).toEqual(kept);
  });
});

describe("every response", () => {
  it("never carried a key's value", () => {
    const all = h.bodies.join("\n");
    expect(all).not.toContain(KEY);
    expect(all).not.toContain("legacy-literal-value-123");
  });
});
