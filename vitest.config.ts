import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

/*
 * A throwaway home for the whole run. The default policy keeps its approvals
 * database and audit log under `~/.hmcp`, so a test that builds a gateway
 * without overriding those paths would otherwise write into the real one --
 * and appending to someone's hash-chained audit log is not a side effect a
 * test suite gets to have. Child processes the tests spawn inherit it.
 */
const home = mkdtempSync(join(tmpdir(), "hmcp-test-home-"));

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20000,
    // CODEX_HOME would point Codex's settings somewhere real: empty counts as unset.
    env: { HOME: home, USERPROFILE: home, CODEX_HOME: "" }
  }
});
