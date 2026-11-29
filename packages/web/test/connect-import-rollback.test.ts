import { describe, expect, it } from "vitest";
import { rollBack } from "../src/routes/connect-import.js";

/**
 * Putting things back after a refused "Bring in servers": every step is
 * tried even when one before it fails, and what is said about a failed step
 * carries no key.
 */

describe("rollBack", () => {
  it("runs every step, and reports a failed one without the key it quotes", () => {
    const KEY = ["sk", "-", "x".repeat(24)].join("");
    const ran: string[] = [];
    const problems = rollBack(
      [
        ["gateway.yaml", () => {
          ran.push("gateway");
          throw new Error(`could not write a file holding ${KEY}`);
        }],
        ["the protection settings", () => void ran.push("policy")],
        ["the locked keys", () => void ran.push("keys")]
      ],
      [KEY]
    );
    expect(ran).toEqual(["gateway", "policy", "keys"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/gateway\.yaml/);
    expect(problems[0]).not.toContain(KEY);
  });
});
