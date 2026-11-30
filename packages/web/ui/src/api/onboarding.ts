/*
 * Typed client and types for adding servers, signing in, the machine check
 * and the start page. The types are a COPY of the server contracts
 * (packages/gateway/src/contracts.ts, packages/core/src/{live-state,secrets}.ts,
 * packages/web/src/contracts/onboarding.ts) -- the UI cannot import server
 * code. CONTRACT (phase 0): keep identical; changed only by the supervisor.
 */
import { ApiError } from "../api";
import type { SecretValue as _SV, Upstream } from "./runtime";

/* ============================================================ core copies */

export type SecretRef = { secret: string; prefix?: string };
export type SecretValue = string | SecretRef;
export type OAuthStatus = "signed-in" | "needs-sign-in";
export interface SecretSummary {
  name: string;
  kind: "value" | "oauth";
  label?: string;
  status?: OAuthStatus;
  expires_at?: number;
  server_url?: string;
  updated_at: string;
}

/** Why a server is not working, as a code the console turns into words. */
export const UPSTREAM_PROBLEM_CODES = [
  "command-not-found", // the program to start does not exist (npx, docker, a path)
  "runtime-missing", // a known runtime is not installed: node, uv, docker, python
  "runtime-not-running", // installed but not running (Docker Desktop closed)
  "folder-missing", // a folder it was given does not exist
  "secret-missing", // a locked key it refers to is not in the locked-keys file
  "auth-rejected", // the server said the key is wrong (401/403)
  "needs-sign-in", // sign-in expired or was revoked; a person has to sign in again
  "timeout", // it started but never answered
  "egress-refused", // the network rules do not allow its address
  "network", // could not reach it: DNS, refused, reset
  "tls", // its certificate could not be checked
  "exited", // the program started and then quit
  "not-mcp", // something answered, but not an MCP server
  "sse-only", // a remote server that only speaks the old SSE transport
  "unknown"
] as const;
export type UpstreamProblemCode = (typeof UPSTREAM_PROBLEM_CODES)[number];

export interface UpstreamProblem {
  code: UpstreamProblemCode;
  /** One technical sentence, shown under "Details". Never contains a secret value. */
  message: string;
  detail?: {
    /** For runtime-missing / runtime-not-running / command-not-found. */
    runtime?: "node" | "npx" | "uv" | "uvx" | "docker" | "python" | "git" | string;
    command?: string;
    /** For folder-missing. */
    path?: string;
    /** For egress-refused / network / tls. */
    host?: string;
    /** HTTP status, for auth-rejected / not-mcp. */
    status?: number;
    /** For secret-missing / needs-sign-in. */
    secret?: string;
    /** The last few lines the server wrote, secrets not included. */
    stderrTail?: string[];
    exitCode?: number | null;
  };
}

export type UpstreamLiveStateName = "connecting" | "connected" | "failed" | "needs-sign-in" | "stopped";

export interface UpstreamLiveState {
  name: string;
  state: UpstreamLiveStateName;
  problem?: UpstreamProblem;
  /** ISO time of the last state change. */
  since: string;
  /** Connect attempts since the last success. */
  attempts: number;
  /** ISO time of the next automatic retry, when one is scheduled. */
  next_retry_at?: string;
  tool_count: number;
}

/** One gateway process's view. */
export interface LiveConfigStateRow {
  component: string;
  pid: number;
  /** Digest of the gateway.yaml text this process has applied. */
  config_digest: string;
  applied_at: string;
  /** Set when the file changed in a way that cannot be applied live. */
  refusal: string | null;
  upstreams: UpstreamLiveState[];
  /** ISO heartbeat time; a row older than a few seconds is a dead process. */
  heartbeat_at: string;
}

/** A request from the console to a running gateway. */
export interface LiveRequest {
  id: number;
  component: string;
  upstream: string;
  kind: "retry";
  created_at: string;
}


/* ============================================================ gateway copies */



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



/* ============================================================ API shapes */

/* ---------------------------------------------------- catalog (routes/catalog.ts, WS-D) */

