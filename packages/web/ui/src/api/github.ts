import { ApiError } from "../api";
import type { ChangeState } from "../pages/connections/github-words";

/*
 * Typed client for making hmcp the only way to change GitHub: the doors,
 * Claude Code's block, and the toolbox's GitHub server switch and self-check.
 * Same conventions as `ui/src/api.ts`: the CSRF header from the `hmcp_csrf`
 * cookie and a JSON content type on every non-GET, and refusals thrown as
 * `ApiError`.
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
    throw new ApiError(res.status, error.code, error.message);
  }
  return body as T;
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

/* ------------------------------------------------------------------- types */

export type GithubDoorId =
  | "claude-code-terminal"
  | "gh-login"
  | "git-credentials"
  | "env-token"
  | "other-servers"
  | "github-app-access"
  | "claude-connector";

export interface GithubDoorLink {
  label: string;
  url: string;
  /** The button to press once the page is open, in plain words. */
  press: string;
}

export interface GithubDoor {
  id: GithubDoorId;
  label: string;
  /** "unknown": it can't be checked from this computer. "harder": Claude Code's block, never a guarantee. */
  state: "open" | "closed" | "harder" | "unknown";
  detail: string;
  fix: string[];
  undoable?: ("user" | "project")[];
  links?: GithubDoorLink[];
  why?: string;
  /** Closed because the person said so, not because it was checked. */
  confirmed?: boolean;
}

export interface GithubServer {
  gatewayId: string;
  gatewayLabel: string;
  upstream: string;
  /** Which of GitHub's hosted addresses it uses; null for any other GitHub server. */
  access: "readonly" | "changes" | null;
  digest: string;
  /** What a change would meet under the toolbox's settings; null when they can't be read. */
  changes: ChangeState | null;
}

export interface GithubDoors {
  projectDir: string;
  doors: GithubDoor[];
  servers: GithubServer[];
}

export interface GithubSwitchResult {
  changed: boolean;
  rulesWritten: string[];
  note: string | null;
  warning: string | null;
  servers: GithubServer[];
}

export interface GithubCheck {
  lines: { ok: boolean; text: string }[];
  note: string;
}

/* --------------------------------------------------------------- functions */

const server = (s: GithubServer, what: string) =>
  `/api/v1/servers/${encodeURIComponent(s.gatewayId)}/github/${encodeURIComponent(s.upstream)}/${what}`;

export const githubApi = {
  doors: () => call<GithubDoors>("/api/v1/github-doors"),
  /** Adds (close) or removes (undo) the three deny rules in Claude Code's settings for every project. */
  claudeCode: (close: boolean) =>
    call<GithubDoors & { changed: string[]; warning: string | null }>(
      "/api/v1/github-doors/claude-code",
      post({ scope: "user", close, confirm: true })
    ),
  confirm: (door: GithubDoorId, done: boolean) => call<GithubDoors>("/api/v1/github-doors/confirm", post({ door, done })),
  /** Switches a GitHub server to the address that can make changes (allow) or back to only looking. */
  setChanges: (s: GithubServer, allow: boolean) =>
    call<GithubSwitchResult>(server(s, "changes"), post({ allow, expectedDigest: s.digest, confirm: true })),
  check: (s: GithubServer) => call<GithubCheck>(server(s, "check"), post({}))
};
