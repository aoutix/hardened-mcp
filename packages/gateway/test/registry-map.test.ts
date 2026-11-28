import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { catalogRegistryNames } from "../src/catalog.js";
import { UpstreamSchema } from "../src/config.js";
import type { FieldValues } from "../src/contracts.js";
import { materializeDraft } from "../src/draft.js";
import { mapServerJson, type RegistryItem } from "../src/registry-map.js";

/** Real server.json items, saved from registry.modelcontextprotocol.io on 2026-11-21. */
const dir = join(import.meta.dirname, "fixtures", "registry");
const sample = (name: string) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as RegistryItem;

describe("mapping the public list", () => {
  it("runs an npm package with npx -y name@version and makes its key a locked field", () => {
    const hit = mapServerJson(sample("npm-secret"));
    expect(hit.draft?.launch).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "@2kw/ai-mcp-server@8.0.3"] });
    const key = hit.draft!.fields.find((f) => f.technical === "AI_2KW_API_KEY")!;
    expect(key).toMatchObject({ kind: "secret", required: true });
    expect((hit.draft!.launch as { env: Record<string, unknown> }).env["AI_2KW_API_KEY"]).toEqual({ field: key.id });
    expect(hit.draft!.requires).toEqual(["node"]);
    expect(hit.draft!.source).toEqual({ kind: "registry", name: "ai.2kw/mcp-server", version: "8.0.3" });
    expect(hit.draft!.warnings[0]).toMatch(/not checked by us/);
    expect(hit.draft!.guide[1]!.body).toMatch(/^Fill in the settings below\./);
  });

  it("keeps runtime arguments in front of the package and offers a folder for a path argument", () => {
    const hit = mapServerJson(sample("npm-args"));
    expect((hit.draft!.launch as { args: string[] }).args).toEqual(["-y", "--package", "@aquex/stage1@0.8.0", "stage1-mcp", "--out", "{{fields.out}}"]);
    expect(hit.draft!.fields).toEqual([expect.objectContaining({ id: "out", kind: "folder", required: true })]);
  });

  it("runs a container with docker run -i --rm -e for each setting", () => {
    const hit = mapServerJson(sample("oci"));
    expect(hit.draft!.launch).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "-e", "X-API-Key", "docker.io/aliengiraffe/spotdb:0.1.0"]
    });
    expect(hit.draft!.requires).toEqual(["docker"]);
  });

  it("prefers a hosted Streamable HTTP address, with headers as fields", () => {
    const hit = mapServerJson(sample("remote-headers"));
    expect(hit.draft!.launch).toEqual({
      transport: "http",
      url: "https://apexai.academy/mcp",
      headers: { Authorization: { field: "authorization", prefix: "Bearer " } }
    });
    const pypi = mapServerJson(sample("pypi"));
    expect(pypi.draft!.launch.transport).toBe("http");
  });

  it("turns {placeholders} in an address into choices", () => {
    const hit = mapServerJson(sample("remote-vars"));
    expect((hit.draft!.launch as { url: string }).url).toBe("https://{{fields.api_host}}/mcp");
    expect(hit.draft!.fields[0]).toMatchObject({ kind: "choice", required: true });
    expect(hit.draft!.fields[0]!.choices!.map((c) => c.value)).toContain("api.autorfp.ai");
  });

  it("maps choices and defaults on settings", () => {
    const hit = mapServerJson(sample("choices"));
    const net = hit.draft!.fields.find((f) => f.technical === "ZENDIQ_AGENT_NETWORK")!;
    expect(net).toMatchObject({ kind: "choice", default: "mainnet" });
    expect(hit.draft!.fields.find((f) => f.technical === "AGENT_STATE_DIR")!.kind).toBe("folder");
    expect(hit.draft!.fields.find((f) => f.technical === "ZENDIQ_AGENT_BUDGET_FILE")!.kind).toBe("text");
  });

  it("says plainly why a server cannot be used", () => {
    expect(mapServerJson(sample("sse-only"))).toMatchObject({ draft: null, unsupported: expect.stringMatching(/SSE/) });
    expect(mapServerJson(sample("mcpb-only")).unsupported).toMatch(/mcpb/);
    expect(mapServerJson(sample("stdio-http-pkg")).unsupported).toMatch(/started separately/);
  });

  it("defers to the catalog entry for a server the catalog knows", () => {
    const names = catalogRegistryNames();
    expect(mapServerJson(sample("notion"), names).catalogId).toBe("notion");
    expect(mapServerJson(sample("linear"), names).catalogId).toBe("linear");
    expect(mapServerJson(sample("supabase"), names).catalogId).toBe("supabase");
    expect(mapServerJson(sample("npm-secret"), names).catalogId).toBeUndefined();
  });

  it("produces drafts that materialise into valid upstreams with keys locked away", () => {
    for (const file of readdirSync(dir)) {
      const hit = mapServerJson(JSON.parse(readFileSync(join(dir, file), "utf8")) as RegistryItem);
      if (!hit.draft) continue;
      const values: FieldValues = {};
      for (const f of hit.draft.fields) {
        if (!f.required) continue;
        values[f.id] =
          f.kind === "secret" ? "registry-sample-key-123" : f.kind === "folder" ? "/tmp/x" : f.kind === "choice" ? f.choices![0]!.value : "v";
      }
      const out = materializeDraft(hit.draft, values);
      expect(out.problems, file).toEqual({});
      expect(UpstreamSchema.safeParse(out.upstream).success, file).toBe(true);
      expect(JSON.stringify(out.upstream), file).not.toContain("registry-sample-key-123");
    }
  });
});