/** GET /api/v1/catalog */
export interface CatalogResponse {
  entries: CatalogEntry[];
}
/** GET /api/v1/catalog/:id/draft?variant= */
export interface DraftResponse {
  draft: DraftServer;
}
/** GET /api/v1/registry/search?q=&cursor= -- 404 code "registry-off" when the setting is off. */
export interface RegistrySearchResponse {
  hits: RegistryHit[];
  /** When the local copy of the public list was last refreshed, ISO. */
  updatedAt: string | null;
  /** True while the first download is still running; the UI shows "Getting the list...". */
  loading: boolean;
  total: number;
  nextCursor: string | null;
  /** Plain words when the list could not be downloaded. */
  problem?: string;
}
/** POST /api/v1/paste  { text } */
export type PasteResponse = ParsedSnippet;

/* --------------------------------------------- add a server (routes/servers-add.ts, WS-E) */

/** POST /api/v1/test-server */
export interface TestServerRequest {
  /** The gateway it will join; omitted before the first gateway exists. */
  gatewayId?: string;
  draft: DraftServer;
  values: FieldValues;
  /** Upstream name override. */
  name?: string;
  /**
   * The saved server this one takes the place of, by name: a fix such as
   * "Choose the folder again" sets it up afresh, and saving puts it where the
   * old one was rather than beside it.
   */
  replacing?: string;
}
export interface TestServerResponse {
  /** Pass to install; valid 15 minutes. */
  probeId: string;
  outcome: ProbeOutcome;
  /** The upstream as it will be written (secret fields are references). */
  upstream: unknown;
  /** Hosts the network rules will have to allow. */
  egressHosts: string[];
  /** Field id -> plain problem, when values are invalid (nothing was run). */
  problems: Record<string, string>;
  /**
   * The server refused the test (401) and offers a sign-in (OAuth metadata
   * was found). Send values.__signin to switch the draft to signing in.
   */
  signInAvailable?: boolean;
}

/** POST /api/v1/servers/:id/gateway/install  (id "main" creates the default toolbox if needed) */
export interface InstallRequest {
  probeId: string;
  /** Digests from GET /servers/:id/gateway and its policy; omitted when creating. */
  expected?: { gateway: string; policy: string };
  acknowledged?: { loosens: true };
  /**
   * Only say what saving would loosen, and write nothing: the answer is then
   * { preview: true, loosens: string[] } instead of an InstallResponse.
   */
  preview?: true;
}
export interface InstallResponse {
  gatewayId: string;
  upstreamName: string;
  /** The server's name in plain words, from the draft ("Files on this computer"). */
  displayName?: string;
  /**
   * live: a running gateway picked it up; pending: a gateway is running and has
   * not applied it yet (poll /live); not-running: nothing is running it -- it
   * applies when the AI app next starts the gateway; needs-restart: a running
   * gateway refused to apply it live.
   */
  apply: "live" | "pending" | "not-running" | "needs-restart";
  digests: { gateway: string; policy: string };
  /** True when this call created the gateway. */
  created: boolean;
  /** Plain-words lines: "Changes now wait for you", "Added github.com to allowed addresses". */
  summary: string[];
}
/** 422 body detail when acknowledgement is needed: { needs: "loosens", loosens: string[] } */

/** GET /api/v1/servers/:id/live */
export interface LiveResponse {
  /** Merged across live gateway processes; empty when none is running. */
  upstreams: UpstreamLiveState[];
  processes: Pick<LiveConfigStateRow, "pid" | "config_digest" | "applied_at" | "refusal" | "heartbeat_at">[];
  /** True when a live process has applied the current gateway.yaml. */
  applied: boolean;
  running: boolean;
}
/** POST /api/v1/servers/:id/upstreams/:name/retry  -> 202 {} */

/** POST /api/v1/servers/:id/gateway/secrets/move  { expectedDigest } */
export interface MoveSecretsResponse {
  moved: { upstream: string; key: string; secret: string }[];
  digest: string;
  /** Files that still hold the old values (backups). */
  stillIn: string[];
}

/* ---------------------------------------------------- locked keys (routes/servers-add.ts, WS-E) */

