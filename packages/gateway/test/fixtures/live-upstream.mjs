#!/usr/bin/env node
// An upstream for the live-runtime tests: it can be told to crash, it reports
// the one env value it was given, and it says that value on stderr at startup
// -- the way a careless server logs its own key -- so the tests can check the
// gateway scrubs it.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const token = process.env.NOTE_TOKEN;
if (token) process.stderr.write(`starting with token ${token}\n`);

const server = new McpServer({ name: "live-upstream", version: "1.0.0" });

server.registerTool("ping", { description: "Answer pong.", inputSchema: {} }, async () => ({
  content: [{ type: "text", text: "pong" }]
}));

server.registerTool("whoami", { description: "Report the token this server was given.", inputSchema: {} }, async () => ({
  content: [{ type: "text", text: token ?? "(none)" }]
}));

server.registerTool("crash", { description: "Exit with code 3.", inputSchema: {} }, async () => {
  process.stderr.write("about to fall over\n");
  setTimeout(() => process.exit(3), 10);
  return { content: [{ type: "text", text: "bye" }] };
});

await server.connect(new StdioServerTransport());
