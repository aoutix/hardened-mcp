/* set-base-path.mjs — prefix the built pages' root-absolute links with a base path.

   A GitHub Pages project site is served from /<repo>/, not the root. Vite's
   `base: "./"` already makes the assets relative, but the pages link to each
   other as `/demo`, `/privacy`, `/terms` and `/` — written that way so a visitor
   never pays for a redirect, and correct on a site that owns its root. Under
   /<repo>/ those resolve one level too high and 404.

   This runs on dist/, not on the source, because the base path is a fact about
   one deployment rather than about the site: the same build serves from the root
   elsewhere.

     node scripts/set-base-path.mjs /hardened-mcp */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const DIST = "dist";
const base = process.argv[2]?.replace(/\/+$/, "");

if (!base || !base.startsWith("/")) {
  console.error("usage: node scripts/set-base-path.mjs /base-path");
  process.exit(1);
}

/* `//` would be a protocol-relative URL to another host, not a path of ours */
const LINK = /(\bhref|\bsrc)="(\/(?!\/)[^"]*)"/g;

let changed = 0;

for (const f of (await readdir(DIST)).filter((n) => n.endsWith(".html"))) {
  const path = join(DIST, f);
  const before = await readFile(path, "utf8");
  const after = before.replace(LINK, (m, attr, url) =>
    url === base || url.startsWith(`${base}/`) ? m : `${attr}="${base}${url}"`
  );
  if (after !== before) { await writeFile(path, after); changed++; console.log(`  based ${f}`); }
}

console.log(`\nprefixed ${changed} file(s) with ${base}`);
