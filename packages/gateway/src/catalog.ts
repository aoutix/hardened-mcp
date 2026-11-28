/**
 * The curated catalog: packages/gateway/catalog/*.yaml, one file per server.
 *
 * Each entry is what a person with no technical background sees when they
 * pick a server: what it lets the AI do, a numbered guide with links to the
 * exact pages, and the fields to fill in. The launch template underneath is
 * only ever turned into an upstream by `materializeDraft`, so the rules about
 * keys (a secret field never inlined into a string) are checked here, at load
 * time, rather than trusted to every author.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { CatalogEntry } from "./contracts.js";

const ID = /^[a-z0-9][a-z0-9-]*$/;
const httpsUrl = z.string().url().refine((u) => u.startsWith("https://"), { message: "links must be https" });

const FieldSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_]*$/),
    kind: z.enum(["secret", "folder", "folders", "url", "text", "choice", "toggle"]),
    label: z.string().min(1),
    help: z.string().optional(),
    placeholder: z.string().optional(),
    required: z.boolean().optional(),
    default: z.union([z.string(), z.boolean(), z.array(z.string())]).optional(),
    choices: z.array(z.object({ value: z.string(), label: z.string().min(1) }).strict()).optional(),
    validate: z
      .object({ pattern: z.string().min(1), message: z.string().min(1) })
      .strict()
      .refine(
        (v) => {
          try {
            new RegExp(v.pattern);
            return true;
          } catch {
            return false;
          }
        },
        { message: "validate.pattern is not a valid regular expression" }
      )
      .optional(),
    technical: z.string().optional()
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.kind === "choice" && (!f.choices || f.choices.length === 0)) {
      ctx.addIssue({ code: "custom", message: `field "${f.id}" is a choice with no choices` });
    }
    // A default key would ship a secret in the package.
    if (f.kind === "secret" && f.default !== undefined) {
      ctx.addIssue({ code: "custom", message: `secret field "${f.id}" cannot have a default` });
    }
  });

const TemplateValueSchema = z.union([
  z.string(),
  z.object({ field: z.string().min(1), prefix: z.string().max(32).optional() }).strict()
]);

const LaunchSchema = z.discriminatedUnion("transport", [
  z
    .object({
      transport: z.literal("stdio"),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), TemplateValueSchema).optional()
    })
    .strict(),
  z
    .object({
      transport: z.literal("http"),
      url: z.string().min(1),
      headers: z.record(z.string(), TemplateValueSchema).optional(),
      oauth: z.boolean().optional()
    })
    .strict()
]);

const RuntimeSchema = z.enum(["node", "uv", "docker", "python", "git"]);

const VariantSchema = z
  .object({
    id: z.string().regex(ID),
    label: z.string().min(1),
    summary: z.string().optional(),
    launch: LaunchSchema,
    fields: z.array(z.string()).optional(),
    requires: z.array(RuntimeSchema).optional()
  })
  .strict();

const GuideStepSchema = z
  .object({
    title: z.string().min(1),
    body: z.string().min(1),
    link: z.object({ label: z.string().min(1), url: httpsUrl }).strict().optional(),
    image: z.string().optional()
  })
  .strict();

export const CatalogEntrySchema = z
  .object({
    id: z.string().regex(ID),
    name: z.string().min(1),
    category: z.enum(["files", "developer", "productivity", "data", "web", "knowledge", "design"]),
    summary: z.string().min(1),
    description: z.string().optional(),
    publisher: z.object({ name: z.string().min(1), official: z.boolean() }).strict(),
    homepage: httpsUrl,
    registry_name: z.string().optional(),
    requires: z.array(RuntimeSchema).optional(),
    variants: z.array(VariantSchema).min(1),
    fields: z.array(FieldSchema).default([]),
    guide: z.array(GuideStepSchema).min(2),
    pack: z.string().optional(),
    pack_within_field: z.string().optional(),
    try_prompt: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    /*
     * A harmless call Test it makes after listing the tools, so a wrong key
     * or an unusable place shows up now rather than the first time the AI
     * uses it. Read-only and cheap; a server that needs none has none.
     */
    check: z
      .object({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()).default({}) })
      .strict()
      .optional()
  })
  .strict()
  .superRefine((e, ctx) => {
    const fields = new Map(e.fields.map((f) => [f.id, f]));
    if (fields.size !== e.fields.length) ctx.addIssue({ code: "custom", message: "field ids must be unique" });
    const variantIds = new Set(e.variants.map((v) => v.id));
    if (variantIds.size !== e.variants.length) ctx.addIssue({ code: "custom", message: "variant ids must be unique" });

    for (const v of e.variants) {
      const declared = new Set(v.fields ?? []);
      for (const id of declared) {
        if (!fields.has(id)) ctx.addIssue({ code: "custom", message: `variant "${v.id}" lists unknown field "${id}"` });
      }
      for (const used of fieldsUsedBy(v.launch)) {
        const f = fields.get(used.id);
        if (!f) {
          ctx.addIssue({ code: "custom", message: `variant "${v.id}" uses unknown field "${used.id}"` });
          continue;
        }
        if (!declared.has(used.id)) {
          ctx.addIssue({ code: "custom", message: `variant "${v.id}" uses field "${used.id}" without listing it` });
        }
        /*
         * A key inlined into a string would land in gateway.yaml as text. It
         * may only appear as a `{ field }` value, which becomes `{ secret }`.
         */
        if (f.kind === "secret" && used.how === "inline") {
          ctx.addIssue({ code: "custom", message: `variant "${v.id}" inlines secret field "${used.id}" into a string` });
        }
        if (used.how === "spread" && f.kind !== "folders") {
          ctx.addIssue({ code: "custom", message: `variant "${v.id}" spreads "${used.id}", which is not a folders field` });
        }
      }
      if (v.launch.transport === "http" && v.launch.oauth) {
        const auth = Object.keys(v.launch.headers ?? {}).some((h) => h.toLowerCase() === "authorization");
        if (auth) ctx.addIssue({ code: "custom", message: `variant "${v.id}" signs in and also sets an authorization header` });
      }
    }
    if (e.pack_within_field) {
      const f = fields.get(e.pack_within_field);
      if (!f || (f.kind !== "folders" && f.kind !== "folder")) {
        ctx.addIssue({ code: "custom", message: "pack_within_field must name a folder or folders field" });
      }
    }
  });

