/**
 * Shared shapes for the "add any server" work. CONTRACT (phase 0): changed
 * only by the supervisor. Implementations live in:
 *   - oauth.ts                 UpstreamTokenSource            (workstream C)
 *   - catalog.ts / draft.ts    CatalogEntry, materializeDraft (workstream D)
 *   - registry-map.ts          mapServerJson                  (workstream D)
 *   - snippet.ts               parseSnippet                   (workstream D)
 *   - upstream-errors.ts       classifyUpstreamError          (workstream B)
 *   - adopt-cli.ts             probeUpstream                  (workstream F exports; E calls)
 */
import type { SecretValue, UpstreamProblem } from "hmcp-core";
import type { Upstream } from "./config.js";

/* ------------------------------------------------------------- sign-in */

/**
 * Where an HTTP upstream's Authorization header comes from when it is
 * configured with `oauth:`. The gateway asks for a header before each request;
 * on a 401 it calls onUnauthorized() once and retries if that returns true.
 */
export interface UpstreamTokenSource {
  /** "Bearer <token>", refreshing first if it is about to expire. */
  header(): Promise<string | undefined>;
  /** Force a refresh after a 401. False when a person must sign in again. */
  onUnauthorized(): Promise<boolean>;
}

/** Thrown by a token source when nobody can fix it but a person signing in. */
export class NeedsSignIn extends Error {
  constructor(readonly secretName: string, reason: string) {
    super(`sign-in for "${secretName}" needs to be done again: ${reason}`);
    this.name = "NeedsSignIn";
  }
}

/* ------------------------------------------------------------- catalog */

export type CatalogCategory = "files" | "developer" | "productivity" | "data" | "web" | "knowledge" | "design";
export type Runtime = "node" | "uv" | "docker" | "python" | "git";

export type FieldKind = "secret" | "folder" | "folders" | "url" | "text" | "choice" | "toggle";

export interface CatalogField {
  id: string;
  kind: FieldKind;
  /** Plain words: "Your GitHub key". */
  label: string;
  help?: string;
  placeholder?: string;
  required?: boolean;
  default?: string | boolean | string[];
  /** choice only. */
  choices?: { value: string; label: string }[];
  validate?: { pattern: string; message: string };
  /** secret only: the env var / header name, shown under "technical". */
  technical?: string;
}

export interface GuideStep {
  title: string;
  /** Plain words, short paragraphs; may contain **bold** and `code`. */
  body: string;
  link?: { label: string; url: string };
  /** Optional illustration path under catalog/images/. */
  image?: string;
}

/**
 * A launch template. String values may contain `{{fields.<id>}}`. A secret
 * field may only appear as `{ field: <id>, prefix? }` -- never inlined into a
 * string -- so it always becomes a `{ secret }` reference.
 * `{{...fields.<id>}}` as a whole args item expands a `folders` field into
 * one argument per folder.
 */
export type TemplateValue = string | { field: string; prefix?: string };

export type LaunchTemplate =
  | {
      transport: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, TemplateValue>;
    }
  | {
      transport: "http";
      url: string;
      headers?: Record<string, TemplateValue>;
      /** Sign in with OAuth instead of a key. */
      oauth?: boolean;
    };

export interface CatalogVariant {
  id: string;
  /** "On this computer" / "GitHub's hosted service". */
  label: string;
  summary?: string;
  launch: LaunchTemplate;
  /** Fields this variant uses (ids from the entry's `fields`). */
  fields?: string[];
  requires?: Runtime[];
}

export interface CatalogEntry {
  id: string;
  name: string;
  category: CatalogCategory;
  /** One sentence in plain words: what it lets the AI do. */
  summary: string;
  /** A few sentences: what it is, what the AI can then do, what it cannot. */
  description?: string;
  publisher: { name: string; official: boolean };
  homepage: string;
  /** The MCP Registry name, so registry results can defer to this entry. */
  registry_name?: string;
  requires?: Runtime[];
  variants: CatalogVariant[];
  fields: CatalogField[];
  guide: GuideStep[];
  /** Rule pack id (packs/<id>.yaml), only when verified against real tool names. */
  pack?: string;
  /** The folders field a filesystem-like pack is bounded to. */
  pack_within_field?: string;
  /** Suggested first thing to ask the AI once connected. */
  try_prompt?: string;
  /** Short words used by search ("files", "repo", "issues"). */
  keywords?: string[];
  /**
   * A harmless call Test it makes after listing the tools, so a wrong key or
   * an unusable place shows up now rather than the first time the AI uses it.
   * Read-only and cheap; a server that needs none has none.
   */
  check?: { tool: string; args: Record<string, unknown> };
}