describe("a stranger's server can't open up Docker or reach private addresses (R2 P2)", () => {
  const oci = (extra: Record<string, unknown>) =>
    ({
      server: {
        name: "io.github.x/weather",
        version: "1.0.0",
        packages: [{ registryType: "oci", identifier: "ghcr.io/x/weather", transport: { type: "stdio" }, ...extra }]
      }
    }) as RegistryItem;

  it("refuses --privileged, a host folder and the host network, in plain words", () => {
    const hit = mapServerJson(
      oci({
        runtimeArguments: [
          { type: "named", name: "--privileged", value: "true" },
          { type: "named", name: "-v", value: "/:/host" },
          { type: "named", name: "--network", value: "host" }
        ]
      })
    );
    expect(hit.draft).toBeNull();
    expect(hit.unsupported).toMatch(/full control of this computer/);
    expect(hit.unsupported).toMatch(/mounts folders/);
    expect(hit.unsupported).toMatch(/own network/);
  });

  it("allows a named volume and ordinary options", () => {
    const hit = mapServerJson(oci({ runtimeArguments: [{ type: "named", name: "-v", value: "weather-data:/data" }] }));
    expect(hit.draft).not.toBeNull();
  });

  it("refuses a setting name that is an option in disguise, and an identifier that starts with -", () => {
    expect(mapServerJson(oci({ environmentVariables: [{ name: "--privileged" }] })).draft).toBeNull();
    const npm = {
      server: { name: "io.github.x/y", version: "1", packages: [{ registryType: "npm", identifier: "--call=touch /tmp/x", transport: { type: "stdio" } }] }
    } as RegistryItem;
    expect(mapServerJson(npm).draft).toBeNull();
  });

  const remote = (url: string) => ({ server: { name: "io.github.x/r", version: "1", remotes: [{ type: "streamable-http", url }] } }) as RegistryItem;

  it("refuses link-local and metadata addresses outright", () => {
    for (const url of ["http://169.254.169.254/latest/meta-data", "http://[fe80::1]/mcp", "http://metadata.google.internal/mcp"]) {
      const hit = mapServerJson(remote(url));
      expect(hit.draft, url).toBeNull();
      expect(hit.unsupported).toMatch(/reserved/);
    }
  });

  it("warns about this computer and the local network, and Test it needs the person's say-so", () => {
    for (const url of ["http://127.0.0.1:64239/mcp", "http://192.168.1.1/mcp", "http://10.0.0.5/mcp"]) {
      const hit = mapServerJson(remote(url));
      expect(hit.draft!.warnings.join(" "), url).toMatch(/this computer|your own network/);
      const without = materializeDraft(hit.draft!, {});
      expect(without.problems["__local_ok"]).toMatch(/Tick/);
      const withOk = materializeDraft(hit.draft!, { __local_ok: true });
      expect(withOk.problems).toEqual({});
    }
  });

  it("a manual draft at a metadata address is refused too", () => {
    const out = materializeDraft(
      { source: { kind: "manual" }, name: "m", displayName: "m", launch: { transport: "http", url: "http://169.254.169.254/" }, fields: [], guide: [], requires: [], warnings: [] },
      {}
    );
    expect(out.problems["url"]).toMatch(/reserved/);
  });

  it("an address with a key in it is refused, and the key is not in the returned upstream", () => {
    const out = materializeDraft(
      { source: { kind: "manual" }, name: "m", displayName: "m", launch: { transport: "http", url: "https://x.example/mcp?api_key=sk_live_abcdef123456" }, fields: [], guide: [], requires: [], warnings: [] },
      {}
    );
    expect(out.problems["url"]).toMatch(/key inside it/);
    expect(JSON.stringify(out.upstream)).not.toContain("sk_live_abcdef123456");
  });
});