/** GET /api/v1/secrets */
export interface SecretsResponse {
  secrets: (SecretSummary & { usedBy: { gatewayId: string; upstream: string }[] })[];
  path: string;
}
/** POST /api/v1/secrets { name?, label, value } -> { name } ; PUT /secrets/:name { value } ; DELETE /secrets/:name */
export interface CreateSecretRequest {
  name?: string;
  label: string;
  value: string;
}

/* ---------------------------------------------------- sign-in (routes/oauth.ts, WS-C) */

/** POST /api/v1/oauth/start */
export interface OAuthStartRequest {
  serverUrl: string;
  /** The locked-key name the sign-in is stored under. */
  secretName: string;
  label?: string;
  /** Advanced fallback when the provider has no dynamic registration. */
  clientId?: string;
  clientSecret?: string;
}
export interface OAuthStartResponse {
  /** Open this in a new tab. */
  authorizeUrl: string;
  state: string;
  /** Hosts the gateway will need to reach: the server and the token endpoint. */
  hosts: string[];
  provider: string;
}
/** 422 code "no-dynamic-registration" -> the UI asks for an app ID. */

/** POST /api/v1/oauth/complete { state, code?, error?, error_description? } */
export interface OAuthCompleteResponse {
  ok: boolean;
  secretName: string;
  /** Plain words when it failed. */
  problem?: string;
}
/** GET /api/v1/oauth/flows/:state */
export interface OAuthFlowResponse {
  status: "waiting" | "done" | "failed" | "expired";
  secretName: string;
  problem?: string;
}

/* ---------------------------------------------------- system (routes/system.ts, WS-E) */

export interface RuntimeCheck {
  id: Runtime | "npx" | "uvx";
  found: boolean;
  path: string | null;
  version: string | null;
  /** docker: installed but not running. */
  running?: boolean;
  problem?: string;
}
/** GET /api/v1/system/doctor */
export interface DoctorResponse {
  platform: string;
  arch: string;
  checks: RuntimeCheck[];
  /** Folders to put on PATH for AI apps (node, uv, docker...). */
  pathDirs: string[];
}

/** GET /api/v1/fs/dirs?path= */
export interface DirListing {
  path: string;
  parent: string | null;
  dirs: { name: string; path: string; symlinkTo?: string }[];
  truncated: boolean;
  /** Home, Desktop, Documents, Downloads; drive letters on Windows. */
  shortcuts: { label: string; path: string }[];
  /** Plain words when choosing this folder is risky ("every file you have"). */
  warning?: string;
}

/** GET/PUT /api/v1/console/settings */
export interface ConsoleSettings {
  version: 1;
  onboarding: { step: StartStep; done: StartStep[]; dismissed: boolean };
  registry: { enabled: boolean };
}
export type StartStep = "welcome" | "computer" | "server" | "app" | "try" | "protect" | "done";

/* ---------------------------------------------------- connect an app (routes/connect.ts, WS-F) */

/** POST /api/v1/connect/attach */
export interface AttachRequest {
  gatewayId: string;
  scope: string;
  projectDir?: string;
}
export interface AttachResponse {
  configPath: string;
  entryName: string;
  backupPath: string;
  alreadyConnected: boolean;
  /** It was connected, and now starts this copy of the toolbox instead of an older one. */
  refreshed?: { from: string; to: string } | null;
  /** It was connected through an entry that starts something else, so that was left as it is. */
  leftAsIs?: string | null;
  restartHint: string;
}

/* ============================================================ client */

function csrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)hmcp_csrf=([^;]+)/);
  return match?.[1] ?? "";
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...((init.headers as Record<string, string>) ?? {}) };
  if (init.method && init.method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrfToken();
  }
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const error = body?.error ?? { code: "unknown", message: res.statusText };
    const err = new ApiError(res.status, error.code, error.message);
    if (error.detail !== undefined) (err as ApiError & { detail?: unknown }).detail = error.detail;
    throw err;
  }
  return body as T;
}

