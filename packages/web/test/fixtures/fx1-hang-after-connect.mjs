#!/usr/bin/env node
// A server that answers the handshake and then never answers again: it lists
// no tools, ever. Writes its pid to the file named in argv[2], so a test can
// check it was stopped.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

writeFileSync(process.argv[2], String(process.pid));
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hang", version: "1" } }
      }) + "\n"
    );
  }
  // Everything else, tools/list included, waits forever.
});
// Like most servers, it exits when its stdin closes -- which is how a client
// that gives up on it says so.
