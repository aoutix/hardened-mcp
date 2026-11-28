import { ApiError } from "../api";

/*
 * Typed client for connecting AI apps (adopt), undoing a connection, and
 * creating a gateway from nothing. Same conventions as `ui/src/api.ts`: the
 * CSRF header from the `hmcp_csrf` cookie and a JSON content type on every
 * non-GET, and refusals thrown as `ApiError`.
 *
 * A refused apply carries `detail: { blocking: string[], report: ConnectPlan }`,
 * so the wizard can show why without asking again.
 */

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

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

/* ------------------------------------------------------------------- types */

export type ConnectScope =
  | "project"
  | "local"
  | "user"
  | "claude-desktop"
  | "cursor-project"
  | "cursor-user"
  | "vscode-project"
  | "vscode-user"
  | "windsurf";

export interface ConnectClient {
  scope: ConnectScope;
  /** Plain, e.g. "Claude Code — this project". */
  label: string;
  /** The app, e.g. "Cursor (all projects)". */
  client: string;
  path: string;
  /** Where in the file the servers sit, e.g. `mcpServers`. */
  where: string;
  exists: boolean;
  serverCount: number;
  alreadyAdopted: boolean;
  canRevert: boolean;
  /** The file lives in the project folder, so changes with `projectDir`. */
  projectScoped: boolean;
  error: string | null;
  /** The app's config folder exists on this computer. */
  installed?: boolean;
  /** A toolbox can be connected to it in one click, even with no servers yet. */
  canAttach?: boolean;
}

export interface ConnectClients {
  /** The project folder the project-scoped paths were resolved against. */
  projectDir: string;
  clients: ConnectClient[];
}

export interface ConnectOptions {
  scope: ConnectScope;
  /** Absolute. Defaults on the server to the folder the console was started from. */
  projectDir?: string;
  /** Name in the app's config -> name in the gateway (lower-case letters, digits, underscores). */
  rename?: Record<string, string>;
  gatewayName?: string;
  /** What the gateway is called in the app's config. Default `hmcp`. */
  entryName?: string;
  posture?: "read-only" | "approve-writes" | "locked";
  /** Default observe (watch-only). */
  mode?: "observe" | "enforce";
  onUnclassified?: "deny" | "approve";
  /** Ready-made rules for servers adopt recognises. Default on. */
  packs?: boolean;
  /** Claude Code scopes only, and only while protecting. */
  clientAllow?: boolean;
  /** Writes secret values into gateway.yaml. Off by default. */
  copyEnv?: boolean;
  allowLocalHttp?: boolean;
  strictEgress?: boolean;
  relativeConfig?: boolean;
  /** Absolute folder for gateway.yaml and policy.yaml. */
  outDir?: string;
  /** Add to the console. Default on. */
  register?: boolean;
  id?: string;
}

export type ConnectVerdict = "run" | "ask" | "blocked" | "hidden";

export interface ConnectTool {
  name: string;
  upstream: string;
  effect: "read" | "write" | "destructive" | null;
  effectSource: string;
  hidden: boolean;
  injection: { patternIds: string[]; action: string } | null;
  /** What enforcement would do; under watch-only nothing is refused yet. */
  verdict: ConnectVerdict;
  /** A ready-made rule's id, `defaults.on_unclassified`, `defaults.mode` or `on_injection`. */
  decidedBy: string;
}

export interface ConnectUpstream {
  name: string;
  originalName: string;
  transport: "stdio" | "http";
  command: string | null;
  args: string[];
  url: string | null;
  /** Names only; values never leave the server. */
  envNames: string[];
  passEnv: string[];
  headerNames: string[];
  warnings: string[];
  alreadyFronted: boolean;
}

export interface ConnectPackRule {
  id: string;
  match: string;
  effect: string;
  decision: string;
  on_violation?: string;
  unknown_args?: string;
  args?: Record<string, { within: string | string[] }>;
}

export interface ConnectPack {
  packName: string;
  packLabel: string;
  upstreamName: string;
  rules: ConnectPackRule[];
  unmatched: string[];
  skippedBounds: string[];
}