const send = (method: string, body: unknown = {}): RequestInit => ({ method, body: JSON.stringify(body) });
const enc = encodeURIComponent;
const qs = (q: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

/**
 * What an add-server flow on the page is doing, told by the calls it makes:
 * a server's setup was opened, Test it started, a save came back. The guide
 * around the flow listens, so it can ask before Skip throws a test away and
 * enable Continue as soon as the server is saved. Nothing else listens.
 */
export type AddServerActivity =
  | { kind: "opened" }
  | { kind: "testing" }
  | { kind: "installed"; result: InstallResponse }
  /** Back at the list of servers ("Choose another server"): nothing is being set up any more. */
  | { kind: "picker" };
const addServerListeners = new Set<(a: AddServerActivity) => void>();
export function watchAddServer(listener: (a: AddServerActivity) => void): () => void {
  addServerListeners.add(listener);
  return () => void addServerListeners.delete(listener);
}
/** Said by the add flow itself, for a step that makes no call. */
export function tellAddServer(a: AddServerActivity): void {
  tell(a);
}
function tell(a: AddServerActivity): void {
  for (const l of [...addServerListeners]) {
    try {
      l(a);
    } catch {
      // A listener's trouble is not the call's.
    }
  }
}

export const onboardingApi = {
  /* catalog */
  catalog: () => call<CatalogResponse>("/api/v1/catalog"),
  catalogDraft: (id: string, variant?: string) =>
    call<DraftResponse>(`/api/v1/catalog/${enc(id)}/draft${qs({ variant })}`).then((r) => {
      tell({ kind: "opened" });
      return r;
    }),
  registrySearch: (q: string, cursor?: string) => call<RegistrySearchResponse>(`/api/v1/registry/search${qs({ q, cursor })}`),
  paste: (text: string) => call<PasteResponse>("/api/v1/paste", send("POST", { text })),

  /* add a server */
  testServer: (req: TestServerRequest) => {
    tell({ kind: "testing" });
    return call<TestServerResponse>("/api/v1/test-server", send("POST", req));
  },
  install: (gatewayId: string, req: InstallRequest) =>
    call<InstallResponse>(`/api/v1/servers/${enc(gatewayId)}/gateway/install`, send("POST", req)).then((r) => {
      if (!req.preview) tell({ kind: "installed", result: r });
      return r;
    }),
  live: (gatewayId: string) => call<LiveResponse>(`/api/v1/servers/${enc(gatewayId)}/live`),
  retry: (gatewayId: string, upstream: string) =>
    call<Record<string, never>>(`/api/v1/servers/${enc(gatewayId)}/upstreams/${enc(upstream)}/retry`, send("POST")),
  moveSecrets: (gatewayId: string, expectedDigest: string) =>
    call<MoveSecretsResponse>(`/api/v1/servers/${enc(gatewayId)}/gateway/secrets/move`, send("POST", { expectedDigest })),

  /* locked keys */
  secrets: () => call<SecretsResponse>("/api/v1/secrets"),
  createSecret: (req: CreateSecretRequest) => call<{ name: string }>("/api/v1/secrets", send("POST", req)),
  replaceSecret: (name: string, value: string) => call<{ name: string }>(`/api/v1/secrets/${enc(name)}`, send("PUT", { value })),
  deleteSecret: (name: string) => call<Record<string, never>>(`/api/v1/secrets/${enc(name)}`, { method: "DELETE", headers: { "X-HMCP-CSRF": csrfToken() } }),

  /* sign-in */
  oauthStart: (req: OAuthStartRequest) => call<OAuthStartResponse>("/api/v1/oauth/start", send("POST", req)),
  oauthComplete: (body: { state: string; code?: string; error?: string; error_description?: string }) =>
    call<OAuthCompleteResponse>("/api/v1/oauth/complete", send("POST", body)),
  oauthFlow: (state: string) => call<OAuthFlowResponse>(`/api/v1/oauth/flows/${enc(state)}`),

  /* system */
  doctor: () => call<DoctorResponse>("/api/v1/system/doctor"),
  dirs: (path?: string) => call<DirListing>(`/api/v1/fs/dirs${qs({ path })}`),
  settings: () => call<ConsoleSettings>("/api/v1/console/settings"),
  saveSettings: (s: ConsoleSettings) => call<ConsoleSettings>("/api/v1/console/settings", send("PUT", s)),

  /* connect an app */
  attach: (req: AttachRequest) => call<AttachResponse>("/api/v1/connect/attach", send("POST", req))
};
