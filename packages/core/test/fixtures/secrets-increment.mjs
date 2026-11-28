#!/usr/bin/env node
/*
 * Increments a counter held in the locked-keys file N times, from its own
 * process, so a test can run two of these at once and count lost writes.
 *
 * Loads the TypeScript source directly -- a resolve hook maps the source's
 * `./x.js` imports onto `./x.ts` and a load hook transpiles them with the
 * repo's own `typescript` -- so the test exercises the code under review
 * rather than a possibly stale build. (Node's built-in type stripping cannot
 * be used: the source has constructor parameter properties.)
 *
 *   argv[2]  secrets file path
 *   argv[3]  how many increments
 */
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        return next(specifier.slice(0, -3) + ".ts", context);
      }
      throw err;
    }
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    const source = readFileSync(fileURLToPath(url), "utf8");
    const out = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  }
});

const { SecretStore } = await import(new URL("../../src/secrets.ts", import.meta.url).href);
const [, , path, countRaw] = process.argv;
const store = new SecretStore(path);
for (let i = 0; i < Number(countRaw); i++) {
  store.update("counter", (current) => {
    const now = new Date().toISOString();
    const n = current?.kind === "value" ? Number(current.value) : 0;
    return { kind: "value", value: String(n + 1), created_at: current?.created_at ?? now, updated_at: now };
  });
}
