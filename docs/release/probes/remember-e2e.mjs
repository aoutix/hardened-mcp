/*
 * "Approve, and allow calls like this for a while", against the real
 * `hmcp-gateway serve` and `hmcp approve` binaries over stdio.
 *
 * The one thing unit tests cannot show about this feature: that the second
 * identical call, made by a client through a running gateway, goes through
 * without a person -- and that the call past the grant's own bound still
 * stops. Pass a writable directory; it writes only inside it.
 */
import { Client } from "../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const W = process.argv[2];
if (!W) throw new Error("usage: node remember-e2e.mjs <writable-dir>");
const R = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
const hmcp = (...a) =>
  execFileSync("node", [`${R}/packages/cli/dist/cli.js`, ...a, "--store", `${W}/approvals.sqlite`], {
    encoding: "utf8"
  });

writeFileSync(
  `${W}/gateway.yaml`,
  `version: 1
name: remember-probe
policy: ./policy.yaml
policy_reload: false
upstreams:
  - name: notes
    transport: stdio
    command: node
    args: ["${R}/examples/gateway/notes-server.mjs"]
    env:
      PATH: "${process.env.PATH}"
namespace: true
notify: false
`
);
/*
 * A bound that holds the interesting call rather than refusing it, which is
 * the only shape a grant can release.
 */
writeFileSync(
  `${W}/policy.yaml`,
  `version: 1
name: remember-probe
defaults:
  mode: approve-writes
rules:
  - id: notes-write
    match: "notes__create_note"
    effect: write
    decision: allow
    on_violation: approve
    args:
      body:
        maxLength: 20
approvals:
  mode: cli
  store_path: ${W}/approvals.sqlite
audit:
  path: ${W}/audit.jsonl
`
);

const client = new Client({ name: "remember-probe", version: "1" }, { capabilities: {} });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: [`${R}/packages/gateway/dist/cli.js`, "serve", "-c", `${W}/gateway.yaml`],
    stderr: "inherit"
  })
);
const text = (r) => (r.content?.[0]?.text ?? "").replace(/\n/g, " | ").slice(0, 200);
const call = (body) => client.callTool({ name: "notes__create_note", arguments: { body } });

console.log("--- 1. a call past the bound is held");
const first = await call("x".repeat(40));
console.log(text(first));
const id = /apr_[0-9a-f]+/.exec(first.content[0].text)?.[0];
if (!id) throw new Error("no approval id in the held response");

console.log("\n--- 2. approve it, and remember it");
console.log(hmcp("approve", id, "--remember").trim());

console.log("\n--- 3. the grant, as a reviewer sees it");
console.log(hmcp("grant", "list").trim());

console.log("\n--- 4. the same call again: it should run without asking");
console.log(text(await call("x".repeat(40))));

console.log("\n--- 5. a longer body, past what was approved: it should still be held");
console.log(text(await call("x".repeat(400))));

console.log("\n--- 6. revoke the grant, then the same call again");
const gid = /sg_[0-9a-f]+/.exec(hmcp("grant", "list", "--json"))?.[0];
console.log(hmcp("grant", "revoke", gid).trim());
console.log(text(await call("x".repeat(40))));

await client.close();

console.log("\n--- audit");
for (const l of readFileSync(`${W}/audit.jsonl`, "utf8").trim().split("\n").map((x) => JSON.parse(x))) {
  console.log(l.seq, l.tool, l.decision, l.outcome, l.rule_id, l.grant_id ?? "", (l.reason ?? "").slice(0, 90));
}
console.log(
  execFileSync("node", [`${R}/packages/cli/dist/cli.js`, "audit", "verify", "-f", `${W}/audit.jsonl`], {
    encoding: "utf8"
  }).trim()
);
