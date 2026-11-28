import { DatabaseSync } from "node:sqlite";
import { ApprovalStore } from "../../../packages/core/dist/index.js";
import { readdirSync, writeFileSync } from "node:fs";
const dir = process.argv[2];
const info = (p) => { const db = new DatabaseSync(p); const v = db.prepare("PRAGMA user_version").get().user_version; const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name); const counts = Object.fromEntries(t.map(n => [n, db.prepare(`SELECT COUNT(*) c FROM ${n}`).get().c])); db.close(); return { user_version: v, counts }; };
for (const f of readdirSync(dir).filter(f => f.endsWith(".sqlite"))) {
  const p = `${dir}/${f}`;
  console.log(f, "before:", JSON.stringify(info(p)));
  try { const s = new ApprovalStore(p); const scopes = s.listScopes(); s.close(); console.log(f, "after: ", JSON.stringify(info(p)), "scopes:", JSON.stringify(scopes).slice(0, 200)); } catch (e) { console.log(f, "OPEN FAILED:", e.message); }
}
// a database from the future
const fut = `${dir}/future.sqlite`; { const db = new DatabaseSync(fut); db.exec("CREATE TABLE approvals (id TEXT PRIMARY KEY); PRAGMA user_version = 99"); db.close(); }
try { new ApprovalStore(fut).close(); console.log("future db: opened without complaint"); } catch (e) { console.log("future db:", e.message.slice(0, 260)); }
// not a database
writeFileSync(`${dir}/garbage.sqlite`, "this is not sqlite");
try { new ApprovalStore(`${dir}/garbage.sqlite`).close(); console.log("garbage: opened"); } catch (e) { console.log("garbage file:", e.message.slice(0, 200)); }
