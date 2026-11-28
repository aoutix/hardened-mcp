import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { EgressGuard, parsePolicy } from "../src/index.js";

/**
 * The body cap, on a stream that is allowed to be endless.
 *
 * `max_body_bytes` exempted `text/event-stream` outright, which it had to:
 * the whole point of a long-lived stream is that its total length is not
 * known, so a total cap would cut off a healthy upstream. But the exemption
 * was unconditional, so an upstream that opened an event and then never ended
 * it grew the SDK's buffer with no ceiling at all -- one connection, one
 * event, memory until the process dies.
 *
 * The bound that fits this shape is per event: a stream may run as long as it
 * likes, and no single event may exceed the cap. That is the same number doing
 * the same job, measured between delimiters instead of over the connection.
 */
let server: Server;
let port: number;

const guard = (overrides: Record<string, unknown> = {}): EgressGuard =>
  new EgressGuard(
    parsePolicy({
      version: 1,
      defaults: { mode: "read-only" },
      egress: {
        allow: [`127.0.0.1:${port}`],
        allow_http: true,
        allow_ip_literals: true,
        block_private_ips: false,
        methods: ["GET", "POST"],
        ...overrides
      }
    }).egress
  );

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/endless-event") {
      // One event, opened and never terminated: no blank line, ever.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: ");
      let sent = 0;
      const chunk = "A".repeat(64 * 1024);
      const push = (): void => {
        while (sent < 4 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", push);
            return;
          }
        }
      };
      push();
      return;
    }
    if (url.pathname === "/many-events") {
      // A long stream of small, properly terminated events: the healthy case
      // a total cap would have broken.
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 2000; i += 1) res.write(`data: {"n":${i}}\n\n`);
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function drain(response: { body: unknown }): Promise<void> {
  const stream = (response as unknown as Response).body;
  if (!stream) return;
  const reader = stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

describe("an event stream under the body cap", () => {
  it("refuses a single event larger than the cap", async () => {
    const g = guard({ max_body_bytes: 256 * 1024 });
    const response = await g.streamingFetch(`http://127.0.0.1:${port}/endless-event`);
    await expect(drain(response)).rejects.toThrow(/max_body_bytes/);
  });

  it("still carries a long stream of small events", async () => {
    const g = guard({ max_body_bytes: 256 * 1024 });
    const response = await g.streamingFetch(`http://127.0.0.1:${port}/many-events`);
    // 2000 events, far more than the cap in total, none of them near it.
    await expect(drain(response)).resolves.toBeUndefined();
  });
});
