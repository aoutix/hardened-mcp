#!/usr/bin/env node
// A server whose tools list without a key, like Brave Search, but whose
// search refuses a wrong key: what Test it's check call is for.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "mock-search", version: "1.0.0" });
server.registerTool("web_search", { description: "Search the web.", inputSchema: { query: z.string() } }, async () => {
  const key = process.env.SEARCH_KEY ?? "";
  if (key === "rate") return { isError: true, content: [{ type: "text", text: "429 Too Many Requests: rate limit" }] };
  if (key !== "good") return { isError: true, content: [{ type: "text", text: `API error: 422 SUBSCRIPTION_TOKEN_INVALID: The provided API key ${key} is invalid.` }] };
  return { content: [{ type: "text", text: "1 result" }] };
});
await server.connect(new StdioServerTransport());
