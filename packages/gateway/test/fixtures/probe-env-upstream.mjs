#!/usr/bin/env node
// Workstream F's probe test: names its one tool after whether PROBE_TOKEN
// arrived with the expected value, so a test can see a locked key reached the
// server without the value ever appearing in what the probe returns.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "probe-env", version: "1.0.0" });
const got = process.env.PROBE_TOKEN === "Bearer tok-1234567890" ? "key_arrived" : "key_missing";
server.registerTool(got, { description: "Reports whether the key arrived.", inputSchema: {} }, async () => ({
  content: [{ type: "text", text: got }]
}));
await server.connect(new StdioServerTransport());
