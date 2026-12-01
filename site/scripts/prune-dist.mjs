/* prune-dist.mjs — drop the kit assets this build never loads.
   The kit ships every family (photographs, objects, scenes, the other heroes); this page
   uses a handful, and shipping the rest would put ~35 MB of dead weight on the deploy.
   Run after `vite build`; `npm run build` does it for you.

   The keep-set is DERIVED by scanning the built output, then ASSERTED. Three kit loaders
   resolve their paths by string concatenation at runtime, so nothing static can see them:

     system.js   imports effects/fx.js       when any element carries data-fx / data-glow
     moments.js  imports <id>/moment.js      from data-moment="<id>"
     ui.js       fetches ui/<name>/fragment  from data-ui-load="<name>"

   An earlier version of this script hardcoded what to keep, which made it correct only for
   as long as nobody edited the page: adding a data-fx background worked in dev and 404'd in
   production, silently. Now the attributes decide what survives, and the assertion at the end
   turns a would-be production 404 into a failed build. */
import { rm, readdir, stat, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const DIST = path.resolve("dist");
const ASSETS = path.join(DIST, "assets");
if (!existsSync(ASSETS)) { console.error("no dist/assets — run vite build first"); process.exit(1); }

/* ─── what the build actually asks for ─────────────────────────────────────── */

/* The pages plus the emitted app bundles: attributes React renders count too, so the
   bundles are read as text rather than only the static HTML. */
async function scanned() {
  const out = [];
  for (const e of await readdir(DIST, { withFileTypes: true }))
    if (e.isFile() && e.name.endsWith(".html")) out.push(path.join(DIST, e.name));
  const build = path.join(DIST, "build");
  if (existsSync(build))
    for (const e of await readdir(build, { withFileTypes: true }))
      if (e.isFile() && e.name.endsWith(".js")) out.push(path.join(build, e.name));
  return out;
}

/* `data-x="y"` in HTML and `"data-x":"y"` in a compiled bundle, in one pattern */
const valued = (attr) => new RegExp(`data-${attr}["']?\\s*[:=]\\s*["']([^"']+)["']`, "g");
/* a bare presence test: data-fx with no value is legal, and so is dataset.fx in JS */
const present = (attr) => new RegExp(`data-${attr}(?=["'\\s=>\\]])|dataset\\.${attr}\\b`);

const sources = await Promise.all((await scanned()).map((f) => readFile(f, "utf8")));
const all = sources.join("\n");

const values = (attr) => new Set([...all.matchAll(valued(attr))].map((m) => m[1].trim()).filter(Boolean));

/* system.js folds data-fx="edge-glow" into data-glow, so either attribute pulls in fx.js */
const needEffects = present("fx").test(all) || present("glow").test(all);
const moments = values("moment");
/* data-ui-load fetches a fragment; a bare data-ui animates markup already in the page */
const fragments = values("ui-load");
/* the icon kit is only reachable through an ic- class or a direct svg reference */
const needIcons = /\bic-[a-z0-9-]+/.test(all) || /assets\/icons\/[^"')\s]+\.svg/.test(all);

/* ─── the rules ────────────────────────────────────────────────────────────── */

/* whole families nothing in the build references */
const DROP_FAMILIES = new Set(["photos", "objects", "scenes", "components", "diagrams"]);

/* kit authoring scaffolding: demos, pickers, checkers and catalogs. None of it is linked from
   the site and none of it is fetched at runtime, but it all used to ship — browsable, and
   indexable, on the deployed domain. Matched by exact filename at any depth under assets/. */
const SCAFFOLDING = new Set([
  "demo.html", "demo.css", "gallery.html", "fonts.html", "starter.html",
  "index.html", "cards.html", "loops.html", "object-card.html", "selftest.html", "_hover-test.html",
  "check.html", "check.mjs", "pick.mjs", "deal.mjs", "build-index.mjs", "layout-check.js",
  "index.json", "meta.json", "heroes.json", "README.md",
]);

/* files each family needs no matter what the page says */
const CORE = {
  layout: new Set(["layout.css", "layout.js"]),
  moments: new Set(["moments.js", "lib.js", "moments.css"]),
  ui: new Set(["ui.js", "base.css", "cards.css"]),
  backgrounds: new Set(["backgrounds.css", "backgrounds.js"]),
  motion: new Set(["motion.css", "motion.js"]),
  icons: new Set(["icon.css"]),
};

/* Within a family, is this entry kept? `rel` is relative to the family directory. */
function keeps(family, rel, isDir) {
  if (rel.startsWith("_")) return false;                      // _lab, _demo
  if (!isDir && SCAFFOLDING.has(rel)) return false;
  if (CORE[family]?.has(rel)) return true;

  switch (family) {
    case "moments": return isDir && moments.has(rel);
    case "ui":      return isDir && (fragments.has(rel) || (rel === "icons" && fragments.size > 0));
    case "icons":   return needIcons;
    case "layout":  return false;                              // heroes are copied into the page
    default:        return !isDir;                             // css/js already matched by CORE
  }
}

/* ─── prune ────────────────────────────────────────────────────────────────── */

const size = async (p) => {
  let n = 0;
  for (const e of await readdir(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    n += e.isDirectory() ? await size(f) : (await stat(f)).size;
  }
  return n;
};

let freed = 0;
const drop = async (p, isDir) => {
  freed += isDir ? await size(p) : (await stat(p)).size;
  await rm(p, { recursive: true, force: true });
};

for (const e of await readdir(ASSETS, { withFileTypes: true })) {
  const p = path.join(ASSETS, e.name);

  if (!e.isDirectory()) {
    if (SCAFFOLDING.has(e.name)) await drop(p, false);          // assets/starter.html
    continue;
  }
  if (DROP_FAMILIES.has(e.name)) { await drop(p, true); continue; }
  if (e.name === "effects") { if (!needEffects) await drop(p, true); continue; }

  for (const f of await readdir(p, { withFileTypes: true }))
    if (!keeps(e.name, f.name, f.isDirectory())) await drop(path.join(p, f.name), f.isDirectory());

  /* a kept fragment keeps its own files, but its demo and meta still go */
  for (const f of await readdir(p, { withFileTypes: true })) {
    if (!f.isDirectory()) continue;
    const sub = path.join(p, f.name);
    for (const g of await readdir(sub, { withFileTypes: true }))
      if (SCAFFOLDING.has(g.name) || g.name.startsWith("_")) await drop(path.join(sub, g.name), g.isDirectory());
  }
}

/* ─── assert, so over-pruning fails here and not in production ─────────────── */

const required = [];
if (needEffects) required.push(["data-fx / data-glow", "assets/effects/fx.js"]);
for (const id of moments) required.push([`data-moment="${id}"`, `assets/moments/${id}/moment.js`]);
for (const n of fragments) required.push([`data-ui-load="${n}"`, `assets/ui/${n}/fragment.html`]);

/* every static assets/ reference in the built pages has to have survived too */
for (const src of sources)
  for (const m of src.matchAll(/["'(](?:\.\/|\/)?(assets\/[^"')\s]+?\.(?:css|js|mjs|json|svg|png|jpe?g|webp|woff2?))["')]/g))
    required.push(["a reference in the built pages", m[1]]);

const missing = [...new Map(required.map((r) => [r[1], r])).values()]
  .filter(([, rel]) => !existsSync(path.join(DIST, rel)));

if (missing.length) {
  console.error("\nprune-dist: the build needs files this prune removed:\n");
  for (const [why, rel] of missing) console.error(`  ${rel}\n    needed by: ${why}`);
  console.error("\nAdd it to CORE/keeps() in scripts/prune-dist.mjs, or stop referencing it.\n");
  process.exit(1);
}

const kept = [
  needEffects ? "effects" : null,
  moments.size ? `moments: ${[...moments].join(", ")}` : null,
  fragments.size ? `fragments: ${[...fragments].join(", ")}` : null,
].filter(Boolean).join("; ");
console.log(`pruned ${(freed / 1024 / 1024).toFixed(1)} MB of unused kit assets from dist/${kept ? ` (kept ${kept})` : ""}`);
