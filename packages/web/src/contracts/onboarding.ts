/**
 * The console API for adding servers, signing in, the machine check and the
 * start page. CONTRACT (phase 0): changed only by the supervisor. The UI keeps
 * a copy of these types in ui/src/api/onboarding.ts (the UI cannot import
 * server code); keep the two identical.
 *
 * Every route is under /api/v1 and needs the console session + CSRF header,
 * like the rest. No response ever carries a secret value.
 */
import type {
  CatalogEntry,
  DraftServer,
  FieldValues,
  ParsedSnippet,
  ProbeOutcome,
  RegistryHit,
  Runtime
} from "hmcp-gateway";
import type { LiveConfigStateRow, SecretSummary, UpstreamLiveState } from "hmcp-core";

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
  platform: NodeJS.Platform;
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
  restartHint: string;
}
