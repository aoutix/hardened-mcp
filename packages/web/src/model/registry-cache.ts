import { EgressConfigSchema, EgressGuard, type EgressConfig } from "hmcp-core";
import { catalogRegistryNames, loadCatalog, mapServerJson, type RegistryItem } from "hmcp-gateway";
import type { RegistrySearchResponse } from "../contracts/onboarding.js";

/**
 * Searching the public MCP Registry, live.
 *
 * The list is about 71,000 servers, too many to keep a copy of, so each search
 * is sent to the registry as it is typed (the UI waits for a pause first).
 * What leaves this computer is the search words and a page cursor, and
 * nothing else: no cookie, no referer, a generic User-Agent, through an
 * EgressGuard that can reach the registry host and no other, GET only.
 *
 * Answers are kept in memory for ten minutes, so paging back and forth or
 * retyping a word does not ask again.
 */

export const REGISTRY_URL = "https://registry.modelcontextprotocol.io";
const USER_AGENT = "hardened-mcp-console";
const PAGE = 30;
const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 100;
const TIMEOUT_MS = 5_000;

export interface RegistrySearchOptions {
  /** The registry's base address; a test points this at a local stub. */
  readonly baseUrl?: string;
  /** Egress overrides, for a local stub (allow_http, block_private_ips...). */
  readonly egress?: Partial<EgressConfig>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export class RegistrySearch {
  private readonly baseUrl: string;
  private readonly guard: EgressGuard;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  /** q + cursor -> answer. A Map keeps insertion order, which makes it a small LRU. */
  private readonly cache = new Map<string, { at: number; value: RegistrySearchResponse }>();
  private catalogNames: Map<string, string> | undefined;

  constructor(options: RegistrySearchOptions = {}) {
    this.baseUrl = (options.baseUrl ?? REGISTRY_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.guard = new EgressGuard(
      EgressConfigSchema.parse({
        allow: [new URL(this.baseUrl).host],
        methods: ["GET"],
        max_body_bytes: 4 * 1024 * 1024,
        timeout_ms: this.timeoutMs,
        ...options.egress
      })
    );
  }

  /**
   * One page of results. An empty query gives the registry's own first page. Never throws.
   * The registry matches names only, so "brave search" finds nothing; with no
   * hits, each word is tried alone (longest first), ranked by all of them.
   */
  async search(query: string, cursor: string | null = null): Promise<RegistrySearchResponse> {
    const first = await this.searchOnce(query, cursor);
    const words = query.trim().split(/\s+/).filter(Boolean);
    if (first.hits.length > 0 || first.problem || cursor || words.length < 2) return first;
    // Longest word first: it is the most telling one. At most three more asks.
    for (const word of [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 3)) {
      const again = await this.searchOnce(word, null, query);
      if (again.hits.length > 0 || again.problem) return again;
    }
    return first;
  }

  private async searchOnce(query: string, cursor: string | null, rankBy: string = query): Promise<RegistrySearchResponse> {
    const q = query.trim().replace(/\s+/g, " ");
    const key = `${q}\u0000${cursor ?? ""}\u0000${rankBy}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < TTL_MS) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit.value;
    }

    const url = new URL(`${this.baseUrl}/v0/servers`);
    if (q) url.searchParams.set("search", q);
    url.searchParams.set("version", "latest");
    url.searchParams.set("limit", String(PAGE));
    if (cursor) url.searchParams.set("cursor", cursor);

    let page: { servers?: unknown[]; metadata?: { nextCursor?: unknown; count?: unknown } };
    try {
      const response = await this.guard.fetch(url.toString(), {
        method: "GET",
        // Nothing about the person: no cookie, no referer, a generic agent.
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      if (response.status !== 200) throw new Error(`it answered ${response.status}`);
      if (response.truncated) throw new Error("its answer was too large");
      page = JSON.parse(response.body.toString("utf8"));
    } catch (err) {
      return {
        hits: [],
        updatedAt: null,
        loading: false,
        total: 0,
        nextCursor: null,
        problem: plainProblem(err)
      };
    }

    this.catalogNames ??= catalogRegistryNames();
    const seen = new Set<string>();
    const hits = [];
    for (const raw of page.servers ?? []) {
      const item = raw as RegistryItem;
      const name = item?.server?.["name"];
      if (typeof name !== "string" || seen.has(name)) continue;
      const official = (item._meta?.["io.modelcontextprotocol.registry/official"] ?? {}) as { isLatest?: unknown; status?: unknown };
      if (official.isLatest === false || official.status === "deleted") continue;
      seen.add(name);
      hits.push(mapServerJson(item, this.catalogNames));
    }
    const ranked = rankHits(hits, rankBy, services());
    const next = page.metadata?.nextCursor;
    const value: RegistrySearchResponse = {
      hits: ranked,
      updatedAt: null,
      loading: false,
      total: ranked.length,
      nextCursor: typeof next === "string" && next !== "" && hits.length > 0 ? next : null
    };
    this.cache.set(key, { at: this.now(), value });
    while (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  async close(): Promise<void> {
    await this.guard.close();
  }
}

/* ------------------------------------------------------------------ ranking */

type Hit = RegistrySearchResponse["hits"][number];

/** A service people already trust by name, from our own catalog: "github" is GitHub. */
export interface Service {
  readonly id: string;
  readonly name: string;
}

let serviceCache: Service[] | undefined;
function services(): Service[] {
  // Only where the catalog entry is the service itself (GitHub's own server), so "git" is not taken for GitHub.
  serviceCache ??= loadCatalog()
    .filter((e) => e.publisher.official)
    .map((e) => ({ id: e.id.split("-")[0]!, name: e.publisher.name }))
    .filter((x) => x.name.toLowerCase().replace(/[^a-z0-9]/g, "").includes(x.id));
  return serviceCache;
}

/** "io.github.github/github-mcp-server" -> owner "github", short "github-mcp-server". */
function parts(name: string): { owner: string; short: string } {
  const slash = name.indexOf("/");
  const ns = slash >= 0 ? name.slice(0, slash) : "";
  const short = (slash >= 0 ? name.slice(slash + 1) : name).toLowerCase();
  const owner = ns.startsWith("io.github.") ? ns.slice("io.github.".length) : ns.split(".").slice(1).join(".") || ns;
  return { owner: owner.toLowerCase(), short };
}

/** The address a hit reaches or the package it runs, to spot the same server listed twice. */
function sameServerKey(h: Hit): string | null {
  const l = h.draft?.launch;
  if (!l) return null;
  return l.transport === "http" ? `url ${l.url}` : `run ${l.command} ${(l.args ?? []).filter((a) => !a.startsWith("-")).join(" ")}`;
}

/**
 * The public list answers alphabetically, and "github" matches every
 * `io.github.*` name, so its first page is proxies and look-alikes. Ranked
 * here instead: our own catalog's entry first, then the service's own
 * publisher, then names that are the words typed, then names that contain
 * them; matching only the `io.github.` prefix counts for nothing. One
 * publisher with many hits keeps its best two near the top. The same server
 * listed twice is shown once. And a server not made by a service but asking
 * for that service's key says so.
 */
export function rankHits(hits: Hit[], query: string, known: readonly Service[] = []): Hit[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const dupes = new Set<string>();
  const kept: Hit[] = [];
  for (const h of hits) {
    const k = sameServerKey(h);
    if (k && dupes.has(k)) continue;
    if (k) dupes.add(k);
    kept.push(withCaution(h, known));
  }
  const score = (h: Hit): number => {
    if (h.catalogId) return 10_000;
    if (!words.length) return 0;
    const { owner, short } = parts(h.name);
    const title = (h.title ?? "").toLowerCase();
    const shortWords = short.replace(/[-_.]+/g, " ");
    let s = 0;
    for (const w of words) {
      if (owner === w || owner.split(/[.-]/)[0] === w) s += 400; // the service's own publisher
      if (short === w || title === w || shortWords.split(" ").includes(w) || title.split(/\s+/).includes(w)) s += 300;
      else if (short.startsWith(w) || title.startsWith(w)) s += 150;
      else if (short.includes(w) || title.includes(w)) s += 80;
      else if (h.description.toLowerCase().includes(w)) s += 20;
    }
    if (!h.draft) s -= 50; // can't be added: below the ones that can
    return s;
  };
  const scored = kept.map((h, i) => ({ h, i, s: score(h) }));
  // A publisher's third and later hits sink below everyone else's.
  const perOwner = new Map<string, number>();
  for (const x of [...scored].sort((a, b) => b.s - a.s || a.i - b.i)) {
    const o = parts(x.h.name).owner;
    const n = (perOwner.get(o) ?? 0) + 1;
    perOwner.set(o, n);
    if (n > 2 && !x.h.catalogId) x.s -= 1_000;
  }
  return scored.sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.h);
}

/** "This isn't made by GitHub, but asks for your GitHub key." */
function withCaution(h: Hit, known: readonly Service[]): Hit {
  if (!h.draft || h.catalogId) return h;
  const { owner } = parts(h.name);
  const keys = h.draft.fields.filter((f) => f.kind === "secret").map((f) => `${f.id} ${f.label} ${f.technical ?? ""} ${f.help ?? ""}`.toLowerCase());
  if (keys.length === 0) return h;
  for (const svc of known) {
    if (owner === svc.id || owner.split(/[.-]/)[0] === svc.id) continue;
    if (!keys.some((k) => k.includes(svc.id))) continue;
    const words = `This isn't made by ${svc.name}, but asks for your ${svc.name} key. Only give it one if you trust who made it.`;
    return { ...h, caution: words, draft: { ...h.draft, warnings: [...h.draft.warnings, words] } } as Hit;
  }
  return h;
}

function plainProblem(err: unknown): string {
  const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError" || /timeout|timed out/i.test(err.message));
  return timedOut
    ? "The public server list did not answer in time. The catalog still works; try the search again in a moment."
    : `The public server list could not be searched (${err instanceof Error ? err.message : String(err)}). The catalog still works; try again later.`;
}