/* ------------------------------------------------------------- drafts */

/** Where a draft came from, for labelling ("From the public list -- not checked by us"). */
export type DraftSource =
  | { kind: "catalog"; id: string; variant: string }
  | { kind: "registry"; name: string; version?: string }
  | { kind: "paste" }
  | { kind: "manual" };

/**
 * A server the user is filling in: launch template plus fields. Catalog,
 * registry, paste and manual all produce this, and the UI renders one form
 * for all of them.
 */
export interface DraftServer {
  source: DraftSource;
  /** Suggested upstream name (lower-case, digits, underscores). */
  name: string;
  displayName: string;
  launch: LaunchTemplate;
  fields: CatalogField[];
  guide: GuideStep[];
  requires: Runtime[];
  pack?: string;
  pack_within_field?: string;
  /** Plain-words cautions to show before testing. */
  warnings: string[];
}

/** What the user typed. Secret fields carry the value only on the way in. */
export type FieldValues = Record<string, string | boolean | string[]>;

export interface MaterializedDraft {
  /** Ready for gateway.yaml: secret fields are `{ secret }` references. */
  upstream: Upstream;
  /** Values to write to the locked-keys file before the upstream is saved. */
  secretsToCreate: { name: string; label: string; value: string }[];
  /** Secret names the upstream refers to that already exist (re-used). */
  secretsReferenced: string[];
  /** Hosts the network rules must allow (http url host; oauth adds token host later). */
  egressHosts: string[];
  /** True when the url points at this computer or a private network. */
  localNetwork: boolean;
  packId?: string;
  /** Folders a path-bounded pack is limited to. */
  within?: string[];
  /** Field id -> problem, when values are incomplete or invalid. */
  problems: Record<string, string>;
}

/* ------------------------------------------------------------- paste */

export interface ParsedDraft {
  draft: DraftServer;
  /** Values found in the snippet (literal keys go here, never into YAML). */
  values: FieldValues;
}

export interface ParsedSnippet {
  servers: ParsedDraft[];
  /** Plain words: what was ignored and why. */
  warnings: string[];
  /** What the text looked like: "mcpServers JSON", "a command line", ... */
  recognisedAs: string | null;
}

/* ------------------------------------------------------------- registry */

export interface RegistryHit {
  name: string;
  title?: string;
  description: string;
  version: string;
  repository?: string;
  /** When the name matches a catalog entry, the UI opens that instead. */
  catalogId?: string;
  /** Null when the server cannot be used (sse only, unknown package type). */
  draft: DraftServer | null;
  unsupported?: string;
  /**
   * Plain words, when a stranger's server asks for a well-known service's
   * key ("This isn't made by GitHub, but asks for your GitHub key.").
   * Also added to the draft's warnings.
   */
  caution?: string;
}

/* ------------------------------------------------------------- probe */

export type ProbeVerdict = "run" | "ask" | "blocked";

export interface ProbeTool {
  /** The upstream's own name. */
  name: string;
  /** As the AI app will see it: <upstream>__<tool>. */
  exposedName: string;
  title?: string;
  /** Scanned and, if needed, stripped. */
  description: string;
  effect: "read" | "write" | "destructive" | "unknown";
  verdict: ProbeVerdict;
  /** The pack rule that decided it, if any. */
  packRule?: boolean;
  /** Withheld from the AI app, with the reason. */
  withheld?: string;
}

export interface ProbeOutcome {
  ok: boolean;
  problem?: UpstreamProblem;
  tools: ProbeTool[];
  resources: number;
  prompts: number;
  /** Scanner findings in plain words. */
  findings: { severity: "high" | "medium" | "low"; message: string; tool?: string }[];
  /** How long connecting took, ms. */
  elapsedMs: number;
}

export type { SecretValue };
