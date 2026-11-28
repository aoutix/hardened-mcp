#!/usr/bin/env node
// A server advertising the filesystem server's tool names, so the pack that
// classifies them can be exercised without installing the real one.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fs-like", version: "1.0.0" });
const text = (v) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

server.registerTool("read_text_file", { description: "Read a file.", inputSchema: { path: z.string() } }, async ({ path }) =>
  text({ path, body: "contents" })
);
server.registerTool(
  "write_file",
  { description: "Write a file.", inputSchema: { path: z.string(), content: z.string() } },
  async ({ path }) => text({ path, written: true })
);
server.registerTool(
  "move_file",
  { description: "Move a file.", inputSchema: { source: z.string(), destination: z.string() } },
  async ({ source, destination }) => text({ source, destination, moved: true })
);

await server.connect(new StdioServerTransport());
