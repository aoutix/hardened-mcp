/**
 * Catalog, public-list search and pasted instructions. Workstream D.
 *
 * Nothing here writes anything or holds a key: a draft carries field
 * definitions, and a pasted key comes back only in `values` for the form the
 * person is filling in (it was theirs a moment ago, in their own clipboard).
 * It is written to the locked-keys file by install, never by these routes.
 */
import { catalogEntry, draftFromCatalog, loadCatalog, parseSnippet } from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { badRequest, HttpError, notFound, route, type Route } from "../http.js";
import { registryEnabled } from "../model/console-settings.js";
import { RegistrySearch } from "../model/registry-cache.js";
import type { CatalogResponse, DraftResponse, PasteResponse, RegistrySearchResponse } from "../contracts/onboarding.js";

/** The most text a paste may be: a README section, not a whole file. */
const MAX_PASTE = 64 * 1024;

export interface CatalogRouteDeps {
  /** The public-list search; a test passes one pointed at a local stub. */
  readonly registry?: RegistrySearch;
}

let shared: RegistrySearch | undefined;

export function catalogRoutes(_options: ApiOptions, deps: CatalogRouteDeps = {}): Route[] {
  const registry = () => deps.registry ?? (shared ??= new RegistrySearch());

  return [
    route("GET", "/api/v1/catalog", (): CatalogResponse => ({ entries: loadCatalog() })),

    route("GET", "/api/v1/catalog/:id/draft", (ctx): DraftResponse => {
      const entry = catalogEntry(ctx.params["id"]!);
      if (!entry) throw notFound(`There is no server called "${ctx.params["id"]}" in the catalog.`);
      const variant = ctx.query.get("variant") ?? undefined;
      if (variant !== undefined && !entry.variants.some((v) => v.id === variant)) {
        throw notFound(`"${entry.name}" has no option called "${variant}".`);
      }
      return { draft: draftFromCatalog(entry, variant) };
    }),

    route("GET", "/api/v1/registry/search", async (ctx): Promise<RegistrySearchResponse> => {
      if (!registryEnabled()) {
        throw new HttpError(404, "registry-off", "Searching the public server list is switched off in Settings.");
      }
      const q = (ctx.query.get("q") ?? "").slice(0, 200);
      const cursor = (ctx.query.get("cursor") ?? "").slice(0, 512) || null;
      return registry().search(q, cursor);
    }),

    route("POST", "/api/v1/paste", (ctx): PasteResponse => {
      const text = (ctx.body as { text?: unknown } | undefined)?.text;
      if (typeof text !== "string") throw badRequest("Send the pasted text as { text }.");
      if (text.length > MAX_PASTE) throw badRequest("That is too much text. Paste only the part of the README that shows how to set the server up.");
      return parseSnippet(text);
    })
  ];
}
