import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * R1: the published files ended in `//# sourceMappingURL=…map` while the maps
 * themselves are left out of every package, so each one pointed at nothing.
 */
describe("the published builds", () => {
  it("are compiled without source maps, so no file points at a map that isn't shipped", () => {
    const base = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "tsconfig.base.json"), "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    expect(base.compilerOptions["sourceMap"]).toBe(false);
    expect(base.compilerOptions["declarationMap"]).toBe(false);
  });
});
