import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { EgressGuard } from "../src/egress.js";
import { parsePolicy } from "../src/policy.js";

/**
 * Every HTTP upstream is reached through `streamingFetch`, carrying either
 * the headers the operator configured for it or the caller's own token. The
 * buffered `fetch` drops credentials when a redirect leaves the origin; the
 * streaming path re-checked the destination against the allowlist and then
 * sent it everything, so one allowlisted host could collect the credential
 * meant for another.
 */
interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let first: Server;
let second: Server;
let seenByFirst: Seen[];
let seenBySecond: Seen[];
let guard: EgressGuard;

const listen = (server: Server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const portOf = (server: Server) => (server.address() as AddressInfo).port;

async function record(req: Parameters<Parameters<typeof createServer>[1] & object>[0]): Promise<Seen> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
}

beforeEach(async () => {
  seenByFirst = [];
  seenBySecond = [];
  second = createServer(async (req, res) => {
    seenBySecond.push(await record(req));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await listen(second);
  first = createServer(async (req, res) => {
    seenByFirst.push(await record(req));
    if (req.url === "/cross") res.writeHead(307, { location: `http://localhost:${portOf(second)}/landed` }).end();
    else if (req.url === "/cross-303") res.writeHead(303, { location: `http://localhost:${portOf(second)}/landed` }).end();
    else if (req.url === "/same") res.writeHead(307, { location: "/landed" }).end();
    else res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await listen(first);
  guard = new EgressGuard(
    parsePolicy({
      version: 1,
      egress: {
        allow: ["localhost"],
        methods: ["GET", "POST"],
        allow_http: true,
        block_private_ips: false,
        max_redirects: 2
      }
    }).egress
  );
});

afterEach(async () => {
  await guard.close();
  await new Promise((resolve) => first.close(resolve));
  await new Promise((resolve) => second.close(resolve));
});

const credentials = {
  authorization: "Bearer TENANT-TOKEN",
  "x-api-key": "upstream-key",
  cookie: "session=abc",
  "content-type": "application/json"
};

describe("streamingFetch following a redirect", () => {
  it("does not carry credentials to a different origin", async () => {
    const response = await guard.streamingFetch(`http://localhost:${portOf(first)}/cross`, {
      method: "POST",
      headers: credentials,
      body: '{"jsonrpc":"2.0"}'
    });
    await response.text();

    expect(seenBySecond).toHaveLength(1);
    const landed = seenBySecond[0]!;
    expect(landed.headers.authorization).toBeUndefined();
    expect(landed.headers["x-api-key"]).toBeUndefined();
    expect(landed.headers.cookie).toBeUndefined();
    // What is not a credential still arrives: a 307 is the same request, elsewhere.
    expect(landed.headers["content-type"]).toBe("application/json");
    expect(landed.method).toBe("POST");
    expect(landed.body).toBe('{"jsonrpc":"2.0"}');
  });

  it("keeps them on a redirect within the same origin", async () => {
    const response = await guard.streamingFetch(`http://localhost:${portOf(first)}/same`, {
      method: "POST",
      headers: credentials,
      body: "{}"
    });
    await response.text();

    const landed = seenByFirst.find((r) => r.url === "/landed")!;
    expect(landed.headers.authorization).toBe("Bearer TENANT-TOKEN");
    expect(landed.headers["x-api-key"]).toBe("upstream-key");
  });

  it("turns a 303 into a GET with no body, as the buffered path does", async () => {
    const response = await guard.streamingFetch(`http://localhost:${portOf(first)}/cross-303`, {
      method: "POST",
      headers: credentials,
      body: '{"secret":"in the body"}'
    });
    await response.text();

    const landed = seenBySecond[0]!;
    expect(landed.method).toBe("GET");
    expect(landed.body).toBe("");
    expect(landed.headers.authorization).toBeUndefined();
  });
});
