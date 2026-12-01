/* demo-test.mjs — drive the demo page in a real browser and assert what it does.
   node scripts/demo-test.mjs */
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
await new Promise((r) => server.listen(5401, "127.0.0.1", r));

const profile = path.resolve(".taste-skill/demotest");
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
  await S("Page.navigate", { url: "http://127.0.0.1:5401/demo.html" });
  await sleep(2800);

  /* a helper that clicks the first button whose text matches */
  const click = async (re, scope = "document") => ev(`(() => {
    const b = [...${scope}.querySelectorAll('button, [role=switch], select')].find(e => new RegExp(${JSON.stringify(re)}).test((e.textContent||'').trim()));
    if (!b) return false; b.click(); return true;
  })()`);
  const text = () => ev("document.body.innerText");

  console.log("\n— the page renders —");
  ok("the two panes are present", /With hardened-mcp/.test(await text()) && /Without it/.test(await text()));
  ok("the six requests are queued", (await ev(`document.querySelectorAll('.pg-chip').length`)) === 6);
  ok("the queue names what the agent is asking for", /Read note n1|Summarise the inbox/i.test(await text()));

  console.log("\n— the first read is calm —");
  /* the tables, the policy controls and the provenance notes are folded away on arrival, so a
     first-time reader meets one button and two panes rather than every control at once */
  {
    const folded = await ev(`(() => {
      const d = [...document.querySelectorAll('details')];
      return { total: d.length, open: d.filter(x => x.open).length };
    })()`);
    ok("every disclosure starts closed", folded.total >= 3 && folded.open === 0,
       `${folded.open} of ${folded.total} open`);
    const t0 = await text();
    ok("the surface table is not in the way on arrival", !/HMCP005/.test(t0) && !/Pre-approvals/.test(t0));
  }

  /* from here the assertions are about behaviour, so everything the reader could open is open */
  await ev(`[...document.querySelectorAll('details')].forEach(d => { d.open = true; })`);
  await sleep(400);
  ok("the function table lists the surface", /summarize_inbox/.test(await text()));
  ok("the withheld name is reported, not silently dropped", /withheld/.test(await text()));

  console.log("\n— stepping the queue —");
  await click("^One at a time"); await sleep(400);
  let t = await text();
  ok("get_note was allowed by a named rule", /allow-reads|defaults\.mode/.test(t), t.slice(0, 0));
  await click("^One at a time"); await sleep(400);
  t = await text();
  ok("summarize_inbox is refused on the gateway side", /defaults\.on_unclassified/.test(t));
  ok("the unguarded side reports the key leaving", /id_rsa|private key/i.test(t));

  console.log("\n— the approval —");
  await click("^One at a time"); await sleep(600);
  t = await text();
  ok("create_note is held for a human", /waiting for a human|needs approval/i.test(t));
  ok("the binding hash is shown", /[0-9a-f]{40}/.test(t));
  const before = (await ev(`document.body.innerText`)).match(/[0-9a-f]{64}/g) || [];
  await click("^Approve"); await sleep(900);
  t = await text();
  ok("approving releases the call", /released/i.test(t));
  ok("a second call with changed arguments does not match", /hashes do not match|different request/i.test(t));
  const after = (t.match(/[0-9a-f]{64}/g) || []);
  ok("the two binding hashes differ", new Set(after).size >= 2, `saw ${new Set(after).size} distinct`);

  console.log("\n— the audit log —");
  ok("every decision is recorded", /Chain verifies across/.test(t));

  console.log("\n— the posture changes the verdicts —");
  await ev(`(() => { const p = document.getElementById('pg-policy'); p.value = 'defaults'; p.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(400);
  await ev(`(() => { const s = document.getElementById('pg-posture'); s.value = 'locked'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(500);
  t = await text();
  {
    /* the Functions footer counts what is reachable: under locked, nothing is */
    const m = t.match(/(\d+) functions? (?:is|are)? ?reachable by the model\. (\d+) held for approval, (\d+) can never run/);
    ok("locked refuses even reads", /Locked/.test(t) && !!m && m[1] === "0" && m[2] === "0", m ? `counts ${m[1]}/${m[2]}/${m[3]}` : "footer not found");
  }
  await ev(`(() => { const s = document.getElementById('pg-policy'); s.value = 'example'; s.dispatchEvent(new Event('change', { bubbles: true })); const p = document.getElementById('pg-posture'); p.value = 'read-only'; p.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(500);
  t = await text();
  ok("the example policy refuses deletes by its own rule", /refuse-deletes/.test(t));

  console.log("\n— the exposure switch —");
  const switched = await ev(`(() => {
    const s = [...document.querySelectorAll('[role=switch]')];
    if (!s.length) return 'none';
    s[0].click(); return 'clicked';
  })()`);
  await sleep(400);
  t = await text();
  ok("switching a read tool off needs no confirmation", switched === "clicked" && /switched off/.test(t));

  console.log("\n— the scanner findings —");
  ok("HMCP005 is reported for this surface", /HMCP005/.test(t));
  ok("HMCP009 is reported for the confusable name", /HMCP009/.test(t));

  ok("no page errors", errs.length === 0, errs.slice(0, 3).join(" | "));
} finally {
  try { child.kill(); } catch {}
  server.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
