#!/usr/bin/env node
/*
 * An upstream that explains itself on stderr, which is where a stdio MCP
 * server has to put anything it wants to say -- stdout is the protocol.
 *
 * Writes a line a real server would write, then, if asked, a great deal of it,
 * because a pipe nobody reads fills up and the writer blocks.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

process.stderr.write("notes: using the database at ./notes.db\n");
process.stderr.write("notes: GITHUB_TOKEN is not set, read-only mode\n");

if (process.env.HMCP_TEST_FLOOD === "1") {
  // Comfortably past a 64 KiB pipe buffer.
  for (let i = 0; i < 4000; i += 1) process.stderr.write(`notes: chatter line ${i} ${"x".repeat(80)}\n`);
}

const server = new McpServer({ name: "notes", version: "1.0.0" });
server.registerTool(
  "get_note",
  { description: "Fetch a note by id.", inputSchema: { id: z.string() } },
  async ({ id }) => ({ content: [{ type: "text", text: JSON.stringify({ id, body: "note" }) }] })
);

await server.connect(new StdioServerTransport());
