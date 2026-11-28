import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mapServerJson, type RegistryItem } from "hmcp-gateway";
import { rankHits } from "../src/model/registry-cache.js";

/*
 * UT5 P1 / UT3 P2: the public list answers alphabetically, so "github" gave
 * proxies that ask for a GitHub token first and GitHub's own server nowhere
 * on page one. The page below has the shape of that answer.
 */
const page = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "registry-search-github.json"), "utf8")) as { servers: RegistryItem[] };
const services = [{ id: "github", name: "GitHub" }];

describe("ranking the public list", () => {
  it("puts GitHub's own server first, de-duplicates, and sinks one publisher's flood", () => {
    const hits = page.servers.map((s) => mapServerJson(s));
    const ranked = rankHits(hits, "github", services);
    expect(ranked[0]!.name).toBe("io.github.github/github-mcp-server");
    // Two names for the same address: one is shown.
    expect(ranked.filter((h) => h.name.startsWith("ai.agentapi")).length).toBe(1);
    // Matching only the io.github. prefix counts for nothing.
    const names = ranked.map((h) => h.name);
    expect(names.indexOf("io.github.0bkevin/cinve")).toBeGreaterThan(names.indexOf("io.github.someone/github-helper"));
    // smithery has four; its third and fourth come after everyone else that matches.
    const smithery = names.map((n, i) => (n.startsWith("ai.smithery/") ? i : -1)).filter((i) => i >= 0);
    expect(smithery.slice(2).every((i) => i > names.indexOf("io.github.someone/github-helper"))).toBe(true);
  });

  it("puts our own catalog's entry above everything", () => {
    const hits = page.servers.map((s) => mapServerJson(s, new Map([["io.github.github/github-mcp-server", "github"]])));
    expect(rankHits(hits, "smithery", services)[0]!.catalogId).toBe("github");
  });

  it("says when a server not made by GitHub asks for a GitHub key, and not for GitHub's own", () => {
    const ranked = rankHits(page.servers.map((s) => mapServerJson(s)), "github", services);
    const helper = ranked.find((h) => h.name === "io.github.someone/github-helper")!;
    expect((helper as { caution?: string }).caution).toBe("This isn't made by GitHub, but asks for your GitHub key. Only give it one if you trust who made it.");
    expect(helper.draft!.warnings.join(" ")).toMatch(/isn't made by GitHub/);
    // A proxy whose key field only says so in its description is caught too.
    expect((ranked.find((h) => h.name === "ai.smithery/smithery-ai-github") as { caution?: string }).caution).toMatch(/isn't made by GitHub/);
    const own = ranked.find((h) => h.name === "io.github.github/github-mcp-server")!;
    expect((own as { caution?: string }).caution).toBeUndefined();
  });
});
