/**
 * What a running gateway says about each of its servers, so the console can
 * show "connected", "failing because ..." or "sign in again" -- and know when
 * a change written to gateway.yaml has actually been applied.
 *
 * Every gateway process writes its own row (several AI apps can each run one
 * for the same gateway.yaml) on its heartbeat. Rows live in the approvals
 * database next to `runtime_state`, created with IF NOT EXISTS so no
 * migration is needed.
 *
 * CONTRACT (phase 0). Types and SQL are fixed; the read/write methods on
 * ApprovalStore are implemented by workstream A.
 */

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

export const LIVE_STATE_SQL = `
CREATE TABLE IF NOT EXISTS live_config_state (
  component     TEXT NOT NULL,
  pid           INTEGER NOT NULL,
  config_digest TEXT NOT NULL,
  applied_at    TEXT NOT NULL,
  refusal       TEXT,
  upstreams     TEXT NOT NULL,
  heartbeat_at  TEXT NOT NULL,
  PRIMARY KEY (component, pid)
);
CREATE TABLE IF NOT EXISTS live_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  component  TEXT NOT NULL,
  upstream   TEXT NOT NULL,
  kind       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** A row whose heartbeat is older than this belongs to a process that is gone. */
export const LIVE_STATE_STALE_MS = 10_000;

/** Whether a row's heartbeat is recent enough that its process is still running. */
export function liveStateFresh(row: Pick<LiveConfigStateRow, "heartbeat_at">, now = Date.now()): boolean {
  const beat = Date.parse(row.heartbeat_at);
  return Number.isFinite(beat) && now - beat <= LIVE_STATE_STALE_MS;
}
