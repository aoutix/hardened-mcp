import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Every file under a path, which may itself be a file. */
function* walk(path: string): Generator<string> {
  if (!statSync(path).isDirectory()) {
    yield path;
    return;
  }
  for (const entry of readdirSync(path)) yield* walk(join(path, entry));
}

/**
 * What actually goes in the box.
 *
 * `dist/` is not a build output in the sense of being rebuilt from nothing:
 * `tsc --build` writes into it and never deletes from it. So a source file
 * that is renamed or removed leaves its compiled output behind, and `files:
 * ["dist"]` ships it. The leftover is dead on arrival, but it is also a
 * command that answers `--help`, a module an import can resolve, and an
 * older version of code someone later changed -- none of which belongs in a
 * security tool's published package.
 *
 * Checked by comparing the two directories rather than by listing known bad
 * names, so this catches the next one too.
 */
const root = resolve(import.meta.dirname, "..", "..", "..");

/** Every workspace package that is actually published. */
function publishedPackages(): { name: string; dir: string; manifest: Record<string, unknown> }[] {
  const out: { name: string; dir: string; manifest: Record<string, unknown> }[] = [];
  for (const entry of readdirSync(join(root, "packages"))) {
    const dir = join(root, "packages", entry);
    const manifestPath = join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    if (manifest["private"] === true) continue;
    out.push({ name: String(manifest["name"]), dir, manifest });
  }
  return out;
}

const stems = (dir: string, exts: readonly string[]): Set<string> => {
  const found = new Set<string>();
  if (!existsSync(dir)) return found;
  for (const file of readdirSync(dir)) {
    for (const ext of exts) {
      if (file.endsWith(ext)) found.add(file.slice(0, -ext.length));
    }
  }
  return found;
};

describe("every published package", () => {
  it("ships no compiled file whose source is gone", () => {
    const orphans: string[] = [];
    for (const pkg of publishedPackages()) {
      const sources = stems(join(pkg.dir, "src"), [".ts", ".tsx"]);
      if (sources.size === 0) continue;
      for (const compiled of stems(join(pkg.dir, "dist"), [".js"])) {
        // `index` and generated entry points may legitimately have no 1:1
        // source in a package that builds its own barrel.
        if (!sources.has(compiled)) orphans.push(`${pkg.name}: dist/${compiled}.js`);
      }
    }
    expect(orphans, "stale compiled output with no source; run `npm run clean && npm run build`").toEqual([]);
  });

  it("is not a directory containing only leftovers", () => {
    // packages/generator and packages/runtime were deleted as source and left
    // their dist behind, so the directory still looks like a package.
    const husks: string[] = [];
    for (const entry of readdirSync(join(root, "packages"))) {
      const dir = join(root, "packages", entry);
      if (existsSync(join(dir, "package.json"))) continue;
      if (existsSync(join(dir, "dist"))) husks.push(`packages/${entry}`);
    }
    expect(husks, "a directory with compiled output and no package.json is a leftover").toEqual([]);
  });

  it("ships no single file large enough to be an accident", () => {
    /*
     * `hmcp-web` shipped a 1.6 MB source map for the console's UI bundle --
     * more than twice the rest of the package, for a file nobody debugging a
     * published install would open. One oversized file is almost always
     * something that was swept in by a directory entry rather than chosen,
     * so this is a ceiling on files rather than a list of known ones.
     */
    const CEILING = 1_000_000;
    const oversized: string[] = [];
    for (const pkg of publishedPackages()) {
      const declared = (pkg.manifest["files"] as string[] | undefined) ?? [];
      for (const entry of declared) {
        if (entry.startsWith("!")) continue;
        const base = join(pkg.dir, entry);
        if (!existsSync(base)) continue;
        for (const file of walk(base)) {
          // A map excluded by a negation in `files` is not shipped.
          if (file.endsWith(".map") && declared.includes(`!${entry}/**/*.map`)) continue;
          const size = statSync(file).size;
          if (size > CEILING) oversized.push(`${pkg.name}: ${relative(pkg.dir, file)} (${size} bytes)`);
        }
      }
    }
    expect(oversized, "exclude it in `files`, or say here why it belongs").toEqual([]);
  });

  it("declares what it ships, rather than shipping whatever is lying around", () => {
    for (const pkg of publishedPackages()) {
      expect(Array.isArray(pkg.manifest["files"]), `${pkg.name} has no files field`).toBe(true);
    }
  });

  it("ships a bin that exists and is executable by node", () => {
    for (const pkg of publishedPackages()) {
      const bin = pkg.manifest["bin"] as Record<string, string> | undefined;
      if (!bin) continue;
      for (const [command, relative] of Object.entries(bin)) {
        const target = join(pkg.dir, relative);
        expect(existsSync(target), `${pkg.name}: bin ${command} -> ${relative} is missing`).toBe(true);
        // The shipped entry point has to start without throwing, which a
        // stale or half-built dist does not.
        const output = execFileSync(process.execPath, [target, "--help"], { encoding: "utf8", timeout: 30_000 });
        expect(output.length).toBeGreaterThan(0);
      }
    }
  });
});
