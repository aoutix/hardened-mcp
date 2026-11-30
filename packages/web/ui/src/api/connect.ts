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
  | "windsurf"
  | "copilot-cli"
  | "antigravity"
  | "antigravity-project"
  | "devin"
  | "devin-project"
  | "junie"
  | "junie-project"
  | "roo-project"
  | "codex"
  | "codex-project";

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
  /** The toolbox it was connected to from this console, when it was. */
  attachedTo?: { gatewayId: string; entryName: string } | null;
  /** How it is connected; only "console" can have servers brought in. Null when the console didn't connect it. */
  connection?: "console" | "adopt" | "entry-missing" | "toolbox-missing" | null;
  /** The servers the app runs itself (its settings, and Claude Desktop's extensions). Names only. */
  servers?: AppServer[];
  /** What an earlier "Bring in servers" brought into the toolbox. */
  imported?: { name: string; upstream: string; source: "config" | "extension" }[];
  /** That bringing-in can be undone. */
  canUndoImport?: boolean;
}

/** One server an app runs itself, as "Bring in servers" lists it. Values never leave the console. */
export interface AppServer {
  /** The entry's name in the app, or the extension's display name. */
  name: string;
  transport: "stdio" | "http" | "sse";
  source: "config" | "extension";
  importable: boolean;
  /** Why it can't be brought in. */
  reason?: string;
  /** The toolbox already has a server that runs the same program or reaches the same address. */
  inToolbox?: string;
  /** The name it would have in the toolbox. */
  upstreamName?: string;
  /** Settings whose values would go into the locked keys (names only). */
  keysLocked: string[];
  /** Its address is on this computer or the local network, which needs confirming. */
  needsLocalHttp: boolean;
  extensionId?: string;
  /** Extensions only: switched on in Claude. */
  enabled?: boolean;
}

export interface ConnectImportResult {
  imported: { name: string; source: "config" | "extension"; upstream: string; tools: number; keysLocked: string[] }[];
  /** Already in the toolbox: only the app's own copy was taken out. */
  takenOut: { name: string; source: "config" | "extension"; upstream: string }[];
  /** Did not connect, so left in the app untouched. */
  failures: { name: string; source: "config" | "extension"; code: string; message: string }[];
  restartHint: string;
  /** Claude Desktop extensions the person switches off in Claude themselves. */
  extensionsToSwitchOff: { id: string; name: string; enabled: boolean }[];
  /** Other apps that run this toolbox, and so get these servers too. */
  otherApps: string[];
  warning: string | null;
}

