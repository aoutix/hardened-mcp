#!/usr/bin/env node
/*
 * The entry point npm links as `hmcp-web`.
 *
 * It is this file, and not dist/cli.js, because npm links a command when it
 * installs and only if the file is already there. dist/ does not exist in a
 * fresh clone until the build has run, so pointing the command at it meant the
 * command was never linked, and `npx hmcp-web` went looking on the registry.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cli = new URL("../dist/cli.js", import.meta.url);

if (!existsSync(fileURLToPath(cli))) {
  process.stderr.write("hmcp-web has not been built yet. From the repository root, run:\n\n  npm run build\n\n");
  process.exit(1);
}

await import(cli.href);
