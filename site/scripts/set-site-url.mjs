/* set-site-url.mjs — point the site's absolute URLs at a new origin.

   Most of the site is relative and moves wherever you put it. These do not and
   cannot: og:image, og:url, twitter:image, canonical and the sitemap have to be
   absolute, or the card silently fails to render and the canonical signal splits.
   They live in six files, so changing them by hand is how one gets missed.

     node scripts/set-site-url.mjs https://hardened-mcp.com
     node scripts/set-site-url.mjs https://aoutix.github.io/hardened-mcp
     node scripts/set-site-url.mjs --check          (print the current origin)

   Run it when the Cloudflare project name differs from `hardened-mcp`, and again
   when a real domain replaces the .pages.dev one.

   The argument may carry a path, because a GitHub Pages project site is served
   from /<repo>/ rather than the root. Only the origin is matched and replaced,
   so a path given here becomes a prefix on every absolute URL — which means a
   base already carrying one keeps it on the next run, and the new base has to
   repeat it. */
import { readFile, writeFile } from "node:fs/promises";

const FILES = [
  "index.html", "demo.html",
  "public/privacy.html", "public/terms.html",
  "public/sitemap.xml", "public/robots.txt",
];

/* The site's own base, read from index.html's canonical rather than matched by
   shape. An earlier version matched any https origin, which also rewrote the
   linkedin.com and x.com profile links in the footer and pointed them at this
   site — the canonical is the one URL that is by definition our own. */
const CANONICAL = /<link\s+rel="canonical"\s+href="(https:\/\/[^"]+?)\/?"/i;

const arg = process.argv[2];
const check = arg === "--check";

if (!arg || (!check && !/^https:\/\/[^/\s]+(?:\/[^\s]*)?$/.test(arg))) {
  console.error("usage: node scripts/set-site-url.mjs https://example.com[/base]   |   --check");
  process.exit(1);
}

/* a trailing slash here would double the one already in the files */
const base = check ? arg : arg.replace(/\/+$/, "");

const current = (await readFile("index.html", "utf8")).match(CANONICAL)?.[1];

if (!current) {
  console.error('no <link rel="canonical"> in index.html — cannot tell which URLs are ours');
  process.exit(1);
}

if (check) {
  console.log(`current base: ${current}`);
  process.exit(0);
}

let changed = 0;

for (const f of FILES) {
  const before = await readFile(f, "utf8");
  /* a literal swap, so a base containing regex characters needs no escaping */
  const after = before.split(current).join(base);
  if (after !== before) { await writeFile(f, after); changed++; console.log(`  updated ${f}`); }
}

console.log(`\nset ${changed} file(s) to ${base}`);
console.log("previous:", current);
console.log("\nnow run `npm run build`, and re-check the social card on the new origin.");