export interface ConnectImportUndoResult {
  restored: string[];
  missing: string[];
  removed: string[];
  extensions: { id: string; name: string }[];
  keysDeleted: string[];
  keysKept: string[];
  restartHint: string;
  note: string | null;
  warning: string | null;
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
  /** Servers an earlier "Bring in servers" added, which stay in the toolbox. */
  importedKept?: string[];
  importedNote?: string;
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

/** The Claude Code guard's hooks in Claude Code's user settings. Names files, never their contents. */
export interface GuardState {
  installed: boolean;
  /** Our hooks are there but someone has edited them since. */
  changedByHand: boolean;
  settingsPath: string;
  configPath: string | null;
  serverId: string | null;
}

export interface GuardChange {
  installed: boolean;
  changed: boolean;
  settingsPath: string;
  observing?: boolean;
  restartHint: string;
  warning: string | null;
}

/* ------------------------------------------- connect an app in one click */

/** Why a server stays in the app after one click. */
export type LeftKind = "cant-move" | "failed" | "needs-ok" | "project-only" | "off";

/** One server an app has, with what one click would do with it. Names only. */
export interface ConnectAppServer extends AppServer {
  scope: ConnectScope;
  /** One click moves it into the toolbox. */
  auto: boolean;
  /** Why it stays, when it does. */
  kind?: LeftKind;
  why?: string;
  /** The console couldn't tell ahead of time, so it may need an OK rather than move. */
  maybe?: true;
}

/** The toolbox one click would use for an app. */
export interface ConnectAppToolbox {
  id: string;
  label: string;
  /** Its servers, by name in the toolbox. */
  servers: string[];
  /** It has servers of its own: send its id back as `toolbox` to confirm. */
  needsConfirm: boolean;
  /** Only watching (everything runs) or protecting (changes wait for an OK). Null when it can't be read. */
  mode: "watching" | "protecting" | null;
}

export interface ConnectAppInfo {
  /** Stable: "claude-desktop", "claude-code", "codex", ... */
  id: string;
  /** As a person knows it. */
  label: string;
  scope: ConnectScope;
  scopeLabel: string;
  installed: boolean;
  /** Connected from this console, and still running its toolbox. */
  connected: boolean;
  connection: "console" | "adopt" | "entry-missing" | "toolbox-missing" | null;
  /** A one-click connect here can be undone in one click (its note still matches). */
  undoable: boolean;
  /** Connected, but it starts an older copy of the toolbox: what it runs and what connecting again would use. */
  outdated?: { runs: string; current: string } | null;
  /** Null: there is no toolbox yet, and one click makes one (it starts by only watching). */
  toolbox: ConnectAppToolbox | null;
  /** Open right now: advice only. Null when it can't be told. */
  running: boolean | null;
  error: string | null;
  servers: ConnectAppServer[];
}

export interface ConnectApps {
  toolbox: { id: string; label: string; servers: string[] } | null;
  apps: ConnectAppInfo[];
  /** Apps that live in a company's cloud, which a toolbox on this computer can't sit in front of. */
  cloud: { label: string; note: string }[];
}

export interface ConnectAppLeft {
  name: string;
  kind: LeftKind;
  why: string;
}

export interface ConnectAppConnected {
  status: "connected";
  app: string;
  toolbox: { id: string; label: string; created: boolean };
  configPath: string;
  backupPath: string;
  alreadyConnected: boolean;
  /** It was connected, and now starts this copy of the toolbox instead of an older one. */
  refreshed?: { from: string; to: string } | null;
  /** `name` in the app, `upstream` in the toolbox, `tools` it offered when tested. */
  imported: { name: string; upstream: string; tools: number }[];
  /** Already in the toolbox: only the app's own copy was taken out. */
  takenOut: { name: string; upstream: string }[];
  left: ConnectAppLeft[];
  /** HTTPS addresses this click let the toolbox reach, because the servers use them. */
  allowedHosts: string[];
  toolCount: number;
  extensionsToSwitchOff: { id: string; name: string; enabled: boolean }[];
  guard: { settingsPath: string } | null;
  notRecorded: string[];
  restartHint: string;
  otherApps: string[];
  /** One-click Undo is possible: the app's backup and the note of what this did were both saved. */
  undoable: boolean;
  warning: string | null;
}

/** Nothing could be brought in and there is no toolbox yet: nothing was written. */
export interface ConnectAppNeedsServer {
  status: "needs-server";
  app: string;
  left: ConnectAppLeft[];
}

export type ConnectAppResult = ConnectAppConnected | ConnectAppNeedsServer;

/** A 409 from POST /connect/app: the toolbox the page should show and have confirmed. */
export interface ConnectAppToolboxRefusal {
  needs: "toolbox";
  toolbox: { id: string; label: string; servers: string[] } | null;
}

export interface ConnectAppUndoResult {
  app: string;
  restored: string[];
  removed: string[];
  keptInToolbox: string[];
  keysDeleted: string[];
  toolboxDeleted: boolean;
  disconnected: boolean;
  guardRemoved: boolean;
  restartHint: string;
  note: string | null;
  warning: string | null;
}

/** What POST /connect/app is sent: `toolbox` only when the person confirmed that toolbox. */
export function connectAppBody(app: string, opts: { guard?: boolean; toolbox?: string } = {}) {
  return {
    app,
    ...(opts.guard !== undefined ? { guard: opts.guard } : {}),
    ...(opts.toolbox !== undefined ? { toolbox: opts.toolbox } : {}),
    confirm: true as const
  };
}

/* --------------------------------------------------------------- functions */

export const connectApi = {
  /** Whether every Claude Code tool is checked by a toolbox first (all projects). */
  guard: () => call<GuardState>("/api/v1/guard/claude-code?scope=user"),
  setGuard: (install: boolean, serverId: string) =>
    call<GuardChange>("/api/v1/guard/claude-code", post({ scope: "user", serverId, install, confirm: true })),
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
  createGateway: (input: CreateGatewayInput) => call<CreateGatewayResult>("/api/v1/gateways", post(input)),
  /** Tests each chosen server, then moves the ones that connect from the app into its toolbox. */
  importServers: (input: { scope: ConnectScope; names: string[]; extensions: string[]; projectDir?: string; acknowledged?: boolean }) =>
    call<ConnectImportResult>(
      "/api/v1/connect/import",
      post({
        scope: input.scope,
        names: input.names,
        extensions: input.extensions,
        confirm: true,
        ...(input.projectDir ? { projectDir: input.projectDir } : {}),
        ...(input.acknowledged ? { acknowledged: { loosens: true } } : {})
      })
    ),
  undoImport: (scope: ConnectScope, projectDir?: string) =>
    call<ConnectImportUndoResult>("/api/v1/connect/import/undo", post({ scope, confirm: true, ...(projectDir ? { projectDir } : {}) })),
  /** Every app, what it has, and what one click would do with it. Writes nothing. */
  apps: () => call<ConnectApps>("/api/v1/connect/apps"),
  /** One click: the app's servers are tested and moved into a toolbox, and the app is connected to it. */
  connectApp: (app: string, opts: { guard?: boolean; toolbox?: string } = {}) =>
    call<ConnectAppResult>("/api/v1/connect/app", post(connectAppBody(app, opts))),
  /** Undoes one click, and only what it did. */
  undoApp: (app: string) => call<ConnectAppUndoResult>("/api/v1/connect/app/undo", post({ app, confirm: true }))
};
