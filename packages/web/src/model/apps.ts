import type { Scope } from "hmcp-gateway";
import { LABELS } from "../routes/connect.js";

/**
 * The AI apps the simple picker offers, each with the one place in its
 * settings "Connect" uses unless the person picks another: the app's
 * all-projects file where it has one, since a person choosing an app (not a
 * project) means the app everywhere.
 *
 * Data only. The full list of places, project ones included, stays the
 * connect routes' `LABELS`; this names a default per app and reuses those
 * words for it.
 */

export interface AppChoice {
  /** Stable, for the page and for tests. */
  readonly id: string;
  /** The app as a person knows it. */
  readonly name: string;
  /** Where in its settings it is connected by default. */
  readonly scope: Scope;
  /** That place in the console's own words. */
  readonly label: string;
}

const DEFAULTS: readonly (readonly [id: string, name: string, scope: Scope])[] = [
  ["claude-desktop", "Claude Desktop", "claude-desktop"],
  ["claude-code", "Claude Code", "user"],
  ["cursor", "Cursor", "cursor-user"],
  ["vscode", "VS Code", "vscode-user"],
  ["codex", "Codex and ChatGPT desktop", "codex"],
  ["copilot-cli", "GitHub Copilot CLI", "copilot-cli"],
  ["antigravity", "Antigravity", "antigravity"],
  ["devin", "Devin", "devin"],
  ["junie", "Junie", "junie"],
  ["windsurf", "Windsurf", "windsurf"]
];

export const APPS: readonly AppChoice[] = DEFAULTS.map(([id, name, scope]) => ({ id, name, scope, label: LABELS[scope] }));

/** The app's default place, or undefined for an app this list doesn't have. */
export function defaultScopeFor(appId: string): Scope | undefined {
  return APPS.find((a) => a.id === appId)?.scope;
}
