import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ClientConfigError, type ScopeOptions, type ScopeTarget } from "./client-config.js";

/**
 * The client's own permission to call the gateway's tools.
 *
 * Claude Code asks before it calls an MCP tool it has not been told to allow.
 * Behind an enforcing gateway that question is redundant for every tool the
 * gateway fronts: the gateway decides each call, and holds the ones a person
 * should see. Being asked twice about one write is how people learn to click
 * through, so `adopt` can add one allow rule covering the gateway's tools.
 *
 * It is a change to the *client's* settings, which is why it is offered and
 * explained rather than done, why it is refused while the gateway is only
 * observing -- the client's prompt is then the only thing asking -- and why
 * `adopt --revert` takes it back out.
 */

/**
 * Where the rule goes for the scope that was adopted.
 *
 * A project's `.mcp.json` and the per-project block in `~/.claude.json` both
 * get the project's *local* settings file, which Claude Code keeps out of
 * version control: an allow rule is one person's choice about their own
 * prompts, not something to commit for a team. User-wide servers get the
 * user-wide settings.
 */
export function clientSettingsPath(target: ScopeTarget, options: ScopeOptions = {}): string {
  const home = resolve(options.home ?? homedir());
  const cwd = resolve(options.cwd ?? process.cwd());
  return target.scope === "user"
    ? join(home, ".claude", "settings.json")
    : join(cwd, ".claude", "settings.local.json");
}

/**
 * The rule that allows every tool the gateway's entry serves.
 *
 * The bare `mcp__<server>` form rather than `mcp__<server>__*`: both are
 * documented, and the bare one is the one that has matched consistently.
 */
export function allowRuleFor(entryName: string): string {
  return `mcp__${entryName}`;
}

type Settings = Record<string, unknown> & { permissions?: Record<string, unknown> };

/** The settings file as an object, `{}` if it does not exist. Throws rather than guess at a file it cannot read. */
export function readClientSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ClientConfigError(
      `${path} is not valid JSON (${(err as Error).message}), so the allow rule cannot be added to it. ` +
        `Fix that file, or leave the rule out and add it by hand.`
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ClientConfigError(`${path} does not hold a JSON object, so the allow rule cannot be added to it.`);
  }
  const permissions = (parsed as Settings).permissions;
  if (permissions !== undefined && (typeof permissions !== "object" || permissions === null || Array.isArray(permissions))) {
    throw new ClientConfigError(`"permissions" in ${path} is not an object, so the allow rule cannot be added to it.`);
  }
  const allow = permissions?.["allow"];
  if (allow !== undefined && !Array.isArray(allow)) {
    throw new ClientConfigError(`"permissions.allow" in ${path} is not a list, so the allow rule cannot be added to it.`);
  }
  return parsed as Settings;
}

function writeSettings(path: string, settings: Settings): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** Adds the rule. False, and nothing written, when it was already there. */
export function addAllowRule(path: string, rule: string): boolean {
  const settings = readClientSettings(path);
  const allow = (settings.permissions?.["allow"] as unknown[] | undefined) ?? [];
  if (allow.includes(rule)) return false;
  writeSettings(path, { ...settings, permissions: { ...(settings.permissions ?? {}), allow: [...allow, rule] } });
  return true;
}

/** Removes the rule. False when it was not there. */
export function removeAllowRule(path: string, rule: string): boolean {
  if (!existsSync(path)) return false;
  const settings = readClientSettings(path);
  const allow = (settings.permissions?.["allow"] as unknown[] | undefined) ?? [];
  if (!allow.includes(rule)) return false;
  writeSettings(path, {
    ...settings,
    permissions: { ...(settings.permissions ?? {}), allow: allow.filter((r) => r !== rule) }
  });
  return true;
}
