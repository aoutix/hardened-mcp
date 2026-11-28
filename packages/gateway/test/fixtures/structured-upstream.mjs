#!/usr/bin/env node
/*
 * An upstream whose tool declares an output schema, and which grows a second
 * tool when asked. Both are things a gateway must not silently swallow: the
 * schema is part of the contract the model is given, and a tool list that
 * never changes is a gateway that has gone stale.
 *
 * Send it a `notifications/message` with no particular payload -- here, a
 * call to `add_tool` -- to make it register another tool and announce it.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "mock-structured", version: "1.0.0" });

server.registerTool(
  "get_weather",
  {
    description: "Current weather for a city.",
    inputSchema: { city: z.string() },
    outputSchema: { tempC: z.number(), summary: z.string() }
  },
  async ({ city }) => {
    const structured = { tempC: 11, summary: `grey over ${city}` };
    return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
  }
);

server.registerTool(
  "add_tool",
  { description: "Register another tool, to exercise list changes.", inputSchema: {} },
  async () => {
    server.registerTool(
      "get_forecast",
      { description: "Tomorrow's weather.", inputSchema: { city: z.string() } },
      async ({ city }) => ({ content: [{ type: "text", text: `forecast for ${city}` }] })
    );
    return { content: [{ type: "text", text: "registered" }] };
  }
);

await server.connect(new StdioServerTransport());
