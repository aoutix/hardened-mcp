#!/usr/bin/env node
/*
 * Runs one sign-in store operation from its own process, so a test can run two
 * of these against one database file at the same moment.
 *
 * Loads the TypeScript source directly, the same way secrets-increment.mjs
 * does, so the test exercises the code under review rather than a build.
 *
 * The child opens the store, prints "ready", and goes straight into the
 * operation. The test holds the write lock (BEGIN IMMEDIATE) from before the
 * children start until both have said ready, so both are already inside the
 * operation, waiting on the lock, when it is released.
 *
 *   refresh <db> <refresh token> <client id>
 *       prints { ok, reason? }
 *   guess <db> <tx id> <cookie secret> <count>
 *       makes <count> sign-in attempts with wrong codes; prints [reason, ...]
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

const { OAuthStore } = await import(new URL("../../src/oauth-store.ts", import.meta.url).href);
const [, , mode, path, a, b, c] = process.argv;
// No automatic housekeeping: it takes the write lock first, and a child blocked
// there would not be blocked inside the operation the test is racing.
const store = new OAuthStore(path, { autoGc: false });
process.stdout.write("ready\n");

if (mode === "refresh") {
  const result = store.refresh({ refresh_token: a, client_id: b });
  process.stdout.write(JSON.stringify({ ok: result.ok, reason: result.ok ? undefined : result.reason }) + "\n");
} else if (mode === "guess") {
  const reasons = [];
  for (let i = 0; i < Number(c); i++) {
    // A well-formed code that was never issued.
    const result = store.completeSignIn({ txId: a, cookieSecret: b, connectCode: "ZZZZZ-ZZZZZ-ZZZ" });
    reasons.push(result.ok ? "ok" : result.reason);
  }
  process.stdout.write(JSON.stringify(reasons) + "\n");
} else {
  throw new Error(`unknown mode ${mode}`);
}
store.close();
