import { describe, expect, it } from "vitest";
import { homedir, tmpdir, userInfo } from "node:os";
import { realpathSync } from "node:fs";
import { expandPath } from "../src/policy.js";

/**
 * The default policy keeps its approvals database and audit log in `~/.hmcp`.
 * Any test that builds a gateway without overriding those paths therefore
 * writes into the home directory of whoever ran the suite, and the suite did:
 * 51 records per run into a real, hash-chained audit log. The whole run is
 * pointed at a throwaway home so that cannot happen again.
 */
describe("the test run's home directory", () => {
  it("is a throwaway directory, not the home of whoever is running the suite", () => {
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(realpathSync(homedir()).startsWith(realpathSync(tmpdir()))).toBe(true);
  });

  it("is where the default state paths resolve", () => {
    expect(expandPath("~/.hmcp/audit.jsonl").startsWith(homedir())).toBe(true);
    expect(expandPath("~/.hmcp/audit.jsonl").startsWith(userInfo().homedir)).toBe(false);
  });
});
