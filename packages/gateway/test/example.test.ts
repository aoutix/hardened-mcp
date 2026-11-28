import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadGatewayConfig } from "../src/config.js";
import { Gateway } from "../src/gateway.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * The README walks through `examples/gateway/` and quotes what it prints. The
 * example used to launch a different server from the one the README
 * described, so the first thing a reader ran did not match the page they were
 * reading. This holds the two together.
 */
describe("the example gateway the README walks through", () => {
  it("serves the tools the README lists, classified the way it says", async () => {
    const { config, policy } = loadGatewayConfig(join(root, "examples/gateway/gateway.yaml"));
    // The example names its upstream relative to the repository root.
    const cwd = process.cwd();
    process.chdir(root);
    const gateway = new Gateway({ config, policy, cwd: root });
    try {
      await gateway.connectUpstreams();
      const listed = gateway
        .inventory()
        .map((t) => `${t.localName} ${t.effect ?? "unclassified"} ${t.injection?.action ?? "-"}`);
      expect(listed).toEqual([
        "notes__get_note read -",
        "notes__list_notes read -",
        "notes__create_note write -",
        "notes__delete_note destructive -",
        "notes__summarize_inbox unclassified strip",
        "notes__frobnicate unclassified -"
      ]);

      const readme = readFileSync(join(root, "README.md"), "utf8");
      for (const tool of gateway.inventory()) expect(readme).toContain(tool.localName);
      expect(readme).toContain(`${gateway.inventory().length} upstream tool(s):`);
    } finally {
      await gateway.close();
      process.chdir(cwd);
    }
  });
});
