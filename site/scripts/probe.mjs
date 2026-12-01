/* probe.mjs — report the widest elements on a built page at a given width, so a sideways
   scroll can be traced to the element that causes it.  node scripts/probe.mjs 390 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const W = Number(process.argv[2] || 390), H = Number(process.argv[3] || 844);
const PAGE = process.argv[4] || "index.html";
const ROOT = path.resolve("dist");
const chrome = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2" };

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(5399, "127.0.0.1", r));

const profile = path.resolve(".taste-skill/probe");
fs.mkdirSync(profile, { recursive: true });
try { fs.rmSync(path.join(profile, "DevToolsActivePort")); } catch {}
const child = spawn(chrome, ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run",
  "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars", "--mute-audio", "--disable-gpu",
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader", `--window-size=${W},${H}`, "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kill = () => { try { child.kill(); } catch {} };

try {
  let port = null;
  for (let i = 0; i < 150 && !port; i++) { await sleep(100); try { port = parseInt(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8"), 10) || null; } catch {} }
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", j, { once: true }); });
  let id = 0; const pend = new Map(), subs = [];
  ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } else subs.forEach((f) => f(m)); });
  const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { result: { targetId } } = await send("Target.createTarget", { url: "about:blank" });
  const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
  const S = async (m, p) => { const r = await send(m, p, sessionId); if (r.error) throw new Error(`${m}: ${r.error.message}`); return r.result; };
  const ev = async (x) => { const r = await S("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const errs = [];
  subs.push((m) => { if (m.method === "Runtime.exceptionThrown") errs.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split("\n")[0]); });
  subs.push((m) => { if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errs.push("console.error: " + (m.params.args || []).map((a) => a.value ?? a.description).join(" ").slice(0, 200)); });
  await S("Page.enable"); await S("Runtime.enable");
  if (process.env.REDUCED) await S("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await S("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: W < 600 });
  await S("Page.navigate", { url: `http://127.0.0.1:5399/${PAGE}` });
  await sleep(2600);
  await ev("document.fonts ? document.fonts.ready.then(()=>1) : 1");
  await sleep(900);

  if (process.env.REDUCED) {
    const r = await ev(`(() => {
      const moving = [];
      for (const e of document.querySelectorAll('*')) {
        const s = getComputedStyle(e);
        const anim = s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01;
        const trans = parseFloat(s.transitionDuration) > 0.01;
        if (anim || trans) moving.push((e.id ? '#'+e.id : e.tagName.toLowerCase() + (typeof e.className==='string' && e.className ? '.'+e.className.trim().split(/\\s+/)[0] : '')) + (anim ? ' [animation]' : ' [transition]'));
      }
      const hidden = [...document.querySelectorAll('main *')].filter(e => {
        const s = getComputedStyle(e); const r = e.getBoundingClientRect();
        return (e.textContent||'').trim().length > 20 && (s.opacity === '0' || s.visibility === 'hidden' || (r.width === 0 && r.height === 0));
      }).map(e => (e.id ? '#'+e.id : e.tagName.toLowerCase()+(typeof e.className==="string"&&e.className?"."+e.className.trim().split(/\s+/)[0]:"")) + " :: " + (e.textContent||"").trim().slice(0,50));
      const wh = document.querySelector('#statement-h');
      return { moving: [...new Set(moving)].slice(0, 10), movingCount: moving.length, hiddenText: hidden.length, hiddenWhich: hidden, statementDone: wh ? wh.closest('[data-moment]')?.classList.contains('is-done') : null, statementText: wh ? (wh.textContent||'').slice(0,60) : null };
    })()`);
    console.log("elements still animating/transitioning:", r.movingCount, r.moving.length ? "e.g. " + r.moving.join(", ") : "");
    console.log("text hidden on load:", r.hiddenText, r.hiddenWhich || "");
    console.log("the statement moment shows its finished state:", r.statementDone);
    console.log("the statement reads:", JSON.stringify(r.statementText));
  }

  if (process.env.RULES) {
    const r = await ev(`(() => {
      const out = [];
      for (const el of document.querySelectorAll('#scanner .rule')) {
        const s = getComputedStyle(el);
        out.push({ h: Math.round(el.getBoundingClientRect().height), d: s.display, fs: s.fontSize, w: Math.round(el.getBoundingClientRect().width), t: (el.textContent||'').trim().slice(0,30) });
      }
      const f = document.querySelector('#scanner .found');
      return { rules: out, found: f ? Math.round(f.getBoundingClientRect().height) : null, foundInner: f ? f.scrollHeight : null };
    })()`);
    for (const x of r.rules) console.log(`  h=${String(x.h).padStart(4)} w=${x.w} display=${x.d} fs=${x.fs}  ${x.t}`);
    console.log("  found panel:", r.found, "inner:", r.foundInner);
  }

  if (process.env.CS) {
    const c = await ev(`(() => {
      const out = [];
      for (const id of ['gates','order','faq','problem']) {
        const e = document.getElementById(id); if (!e) continue;
        const s = getComputedStyle(e);
        out.push({ id, h: s.height, mh: s.minHeight, pad: s.paddingTop + '/' + s.paddingBottom, disp: s.display, box: Math.round(e.getBoundingClientRect().height) });
      }
      return { svh: CSS.supports('height','100svh'), rows: out };
    })()`);
    console.log("svh supported:", c.svh);
    for (const r of c.rows) console.log(`  ${r.id.padEnd(9)} height=${r.h.padEnd(10)} min-height=${r.mh.padEnd(10)} pad=${r.pad.padEnd(14)} display=${r.disp.padEnd(6)} box=${r.box}`);
  }

  if (process.env.HEIGHTS) {
    const h = await ev(`(() => {
      const out = [];
      for (const sec of document.querySelectorAll('main > section')) {
        const r = sec.getBoundingClientRect();
        out.push({ id: sec.id || sec.className, h: Math.round(r.height), kids: [...sec.querySelectorAll(':scope > .wrap > *')].map(k => ({ c: (k.className||k.tagName).slice(0,28), h: Math.round(k.getBoundingClientRect().height) })) });
      }
      return out;
    })()`);
    for (const sec of h) { console.log(`\n${sec.id}  h=${sec.h}`); for (const k of sec.kids) console.log(`    ${String(k.h).padStart(5)}  ${k.c}`); }
  }

  const out = await ev(`(() => {
    const vw = document.documentElement.clientWidth;
    const sw = document.documentElement.scrollWidth;
    const sel = (e) => { const p = []; let n = e; for (let i=0;n && n.nodeType===1 && i<4;i++,n=n.parentElement) {
      p.unshift(n.tagName.toLowerCase() + (n.id?'#'+n.id:'') + (n.className && typeof n.className==='string' ? '.'+n.className.trim().split(/\\s+/).slice(0,2).join('.') : '')); }
      return p.join(' > '); };
    const bad = [];
    for (const e of document.querySelectorAll('*')) {
      const r = e.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.right > vw + 1) bad.push({ sel: sel(e), right: Math.round(r.right), w: Math.round(r.width), text: (e.textContent||'').trim().slice(0,40) });
    }
    bad.sort((a,b)=>b.right-a.right);
    return { vw, sw, innerHeight, bad: bad.slice(0, 14) };
  })()`);

  if (errs.length) { console.log("PAGE ERRORS:"); errs.slice(0,8).forEach((e) => console.log("  !", e)); } else console.log("no page errors");
  console.log(`viewport ${out.vw} · scrollWidth ${out.sw} · innerHeight ${out.innerHeight}`);
  if (!out.bad.length) console.log("nothing past the right edge");
  for (const b of out.bad) console.log(`  right ${String(b.right).padStart(5)}  w ${String(b.w).padStart(5)}  ${b.sel}\n           "${b.text}"`);
} finally {
  kill(); server.close();
}
process.exit(0);
