import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { catalogDir, catalogEntry, fieldsUsedBy, loadCatalog } from "../src/catalog.js";
import { UpstreamSchema } from "../src/config.js";
import type { CatalogField, FieldValues } from "../src/contracts.js";
import { draftFromCatalog, materializeDraft } from "../src/draft.js";
import { loadPacks } from "../src/packs.js";

/**
 * The catalog is what a person with no technical background trusts to be
 * right. Every claim it makes that a test can check is checked here: links,
 * packs against the tool names a real run returned, and that no variant can
 * be filled in so that a key lands in gateway.yaml.
 */

const entries = loadCatalog();
const fixturesDir = join(catalogDir(), "fixtures");

function sampleValue(f: CatalogField): string | boolean | string[] {
  if (f.kind === "toggle") return true;
  if (f.kind === "folders") return ["/tmp/catalog-sample"];
  if (f.kind === "folder") return "/tmp/catalog-sample";
  if (f.kind === "choice") return f.choices![0]!.value;
  if (f.kind === "url") return "https://example.com/mcp";
  const samples: Record<string, string> = {
    token: "github_pat_" + "A".repeat(40),
    api_key: "BSA" + "x".repeat(28),
    database_url: "postgresql://reader:pw@localhost:5432/app",
    timezone: "Europe/London",
    memory_file: "~/mcp-memory.jsonl"
  };
  if (f.id === "token" && f.validate?.pattern.startsWith("^hf_")) return "hf_" + "a".repeat(30);
  return samples[f.id] ?? (f.kind === "secret" ? "secret-sample-value-123456789" : "sample");
}

describe("the catalog", () => {
  it("loads about twenty valid entries with unique ids", () => {
    expect(entries.length).toBeGreaterThanOrEqual(18);
    const ids = entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(catalogEntry("filesystem")?.name).toBe("Files on this computer");
  });

  it("every link is https and every guide has at least two steps", () => {
    for (const e of entries) {
      expect(e.homepage, e.id).toMatch(/^https:\/\//);
      expect(e.guide.length, e.id).toBeGreaterThanOrEqual(2);
      for (const step of e.guide) if (step.link) expect(step.link.url, `${e.id}: ${step.title}`).toMatch(/^https:\/\//);
      expect(e.try_prompt, e.id).toBeTruthy();
      expect(e.keywords?.length, e.id).toBeGreaterThan(0);
    }
  });

  it("never inlines a secret field into a string", () => {
    for (const e of entries) {
      const secrets = new Set(e.fields.filter((f) => f.kind === "secret").map((f) => f.id));
      for (const v of e.variants) {
        for (const use of fieldsUsedBy(v.launch)) {
          if (secrets.has(use.id)) expect(use.how, `${e.id}/${v.id}`).toBe("value");
        }
      }
    }
  });

  it("names a pack only when every tool in it came from a captured run", () => {
    const packs = new Map(loadPacks().map((p) => [p.name, p]));
    for (const e of entries.filter((x) => x.pack)) {
      const pack = packs.get(e.pack!);
      expect(pack, e.id).toBeDefined();
      const file = join(fixturesDir, `${e.id}.tools.json`);
      const fixture = JSON.parse(readFileSync(file, "utf8")) as { tools: { name: string }[] };
      const seen = new Set(fixture.tools.map((t) => t.name));
      for (const tool of Object.keys(pack!.tools)) expect(seen.has(tool), `${e.pack}: ${tool}`).toBe(true);
    }
  });

  it("keeps a fixture only for an entry that exists", () => {
    const ids = new Set(entries.map((e) => e.id));
    for (const f of readdirSync(fixturesDir)) expect(ids.has(f.replace(/\.tools\.json$/, "")), f).toBe(true);
  });

  it("materialises every variant into a valid upstream with no key inside it", () => {
    for (const e of entries) {
      for (const v of e.variants) {
        const draft = draftFromCatalog(e, v.id);
        const values: FieldValues = {};
        for (const f of draft.fields) values[f.id] = sampleValue(f);
        const out = materializeDraft(draft, values, { commandPaths: { npx: "/usr/local/bin/npx" } });
        expect(out.problems, `${e.id}/${v.id}`).toEqual({});
        expect(UpstreamSchema.safeParse(out.upstream).success, `${e.id}/${v.id}`).toBe(true);
        const text = JSON.stringify(out.upstream);
        for (const s of out.secretsToCreate) expect(text.includes(s.value), `${e.id}/${v.id}`).toBe(false);
        for (const f of draft.fields.filter((x) => x.kind === "secret")) {
          expect(text.includes(String(values[f.id])), `${e.id}/${v.id}`).toBe(false);
        }
        if (v.launch.transport === "http") expect(out.egressHosts.length).toBe(1);
      }
    }
  });
});
