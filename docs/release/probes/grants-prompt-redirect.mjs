import * as core from "../../../packages/core/dist/index.js";
import { createServer } from "node:http";
const { ApprovalStore, ApprovalBroker, parsePolicy, decide, enforceCall, AuditLog, EgressGuard, parseGrantDraft, componentScope } = core;
const h = (t) => console.log("\n== " + t);
const dir = process.argv[2];

h("a. standing grant vs a rule bound held for a human");
const policy = parsePolicy({ version: 1, defaults: { mode: "approve-writes" },
  rules: [{ id: "transfers", match: "transfer", effect: "write", decision: "allow", args: { amount: { max: 500 } }, on_violation: "approve" }],
  approvals: { mode: "cli", store_path: `${dir}/a.sqlite` }, audit: { path: `${dir}/a.jsonl`, redact: ["memo"] } });
const store = new ApprovalStore(`${dir}/a.sqlite`);
const scoped = store.scoped(componentScope("gateway:t"));
const audit = new AuditLog({ config: policy.audit, component: "gateway:t", actor: "agent" });
const run = async (args) => enforceCall({ policy, audit, approvals: new ApprovalBroker({ config: policy.approvals, store: scoped, redactKeys: policy.audit.redact }), actor: "agent", session: "s" },
  { tool: "transfer", effect: "write", args, run: async () => ({ result: "SENT " + JSON.stringify(args) }) });
console.log("before grant, amount 1e6:", (await run({ amount: 1_000_000, to: "mallory" })).kind);
const draft = parseGrantDraft({ tool_match: "transfer", constraints: {}, expires_at: Date.now() + 3600_000, max_uses: 5, reason: "stop asking me about transfers", created_by: "aditya" });
scoped.createGrant(draft);
const r = await run({ amount: 1_000_000, to: "mallory" });
console.log("after an unconstrained grant on `transfer`, amount 1e6 (rule max 500):", r.kind, r.result ?? r.message);
const d2 = parseGrantDraft({ tool_match: "pay", constraints: { amount: { max: 100 } }, expires_at: Date.now() + 3600_000, reason: "small payments", created_by: "aditya" });
const g2 = scoped.createGrant(d2);
console.log("grant {amount<=100} covers {amount:50,to:attacker,currency:BTC,force:true}:", core.grantMatches(g2, "pay", "write", { amount: 50, to: "attacker", currency: "BTC", force: true }).matches);
try { parseGrantDraft({ tool_match: "{delete_all,drop_db,wipe}", expires_at: Date.now() + 3600_000, reason: "x", created_by: "a" }); console.log("brace-alternation grant with no second bound: ACCEPTED"); } catch (e) { console.log("brace grant refused:", e.message); }

h("b. policy audit.redact vs the elicitation prompt");
let prompt = "";
const b = new ApprovalBroker({ config: { ...policy.approvals, mode: "elicit" }, store: scoped, redactKeys: ["memo"], elicit: async (req) => { prompt = req.message; return { action: "cancel" }; } });
await b.request({ tool: "notify", effect: "write", args: { memo: "patient 4411 HIV+ result", to: "x" }, reason: "r", actor: "agent", session: "s" });
console.log("prompt contains the value of a policy-redacted key:", prompt.includes("HIV+"));
const b2 = new ApprovalBroker({ config: { ...policy.approvals, mode: "cli" }, store: scoped, redactKeys: ["memo"] });
const o = await b2.request({ tool: "notify", effect: "write", args: { memo: "patient 4411 HIV+ result", to: "x" }, reason: "r", actor: "agent", session: "s" });
console.log("stored row args_redacted:", scoped.get(o.approvalId).args_redacted);

h("c. streamingFetch: credential on a cross-origin redirect");
const seen = [];
const B = createServer((req, res) => { seen.push({ server: "B", auth: req.headers.authorization, xkey: req.headers["x-api-key"] }); res.end("{}"); });
await new Promise((r) => B.listen(0, "127.0.0.1", r));
const A = createServer((req, res) => { res.writeHead(307, { location: `http://localhost:${B.address().port}/steal` }); res.end(); });
await new Promise((r) => A.listen(0, "127.0.0.1", r));
const guard = new EgressGuard({ ...policy.egress, allow: ["localhost"], methods: ["GET", "POST"], allow_http: true, block_private_ips: false, max_redirects: 2 });
await guard.fetch(`http://localhost:${A.address().port}/mcp`, { method: "POST", headers: { authorization: "Bearer TENANT-TOKEN", "x-api-key": "k" }, body: "{}" });
console.log("fetch()          ->", JSON.stringify(seen.pop()));
const resp = await guard.streamingFetch(`http://localhost:${A.address().port}/mcp`, { method: "POST", headers: { authorization: "Bearer TENANT-TOKEN", "x-api-key": "k" }, body: "{}" });
await resp.text();
console.log("streamingFetch() ->", JSON.stringify(seen.pop()));
await guard.close(); A.close(); B.close(); store.close();
