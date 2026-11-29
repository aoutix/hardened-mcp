#!/usr/bin/env node
// A stand-in for GitHub's MCP server, for the console's GitHub tests: two
// tools that only look and three that change a repository, under the names
// GitHub's server uses. Nothing here reaches GitHub.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "github-like", version: "1.0.0" });
const ok = () => ({ content: [{ type: "text", text: "{}" }] });

server.registerTool("get_file_contents", { description: "Read a file.", inputSchema: { path: z.string() } }, ok);
server.registerTool("list_issues", { description: "List issues.", inputSchema: { repo: z.string() } }, ok);
server.registerTool("create_or_update_file", { description: "Write a file.", inputSchema: { path: z.string() } }, ok);
server.registerTool("push_files", { description: "Push files.", inputSchema: { branch: z.string() } }, ok);
server.registerTool("merge_pull_request", { description: "Merge a pull request.", inputSchema: { number: z.number() } }, ok);
// One more tool, named by the test, for a name GitHub's server uses that the pack doesn't know.
if (process.env.GH_FIXTURE_EXTRA) {
  server.registerTool(process.env.GH_FIXTURE_EXTRA, { description: "Another tool.", inputSchema: { id: z.string() } }, ok);
}

await server.connect(new StdioServerTransport());
