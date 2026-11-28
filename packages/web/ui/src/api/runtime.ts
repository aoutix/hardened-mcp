import { ApiError } from "../api";

/*
 * Typed client for the gateway runtime routes: changed tools, gateway.yaml and
 * the managed gateway process. Same conventions as `ui/src/api.ts`: the CSRF
 * header from the `hmcp_csrf` cookie and a JSON content type on every
 * non-GET, and refusals thrown as `ApiError`.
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
    // Carried for the refusals that explain themselves, e.g. `{loosens: [...]}`.
    if (error.detail !== undefined) (err as ApiError & { detail?: unknown }).detail = error.detail;
    throw err;
  }
  return body as T;
}

const base = (id: string) => `/api/v1/servers/${encodeURIComponent(id)}`;
const send = (method: string, body: unknown = {}): RequestInit => ({ method, body: JSON.stringify(body) });

/* --------------------------------------------------------------- changed tools */

export interface ToolContract {
  effect: "read" | "write" | "destructive" | null;
  description: string;
  inputSchema: unknown;
  annotations: unknown;
}

export interface ToolChange {
  tool: string;
  pinnedAt: number;
  pinnedBy: string;
  wasDigest: string;
  nowDigest: string;
  /** Which parts changed: "effect", "description", "input schema", "annotations". */
  changes: string[];
  /** False when the old contract was never kept, so `changes` is empty and `was` null. */
  previousKnown: boolean;
  was: ToolContract | null;
  now: ToolContract;
  /** Taken off the menu because on_tool_change is deny. */
  withheld: boolean;
  detectedAt: number;
}

export interface Pin {
  tool: string;
  digest: string;
  pinnedAt: number;
  pinnedBy: string;
}

export interface ToolChanges {
  /** A gateway is announcing itself; only then can changes be accepted. */
  live: boolean;
  onToolChange: "warn" | "deny";
  changed: ToolChange[];
  pins: Pin[];
}

export interface AcceptResult {
  accepted: string[];
  /** True when a withheld tool was accepted: it is served again after a restart. */
  restartNeeded: boolean;
}

export function getToolChanges(id: string): Promise<ToolChanges> {
  return call(`${base(id)}/tool-changes`);
}

/** Accepts what the gateway reported. Nothing about the contract is sent. */
export function acceptToolChange(id: string, tool: string): Promise<AcceptResult> {
  return call(`${base(id)}/tool-changes/${encodeURIComponent(tool)}/accept`, send("POST"));
}

export function acceptAllToolChanges(id: string): Promise<AcceptResult> {
  return call(`${base(id)}/tool-changes/accept-all`, send("POST"));
}

/* ----------------------------------------------------------------- gateway.yaml */

export type InjectionMode = "strip" | "deny" | "annotate";

/** A literal value, or a reference to the locked-keys file (shown as-is; never a value). */
export type SecretValue = string | { secret: string; prefix?: string };

export interface StdioUpstream {
  name: string;
  transport: "stdio";
  on_injection?: InjectionMode;
  command: string;
  args?: string[];
  /** Values come back as `keptSecret`; send that marker to keep one unchanged. */
  env?: Record<string, SecretValue>;
  pass_env?: string[];
  cwd?: string;
}

export interface HttpUpstream {
  name: string;
  transport: "http";
  on_injection?: InjectionMode;
  url: string;
  /** Values come back as `keptSecret`; send that marker to keep one unchanged. */
  headers?: Record<string, SecretValue>;
  credential_passthrough?: { enabled?: boolean; header?: string; required?: boolean; session?: "shared" };
  /** Signed in with OAuth; tokens are in the locked-keys file under this name. */
  oauth?: { secret: string };
}

export type Upstream = StdioUpstream | HttpUpstream;

export interface GatewayConfig {
  version: 1;
  name: string;
  policy: string | Record<string, unknown>;
  upstreams: Upstream[];
  connect_timeout_ms: number;
  on_injection: InjectionMode;
  injection_overrides: Record<string, InjectionMode | "accept">;
  namespace: boolean;
  policy_reload: boolean;
  policy_writes: boolean;
  max_tool_name_length?: number;
  notify?: boolean;
  policy_overrides: boolean;
}

export type GatewaySettingPath =
  | "name"
  | "connect_timeout_ms"
  | "on_injection"
  | "injection_overrides"
  | "namespace"
  | "policy_reload"
  | "max_tool_name_length"
  | "notify";

export interface GatewayFileView {
  /** Null for a file the gateway can load. See `BrokenGatewayFileView`. */
  broken: null;
  path: string;
  /** The file as written, with each header and env value replaced by `keptSecret`. */
  text: string;
  config: GatewayConfig;
  /** Send back as `expectedDigest`. */
  digest: string;
  policyInline: boolean;
  /** Non-empty when the running gateway started before the file last changed. */
  restartNeededFor: string[];
  settings: GatewaySettingPath[];
  /** `policy_writes` and `policy_overrides`: shown, never editable here. */
  guarded: { policy_writes: boolean; policy_overrides: boolean };
  keptSecret: string;
}

