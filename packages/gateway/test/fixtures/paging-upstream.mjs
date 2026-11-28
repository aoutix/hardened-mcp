#!/usr/bin/env node
/*
 * An upstream that paginates, which the protocol allows for every list call
 * and real servers do once their inventory is large enough.
 *
 * Written against the low-level `Server` because the high-level helper always
 * answers in one page, and one page is exactly what this fixture must not do.
 * Two tools, two resources, two templates and two prompts, each served one per
 * page, so a client that reads the first page and stops sees half of each.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "paging", version: "1.0.0" },
  { capabilities: { tools: {}, resources: {}, prompts: {} } }
);

const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };

const TOOLS = [
  { name: "first_tool", description: "Fetch the first thing.", inputSchema: schema },
  { name: "second_tool", description: "Fetch the second thing.", inputSchema: schema }
];
const RESOURCES = [
  { uri: "docs://first", name: "first", description: "The first doc.", mimeType: "text/plain" },
  { uri: "docs://second", name: "second", description: "The second doc.", mimeType: "text/plain" }
];
const TEMPLATES = [
  { uriTemplate: "docs://a/{id}", name: "a", description: "Template a.", mimeType: "text/plain" },
  { uriTemplate: "docs://b/{id}", name: "b", description: "Template b.", mimeType: "text/plain" }
];
const PROMPTS = [
  { name: "first_prompt", description: "The first prompt.", arguments: [] },
  { name: "second_prompt", description: "The second prompt.", arguments: [] }
];

/**
 * One item per page. The cursor is the index of the next item, as an opaque
 * string -- the protocol says a client must not interpret it, so this makes a
 * client that tries look wrong.
 */
function page(items, cursor) {
  const start = cursor === undefined ? 0 : Number(cursor);
  const slice = items.slice(start, start + 1);
  const next = start + 1 < items.length ? String(start + 1) : undefined;
  return { slice, ...(next === undefined ? {} : { nextCursor: next }) };
}

server.setRequestHandler(ListToolsRequestSchema, (req) => {
  const { slice, nextCursor } = page(TOOLS, req.params?.cursor);
  return { tools: slice, ...(nextCursor ? { nextCursor } : {}) };
});

server.setRequestHandler(ListResourcesRequestSchema, (req) => {
  const { slice, nextCursor } = page(RESOURCES, req.params?.cursor);
  return { resources: slice, ...(nextCursor ? { nextCursor } : {}) };
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, (req) => {
  const { slice, nextCursor } = page(TEMPLATES, req.params?.cursor);
  return { resourceTemplates: slice, ...(nextCursor ? { nextCursor } : {}) };
});

server.setRequestHandler(ListPromptsRequestSchema, (req) => {
  const { slice, nextCursor } = page(PROMPTS, req.params?.cursor);
  return { prompts: slice, ...(nextCursor ? { nextCursor } : {}) };
});

server.setRequestHandler(CallToolRequestSchema, (req) => ({
  content: [{ type: "text", text: `called ${req.params.name}` }]
}));

server.setRequestHandler(ReadResourceRequestSchema, (req) => ({
  contents: [{ uri: req.params.uri, text: "contents" }]
}));

server.setRequestHandler(GetPromptRequestSchema, (req) => ({
  messages: [{ role: "user", content: { type: "text", text: `prompt ${req.params.name}` } }]
}));

await server.connect(new StdioServerTransport());
