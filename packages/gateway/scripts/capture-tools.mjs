#!/usr/bin/env node
/**
 * Capture a real server's tools/list into catalog/fixtures/<id>.tools.json.
 *
 * Packs are only trusted when their tool names come from a run like this, so
 * the fixture records what was run and when, next to the names it returned.
 *
 *   node scripts/capture-tools.mjs <id> stdio <command> [args...]
 *   node scripts/capture-tools.mjs <id> http <url>
 *
 * Env for a stdio server is taken from CAPTURE_ENV_<NAME>=value (dummy keys
 * only: the value is never written to the fixture).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [id, kind, target, ...rest] = process.argv.slice(2);
if (!id || !kind || !target) {
  console.error("usage: capture-tools.mjs <id> stdio|http <command|url> [args...]");
  process.exit(2);
}

const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
for (const [k, v] of Object.entries(process.env)) {
  if (k.startsWith("CAPTURE_ENV_") && v !== undefined) env[k.slice("CAPTURE_ENV_".length)] = v;
}

const transport =
  kind === "http"
    ? new StreamableHTTPClientTransport(new URL(target))
    : new StdioClientTransport({ command: target, args: rest, env, stderr: "ignore" });
const client = new Client({ name: "hmcp-capture", version: "0" });
await client.connect(transport);
const tools = [];
let cursor;
do {
  const page = await client.listTools(cursor ? { cursor } : {});
  tools.push(...page.tools);
  cursor = page.nextCursor;
} while (cursor);
const version = client.getServerVersion();
await client.close();

const out = {
  id,
  capturedAt: new Date().toISOString(),
  ran: kind === "http" ? { transport: "http", url: target } : { transport: "stdio", command: target, args: rest },
  server: version ?? null,
  tools: tools
    .map((t) => ({ name: t.name, ...(t.annotations ? { annotations: t.annotations } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name))
};
const file = join(dirname(fileURLToPath(import.meta.url)), "..", "catalog", "fixtures", `${id}.tools.json`);
writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
console.log(`${id}: ${tools.length} tools -> ${file}`);
