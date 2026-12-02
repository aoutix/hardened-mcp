/* page-test.mjs — drive the landing page in a real browser and assert what it says and does.
   The claims asserted here are the ones that go stale when hardened-mcp changes: the counts,
   the order of the checks, and the one island that has state.
   node scripts/page-test.mjs */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const ROOT = path.resolve("dist");
const chrome = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(5402, "127.0.0.1", r));

const profile = path.resolve(".taste-skill/pagetest");
fs.mkdirSync(profile, { recursive: true });
try { fs.rmSync(path.join(profile, "DevToolsActivePort")); } catch {}
const child = spawn(chrome, ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run",
  "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars", "--mute-audio", "--disable-gpu",
  "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${extra ? "  — " + extra : ""}`); } };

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
  subs.push((m) => { if (m.method === "Runtime.exceptionThrown") errs.push((m.params.exceptionDetails.exception?.description || "").split("\n")[0]); });
  await S("Page.enable"); await S("Runtime.enable");
  await S("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await S("Page.navigate", { url: "http://127.0.0.1:5402/index.html" });
  await sleep(2600);
  const text = () => ev("document.body.innerText");

  console.log("\n— the counts match the product —");
  ok("the hero says six checks", /Checks on every action\s*6/.test((await text()).replace(/\n/g, " ")));
  ok("the hero says 3,000+ tests", /3,000\+/.test(await text()));
  ok("the console says ten screens", /ten screens in all/.test(await ev(`document.getElementById('console').innerText`)));
  /* the version is printed twice. Pinning the number would fail every release, so the guard is
     that the two agree: a bump done in one place and not the other is the drift that happens. */
  {
    /* textContent: the close sits in a collapsed details, which innerText does not reach */
    const where = [".hero__kicker", ".close__soon-head"];
    const vs = [];
    for (const sel of where) vs.push((await ev(`document.querySelector('${sel}').textContent`)).match(/0\.\d+\.\d+/)?.[0]);
    ok("the version is printed twice and agrees", vs.every(Boolean) && vs[0] === vs[1], vs.join(" vs "));
  }
  ok("the claude.ai connector is answered", /custom connector/.test(await ev(`document.getElementById('faq').innerText`)));
  ok("nine scanner rules are listed", (await ev(`document.querySelectorAll('#scanner .rule__id').length`)) === 9);
  ok("HMCP008 is gone", !/HMCP008/.test(await ev(`document.getElementById('scanner').innerText`)));
  ok("six checks are listed", (await ev(`document.querySelectorAll('#gates .gate').length`)) === 6);
  ok("the pipeline draws six boxes", (await ev(`document.querySelectorAll('#gates .pipe__box rect').length`)) === 6);

  console.log("\n— the checks are in the order decide() runs them —");
  ok("limits are weighed before what the tool does",
    (await ev(`[...document.querySelectorAll('#gates .pipe__name text')].map(t => t.textContent).join('|')`))
      === "Switched off|Account|Limits|What it does|Rules|Default");

  console.log("\n— the new sections are on the page —");
  for (const [id, heading] of [["start", "Starts by watching"], ["bounds", "How far each tool may go"], ["trust", "What a reviewer can check"]]) {
    ok(`#${id} is present and headed "${heading}"`, (await ev(`document.querySelector('#${id} h2')?.textContent`)) === heading);
  }
  ok("observe mode says it protects nothing", /protects nothing/.test(await ev(`document.getElementById('start').innerText`)));
  ok("the guided setup is named", /Seven steps, twenty tool servers.*eleven coding apps/s.test(await ev(`document.getElementById('start').innerText`)));
  /* `npx hardened-mcp` opens the console on its guide; `hmcp-gateway adopt` is the terminal
     path and does something else, so the command and the sentence have to move together */
  ok("Try it now offers the console command", /npx hardened-mcp/.test(await ev(`document.querySelector('.close__cmd').textContent`)));
  /* textContent, not innerText: the details is collapsed, so innerText stops at the summary */
  ok("and describes the guide, not adopt", /setup guide in your browser/.test(await ev(`document.querySelector('.close__try').textContent`)));
  ok("the published self-audit is named", /Forty-three fixed, seven still open/.test(await ev(`document.getElementById('trust').innerText`)));

  console.log("\n— day one, and switched on —");
  ok("the setup island mounted", (await ev(`!!document.querySelector('#start .wch')`)) === true);
  ok("day one stops nothing", (await ev(`[...document.querySelectorAll('#start .wch__badge')].every(b => b.textContent.trim() === 'ran')`)) === true);
  await ev(`[...document.querySelectorAll('#start .wch__opt')].find(b => /Protecting/.test(b.textContent)).click()`);
  await sleep(150);
  {
    const badges = await ev(`[...document.querySelectorAll('#start .wch__badge')].map(b => b.textContent.trim()).join('|')`);
    ok("switched on, two of the four stop", badges === "ran|waits for you|refused|waits for you", badges);
  }

  console.log("\n— the tool list can be read to its end —");
  ok("the last tool is reachable", (await ev(`(() => {
    const rows = document.querySelector('#risk .cw-rows');
    if (!rows) return false;
    rows.scrollTop = rows.scrollHeight;
    const last = rows.lastElementChild;
    const r = last.getBoundingClientRect(), c = rows.getBoundingClientRect();
    return r.bottom <= c.bottom + 1;
  })()`)) === true);

  console.log("\n— the bound decides, not the tool —");
  const slide = async (i) => ev(`(() => {
    const r = document.querySelector('#bounds .bnd__range');
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    set.call(r, '${i}');
    r.dispatchEvent(new Event('input', { bubbles: true }));
    r.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  ok("the island mounted", (await ev(`!!document.querySelector('#bounds .bnd__range')`)) === true);
  await slide(0.2); await sleep(150);
  ok("under the limit it runs", /runs/.test(await ev(`document.querySelector('#bounds .bnd__pill').textContent`))
    && /Inside the limit/.test(await ev(`document.getElementById('bounds').innerText`)));
  await slide(1); await sleep(150);
  const over = await ev(`document.getElementById('bounds').innerText`);
  ok("over the limit it is held for a person", /held for you/.test(await ev(`document.querySelector('#bounds .bnd__pill').textContent`))
    && /waits for a person/.test(over));
  ok("the amount shown is the one above the limit", /250,000/.test(over));
  ok("the rule never moves", /max: 50000/.test(over));

  console.log("\n— the claims we may not make —");
  const body = (await text()).toLowerCase();
  ok("never says it blocks prompt injection", !/blocks prompt injection/.test(body));
  ok("never says it detects malicious requests", !/detects malicious requests/.test(body));
  ok("never says the log is tamper-proof", !/is tamper-proof/.test(body.replace(/tamper-evident, not tamper-proof/g, "")));
  /* the licence is PolyForm Internal Use with a personal-use grant: source-available, not open source */
  ok("never calls itself open source", !/open source/.test(body));
  ok("never says it is unreleased", !/not released|coming soon/.test(body));

  ok("no page errors", errs.length === 0, errs.join(" | "));
} finally {
  try { child.kill(); } catch {}
  server.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
