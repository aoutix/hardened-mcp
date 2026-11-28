import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packages = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * npm links a workspace's `bin` when it installs, and only if the file is
 * there. These pointed at `dist/cli.js`, which does not exist until the build
 * has run -- so in a fresh clone `npm install && npm run build` left
 * `node_modules/.bin` without them, and the README's `npx hmcp-gateway adopt`
 * went to the registry for a package of that name instead of running this one.
 * The entry point is therefore a small file that is in the repository.
 */
describe.each([
  ["gateway", "hmcp-gateway"],
  ["cli", "hmcp"],
  ["web", "hmcp-web"]
])("the %s package's command", (pkg, command) => {
  const manifest = JSON.parse(readFileSync(join(packages, pkg, "package.json"), "utf8")) as {
    bin: Record<string, string>;
    files: string[];
  };
  const entry = join(packages, pkg, manifest.bin[command]!);

  it("points at a file that exists before anything is built", () => {
    expect(manifest.bin[command]).toBeDefined();
    expect(manifest.bin[command]).not.toMatch(/dist\//);
    const tracked = execFileSync("git", ["ls-files", "--error-unmatch", entry], { cwd: packages, encoding: "utf8" });
    expect(tracked.trim().length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("is executable and says which interpreter runs it", () => {
    expect(statSync(entry).mode & 0o111).not.toBe(0);
    expect(readFileSync(entry, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("is shipped in the package", () => {
    expect(manifest.files).toContain("bin");
  });
});
