import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeAtomically } from "hmcp-core";
import { unprocessable } from "../http.js";
import type { ConsoleSettings } from "../contracts/onboarding.js";

/**
 * The console's own settings, `~/.hmcp/console.json`: where the start page
 * got to, and whether the public server list is used.
 *
 * Separate from every gateway's files on purpose: none of this changes what
 * a gateway lets through, so none of it needs a digest, an acknowledgement or
 * an audit record. A file that is missing or broken reads as the defaults
 * rather than failing the page -- losing your place in the welcome steps is
 * not worth an error screen.
 */

const STEPS = ["welcome", "computer", "server", "app", "try", "protect", "done"] as const;
const Step = z.enum(STEPS);

const SettingsSchema = z
  .object({
    version: z.literal(1),
    onboarding: z.object({ step: Step, done: z.array(Step), dismissed: z.boolean() }).strict(),
    registry: z.object({ enabled: z.boolean() }).strict()
  })
  .strict();

/** What PUT accepts: any part of the settings; the rest stays as it is. */
export const SettingsPatchSchema = z
  .object({
    version: z.literal(1).optional(),
    onboarding: z
      .object({ step: Step.optional(), done: z.array(Step).optional(), dismissed: z.boolean().optional() })
      .strict()
      .optional(),
    registry: z.object({ enabled: z.boolean().optional() }).strict().optional()
  })
  .strict();
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export function defaultConsoleSettings(): ConsoleSettings {
  return { version: 1, onboarding: { step: "welcome", done: [], dismissed: false }, registry: { enabled: true } };
}

export function consoleSettingsPath(): string {
  return process.env["HMCP_CONSOLE_SETTINGS"] || join(homedir(), ".hmcp", "console.json");
}

export function readConsoleSettings(path = consoleSettingsPath()): ConsoleSettings {
  try {
    const parsed = SettingsSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : defaultConsoleSettings();
  } catch {
    return defaultConsoleSettings();
  }
}

export function writeConsoleSettings(patch: unknown, path = consoleSettingsPath()): ConsoleSettings {
  const parsed = SettingsPatchSchema.safeParse(patch ?? {});
  if (!parsed.success) {
    throw unprocessable(
      `these settings are not valid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ")}`
    );
  }
  const current = readConsoleSettings(path);
  const next: ConsoleSettings = {
    version: 1,
    onboarding: {
      step: parsed.data.onboarding?.step ?? current.onboarding.step,
      done: [...new Set(parsed.data.onboarding?.done ?? current.onboarding.done)],
      dismissed: parsed.data.onboarding?.dismissed ?? current.onboarding.dismissed
    },
    registry: { enabled: parsed.data.registry?.enabled ?? current.registry.enabled }
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeAtomically(path, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** For the registry routes (workstream D): is the public server list switched on? */
export function registryEnabled(): boolean {
  return readConsoleSettings().registry.enabled;
}