export interface ConnectPlan {
  scope: ConnectScope;
  client: string;
  clientConfigPath: string;
  where: string;
  status: "ready" | "already-adopted" | "nothing-to-wrap" | "probe-failed";
  existingGateway: { entryName: string; configPath: string | null; upstreams: string[] } | null;
  serversFound: string[];
  upstreams: ConnectUpstream[];
  skipped: { name: string; reason: string; remedy: string }[];
  malformed: { name: string; message: string }[];
  gatewayEnvNames: string[];
  egressAllow: string[];
  starting: {
    posture: "read-only" | "approve-writes" | "locked";
    mode: "observe" | "enforce";
    onUnclassified: "deny" | "approve";
    entryName: string;
    gatewayName: string;
  } | null;
  tools: ConnectTool[];
  withheld: { name: string; upstream: string; reason: string }[];
  namesTooLong: { name: string; clientName: string; length: number; limit: number; upstream: string }[];
  probeFailures: { upstream: string; message: string }[];
  findings: { ruleId: string; severity: string; title: string; message: string; fix: string }[];
  packs: ConnectPack[];
  clientAllow: { path: string; rule: string; alreadyAllowed: boolean; willAdd: boolean } | null;
  files: {
    gatewayConfig: string;
    policy: string;
    policyKept: boolean;
    clientConfig: string;
    wholeFileBackup: string | null;
    backupRecord: string;
    clientSettings: string | null;
    registry: string | null;
  } | null;
  warnings: string[];
  /** Why applying would be refused. Empty means it would go ahead. */
  blocking: string[];
  applied: null;
}

export interface ConnectApplied {
  configPath: string | null;
  policyPath: string | null;
  policyKept: boolean;
  clientConfigPath: string;
  replaced: string[];
  wholeFileBackup: string | null;
  backupRecord: string;
  registryId: string | null;
  clientAllowAdded: { path: string; rule: string } | null;
  literalSecretsInBackup: boolean;
}

export interface ConnectApplyResult extends Omit<ConnectPlan, "applied"> {
  applied: ConnectApplied;
  /** The new gateway's id in the console, to switch to. Null when not registered. */
  registryId: string | null;
  /** Set when the activity log record could not be written. */
  warning: string | null;
}

export interface ConnectRevertResult {
  scope: ConnectScope;
  client: string;
  clientConfigPath: string;
  restored: string[];
  entryMissing: boolean;
  clientAllowRemoved: { path: string; rule: string } | null;
  clientAllowError: string | null;
  registryRemoved: string | null;
  deleted: string[];
  leftInPlace: string[];
  refusedToDelete: { path: string; why: string }[];
  backupRemoved: string;
  warning: string | null;
}

/** One connected server for a new gateway, as gateway.yaml spells it. */
export type NewUpstream =
  | {
      name: string;
      transport: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      pass_env?: string[];
      cwd?: string;
      on_injection?: "strip" | "deny" | "annotate";
    }
  | {
      name: string;
      transport: "http";
      url: string;
      headers?: Record<string, string>;
      credential_passthrough?: { enabled?: boolean; header?: string; required?: boolean };
      on_injection?: "strip" | "deny" | "annotate";
    };

export interface CreateGatewayInput {
  /** Lower-case letters, digits, dashes and underscores; also the folder name. */
  name: string;
  upstreams: NewUpstream[];
  posture?: "read-only" | "approve-writes" | "locked";
  mode?: "observe" | "enforce";
  onUnclassified?: "deny" | "approve";
  /** Absolute. Default `~/.hmcp/gateways/<name>/`. */
  outDir?: string;
  id?: string;
  label?: string;
}

export interface CreateGatewayResult {
  id: string;
  configPath: string;
  policyPath: string;
  warnings: string[];
  warning: string | null;
}

/* --------------------------------------------------------------- functions */

export const connectApi = {
  clients: (projectDir?: string) =>
    call<ConnectClients>(
      `/api/v1/connect/clients${projectDir ? `?projectDir=${encodeURIComponent(projectDir)}` : ""}`
    ),
  /** A dry run: starts each server once to ask what it offers, and writes nothing. */
  plan: (options: ConnectOptions) => call<ConnectPlan>("/api/v1/connect/plan", post(options)),
  apply: (options: ConnectOptions) =>
    call<ConnectApplyResult>("/api/v1/connect/apply", post({ ...options, confirm: true })),
  revert: (scope: ConnectScope, purge: boolean, projectDir?: string) =>
    call<ConnectRevertResult>(
      "/api/v1/connect/revert",
      post({ scope, purge, confirm: true, ...(projectDir ? { projectDir } : {}) })
    ),
  createGateway: (input: CreateGatewayInput) => call<CreateGatewayResult>("/api/v1/gateways", post(input))
};
