#!/usr/bin/env node
// An upstream with one tool whose name fits a client's 64-character limit
// when the server is used directly and does not once a gateway is in front.
// The long name is real: a release of the official GitHub server had it.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "long-names", version: "1.0.0" });
const ok = async () => ({ content: [{ type: "text", text: "ok" }] });

server.registerTool("get_issue", { description: "Get an issue.", inputSchema: {} }, ok);
server.registerTool(
  "add_pull_request_review_comment_to_pending_review",
  { description: "Add a comment to a pending review.", inputSchema: {} },
  ok
);

await server.connect(new StdioServerTransport());
