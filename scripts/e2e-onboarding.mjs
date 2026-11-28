#!/usr/bin/env node
/*
 * The onboarding journey end to end, against the built binaries:
 *
 *   npm run build && node scripts/e2e-onboarding.mjs
 *
 * It runs packages/web/test/e2e-onboarding.test.ts with HMCP_E2E=1 (vitest is
 * what lets it use the TypeScript mock sign-in provider). It needs network
 * access to npm for the Filesystem server, and takes about a minute.
 * HMCP_E2E_KEEP=1 keeps the throwaway home folder for a look afterwards.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(repo, "node_modules", "vitest", "vitest.mjs");

const child = spawn(process.execPath, [vitest, "run", "packages/web/test/e2e-onboarding.test.ts", ...process.argv.slice(2)], {
  cwd: repo,
  stdio: "inherit",
  env: { ...process.env, HMCP_E2E: "1" }
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