/** Every `{{fields.x}}`, `{{...fields.x}}` and `{ field: x }` in a launch template. */
export function fieldsUsedBy(launch: z.infer<typeof LaunchSchema> | CatalogEntry["variants"][number]["launch"]): {
  id: string;
  how: "inline" | "spread" | "value";
}[] {
  const out: { id: string; how: "inline" | "spread" | "value" }[] = [];
  const scan = (s: string, inArgs: boolean) => {
    const spread = /^\{\{\.\.\.fields\.([a-z][a-z0-9_]*)\}\}$/.exec(s);
    if (spread && inArgs) {
      out.push({ id: spread[1]!, how: "spread" });
      return;
    }
    for (const m of s.matchAll(/\{\{\s*(\.\.\.)?fields\.([a-z][a-z0-9_]*)\s*\}\}/g)) {
      out.push({ id: m[2]!, how: m[1] ? "spread" : "inline" });
    }
  };
  const value = (v: string | { field: string }) => {
    if (typeof v === "string") scan(v, false);
    else out.push({ id: v.field, how: "value" });
  };
  if (launch.transport === "stdio") {
    scan(launch.command, false);
    for (const a of launch.args ?? []) scan(a, true);
    for (const v of Object.values(launch.env ?? {})) value(v);
  } else {
    scan(launch.url, false);
    for (const v of Object.values(launch.headers ?? {})) value(v);
  }
  return out;
}

/** The catalog folder shipped with the package; the same from src/ and dist/. */
export function catalogDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "catalog");
}

const cache = new Map<string, CatalogEntry[]>();

/** Every entry, validated, sorted by name. Throws naming the file on a bad entry. */
export function loadCatalog(dir: string = catalogDir()): CatalogEntry[] {
  const hit = cache.get(dir);
  if (hit) return hit;
  const entries: CatalogEntry[] = [];
  const seen = new Map<string, string>();
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml")) continue;
    const path = join(dir, file);
    const parsed = CatalogEntrySchema.safeParse(parseYaml(readFileSync(path, "utf8")));
    if (!parsed.success) {
      const why = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`catalog entry ${file} is invalid: ${why}`);
    }
    const entry = parsed.data as CatalogEntry;
    if (`${entry.id}.yaml` !== file) throw new Error(`catalog entry ${file} has id "${entry.id}"; name the file ${entry.id}.yaml`);
    const twin = seen.get(entry.id);
    if (twin) throw new Error(`catalog entries ${twin} and ${file} share the id "${entry.id}"`);
    seen.set(entry.id, file);
    entries.push(entry);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  cache.set(dir, entries);
  return entries;
}

/** A catalog entry's check call (see the schema above). */
export interface CatalogCheck {
  tool: string;
  args: Record<string, unknown>;
}

/** The check call our own catalog sets for an entry, or undefined. Never taken from a request. */
export function catalogCheck(id: string, dir: string = catalogDir()): CatalogCheck | undefined {
  return (catalogEntry(id, dir) as (CatalogEntry & { check?: CatalogCheck }) | undefined)?.check;
}

export function catalogEntry(id: string, dir: string = catalogDir()): CatalogEntry | undefined {
  return loadCatalog(dir).find((e) => e.id === id);
}

/** registry_name -> catalog id, so a public-list result can open the curated entry instead. */
export function catalogRegistryNames(dir: string = catalogDir()): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of loadCatalog(dir)) if (e.registry_name) map.set(e.registry_name, e.id);
  return map;
}