export interface GatewayWriteResult {
  digest: string;
  previousDigest: string;
  config: GatewayConfig;
  /** What the change loosened, as confirmed. */
  loosens: string[];
  /**
   * False when a running gateway will apply the change live (only its server
   * list changed and it watches its file); true when it needs a restart.
   */
  restartNeeded: boolean;
  running: boolean;
  warning: string | null;
}

export interface Acknowledged {
  /** Required when the change lets more through; a 422 carries `detail.loosens` otherwise. */
  loosens?: boolean;
}

export interface DiffLine {
  op: " " | "+" | "-";
  line: string;
}

export interface GatewayFilePreview {
  valid: boolean;
  error: string | null;
  diff: DiffLine[];
  loosens: string[];
  digest: string;
}

/**
 * A gateway.yaml the gateway cannot load, shown so it can be repaired.
 *
 * Only the raw editor works on it: `previewGatewayFile` and `saveGatewayFile`
 * repair it, and a save always needs `{loosens: true}`, because what a repair
 * lets through cannot be compared with a file that never loaded. `text` is
 * null when the file is not YAML at all; that one has to be fixed by hand.
 */
export interface BrokenGatewayFileView {
  /** What is wrong, in the gateway's words. */
  broken: string;
  path: string;
  text: string | null;
  config: null;
  digest: string;
  policyInline: false;
  restartNeededFor: [];
  settings: GatewaySettingPath[];
  guarded: Record<string, never>;
  keptSecret: string;
}

export function getGatewayFile(id: string): Promise<GatewayFileView | BrokenGatewayFileView> {
  return call(`${base(id)}/gateway`);
}

/** `value: null` removes the setting, putting its default back. */
export function setGatewaySetting(
  id: string,
  path: GatewaySettingPath,
  value: unknown,
  expectedDigest: string,
  acknowledged?: Acknowledged
): Promise<GatewayWriteResult> {
  return call(
    `${base(id)}/gateway/setting`,
    send("PUT", { path, value, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
  );
}

export function addUpstream(
  id: string,
  upstream: Upstream,
  expectedDigest: string,
  acknowledged?: Acknowledged
): Promise<GatewayWriteResult> {
  return call(
    `${base(id)}/gateway/upstreams`,
    send("POST", { upstream, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
  );
}

/** The name cannot change; remove and add instead. */
export function updateUpstream(
  id: string,
  name: string,
  upstream: Upstream,
  expectedDigest: string,
  acknowledged?: Acknowledged
): Promise<GatewayWriteResult> {
  return call(
    `${base(id)}/gateway/upstreams/${encodeURIComponent(name)}`,
    send("PUT", { upstream, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
  );
}

export function removeUpstream(id: string, name: string, expectedDigest: string): Promise<GatewayWriteResult> {
  return call(
    `${base(id)}/gateway/upstreams/${encodeURIComponent(name)}?expectedDigest=${encodeURIComponent(expectedDigest)}`,
    { method: "DELETE" }
  );
}

export function previewGatewayFile(id: string, text: string): Promise<GatewayFilePreview> {
  return call(`${base(id)}/gateway/file/preview`, send("POST", { text }));
}

export function saveGatewayFile(
  id: string,
  text: string,
  expectedDigest: string,
  acknowledged?: Acknowledged
): Promise<GatewayWriteResult> {
  return call(
    `${base(id)}/gateway/file`,
    send("PUT", { text, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
  );
}

/* ---------------------------------------------------------------- the process */

export interface GatewayProcess {
  /** This console started it and can stop it. */
  managed: boolean;
  state: "stopped" | "starting" | "running" | "exited";
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  mode: "http";
  http: { host: string; port: number; url: string | null; tokenRequired: boolean } | null;
  /** The last ~300 lines it wrote. */
  log: string[];
  /** Running, but started by something else (usually an AI app over stdio). */
  externallyRunning: boolean;
  externalPid: number | null;
  /** Plain words for that case: restart the app rather than the gateway. */
  externalHint: string | null;
}

export interface StartOptions {
  port?: number;
  host?: "127.0.0.1" | "::1" | "localhost";
  allowHosts?: string[];
  allowOrigins?: string[];
  /** Generate a bearer token the AI app must send. */
  requireToken?: boolean;
  /** Confirms a start that lets web pages or other host names reach the gateway. Sent beside `http`, not in it. */
  acknowledged?: { loosens: true };
}

export interface StartResult extends GatewayProcess {
  /** Shown once, only on the start that created it; null otherwise. */
  token: string | null;
  warning: string | null;
}

export function getProcess(id: string): Promise<GatewayProcess> {
  return call(`${base(id)}/process`);
}

export function startGateway(id: string, options: StartOptions = {}): Promise<StartResult> {
  const { acknowledged, ...http } = options;
  return call(`${base(id)}/process/start`, send("POST", { http, ...(acknowledged ? { acknowledged } : {}) }));
}

export function stopGateway(id: string): Promise<GatewayProcess & { changed: boolean; warning?: string | null }> {
  return call(`${base(id)}/process/stop`, send("POST"));
}

/** Repeats the last start's options and keeps its token. */
export function restartGateway(id: string): Promise<StartResult> {
  return call(`${base(id)}/process/restart`, send("POST"));
}
