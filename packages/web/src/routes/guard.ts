import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import { z } from "zod";
import { AuditLog, expandPath, readRegistry } from "hmcp-core";
import {
  GuardInstallError,
  guardStatus,
  installGuard,
  loadGatewayConfig,
  uninstallGuard,
  type GuardScope
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { dropGuardFromNotes } from "../model/app-connect-note.js";
import { badRequest, route, unprocessable, type Route } from "../http.js";

/**
 * "Guard every Claude Code tool with hmcp": the guard's hooks in Claude
 * Code's settings, added or taken out from the console.
 *
 * Like the connect routes, this writes another program's settings, so the
 * browser names a scope and a toolbox and never a file: the settings path is
 * the one `guardSettingsPath` resolves, and the config is the registered
 * toolbox's own. The response names files and says what happened; it never
 * echoes the settings file, which can hold a person's environment and keys.
 */

const Body = z
  .object({
    scope: z.enum(["user", "project"]),
    projectDir: z.string().min(1).optional(),
    /** Which toolbox's policy checks the calls. Optional when only one is registered. */
    serverId: z.string().min(1).optional(),
    install: z.boolean(),
    confirm: z.literal(true)
  })
  .strict();

function projectDirOf(raw: string | null | undefined, scope: GuardScope): string | undefined {
  if (scope !== "project") return undefined;
  if (!raw) throw unprocessable("a project install needs projectDir, the project folder");
  if (raw.includes("\0") || !isAbsolute(raw) || raw.split(/[\\/]+/).some((p) => p === "." || p === "..")) {
    throw unprocessable("projectDir must be an absolute path, written plainly");
  }
  const dir = resolve(raw);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw unprocessable(`projectDir ${dir} is not a folder`);
  return dir;
}

/** The toolbox whose gateway.yaml the guard checks calls against. */
function toolboxConfig(options: ApiOptions, serverId: string | undefined): { id: string; configPath: string } {
  const gateways = readRegistry(options.registryPath).servers.filter((s) => s.kind === "gateway");
  const entry = serverId ? gateways.find((s) => s.id === serverId) : gateways.length === 1 ? gateways[0] : undefined;
  if (!entry) {
    throw unprocessable(
      serverId
        ? `there is no toolbox called "${serverId}"`
        : "say which toolbox should check Claude Code's calls (serverId): there is more than one, or none"
    );
  }
  return { id: entry.id, configPath: expandPath(entry.config_path) };
}

/** The toolbox's own log, so turning the guard on or off is recorded beside what it then decides. */
function auditFor(configPath: string, actor: string): AuditLog | null {
  try {
    const { policy } = loadGatewayConfig(configPath);
    return policy.audit.enabled
      ? new AuditLog({ config: policy.audit, actor, component: "hmcp-web", cwd: dirname(configPath) })
      : null;
  } catch {
    return null;
  }
}

export function guardRoutes(options: ApiOptions): Route[] {
  // The outermost layer, and the only place the real home folder is assumed.
  const home = () => options.home ?? homedir();
  return [
    route("GET", "/api/v1/guard/claude-code", (ctx) => {
      const scope = ctx.query.get("scope") ?? "user";
      if (scope !== "user" && scope !== "project") throw badRequest('scope must be "user" or "project"');
      const projectDir = projectDirOf(ctx.query.get("projectDir"), scope);
      try {
        const status = guardStatus({ scope, home: home(), ...(projectDir ? { projectDir } : {}) });
        const server = status.configPath
          ? readRegistry(options.registryPath).servers.find((s) => expandPath(s.config_path) === status.configPath)
          : undefined;
        return { ...status, serverId: server?.id ?? null };
      } catch (err) {
        if (err instanceof GuardInstallError) throw unprocessable(err.message);
        throw err;
      }
    }),

    route("POST", "/api/v1/guard/claude-code", (ctx) => {
      const parsed = Body.safeParse(ctx.body ?? {});
      if (!parsed.success) {
        throw badRequest(
          "the request body is not valid",
          parsed.error.issues.map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }))
        );
      }
      const body = parsed.data;
      const projectDir = projectDirOf(body.projectDir, body.scope);
      const where = { scope: body.scope, home: home(), ...(projectDir ? { projectDir } : {}) };

      try {
        if (body.install) {
          const { id, configPath } = toolboxConfig(options, body.serverId);
          const result = installGuard({
            ...where,
            configPath,
            ...(options.guardCliPath ? { local: true, cliPath: options.guardCliPath } : {})
          });
          const warning = result.changed
            ? note(auditFor(configPath, ctx.actor), {
                tool: "(guard)",
                effect: null,
                decision: "allow",
                rule_id: "guard.install",
                reason: `the Claude Code guard was turned on by ${ctx.actor} in the console: hooks added to ${result.settingsPath}`,
                outcome: "completed",
                args_redacted: { scope: body.scope, settings: result.settingsPath, server_id: id }
              })
            : null;
          return {
            installed: true,
            changed: result.changed,
            settingsPath: result.settingsPath,
            configPath: result.configPath,
            serverId: id,
            waitSeconds: result.waitSeconds,
            observing: result.observing,
            gitignoreWarning: result.gitignoreWarning,
            restartHint: "Restart Claude Code after turning this on.",
            warning
          };
        }

        const before = guardStatus(where);
        const result = uninstallGuard(where);
        // A one-click connect that turned it on must not turn it off again later.
        if (result.removed > 0) dropGuardFromNotes(options.registryPath, result.settingsPath);
        const warning =
          result.removed > 0 && before.configPath
            ? note(auditFor(before.configPath, ctx.actor), {
                tool: "(guard)",
                effect: null,
                decision: "allow",
                rule_id: "guard.uninstall",
                reason: `the Claude Code guard was turned off by ${ctx.actor} in the console: hooks removed from ${result.settingsPath}`,
                outcome: "completed",
                args_redacted: { scope: body.scope, settings: result.settingsPath }
              })
            : null;
        return {
          installed: false,
          changed: result.removed > 0,
          settingsPath: result.settingsPath,
          restartHint: "Restart Claude Code after turning this off.",
          warning
        };
      } catch (err) {
        if (err instanceof GuardInstallError) throw unprocessable(err.message);
        throw err;
      }
    })
  ];
}

/** Appends one record; a failure is a warning, because the change itself already happened. */
function note(log: AuditLog | null, entry: Parameters<AuditLog["appendStrict"]>[0]): string | null {
  if (!log) return "this toolbox keeps no activity log, so the change was not recorded there";
  try {
    log.appendStrict(entry);
    return null;
  } catch (err) {
    return `the change was made but the activity log record failed: ${(err as Error).message}`;
  }
}
