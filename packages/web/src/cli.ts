#!/usr/bin/env node
import { createRequire } from "node:module";
import { Command } from "commander";
import { defaultRegistryPath } from "hmcp-core";
import { DEFAULT_PORT, StartError, startConsole } from "./start.js";

// Read from the package's own manifest, which ships next to dist/, so the
// answer is the version that is installed rather than one written down twice.
const VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const program = new Command()
  .name("hmcp-web")
  .description("Local review console: tools, approvals, pre-approvals, protection detail and the audit log.")
  .version(VERSION)
  .option("-p, --port <number>", "port to listen on", String(DEFAULT_PORT))
  .option("-r, --registry <file>", "server registry", defaultRegistryPath())
  .option("--no-open", "do not open the browser")
  .option("--allow-origin <origin...>", "extra origin to accept, for running the Vite dev server")
  .action(async (options) => {
    try {
      await startConsole({
        port: Number(options.port),
        // A port asked for by name is that port or nothing; the default may move along.
        strictPort: program.getOptionValueSource("port") === "cli",
        open: options.open as boolean,
        registryPath: options.registry as string,
        allowOrigins: (options.allowOrigin as string[] | undefined) ?? []
      });
    } catch (err) {
      /*
       * A busy port is the ordinary failure here, and the reader needs one
       * line and the flag that fixes it -- not Node's unhandled-error trace.
       */
      if (err instanceof StartError) {
        process.stderr.write(`error: ${err.message}\n`);
        process.exit(1);
      }
      throw err;
    }
  });

await program.parseAsync();
