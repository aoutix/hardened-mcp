import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { serveHttp, type ServeHttpOptions, type ServingHttp } from "../src/serve-http.js";

/**
 * Who may talk to a gateway that is listening on a socket.
 *
 * Stdio needs no answer: only the process that spawned the gateway can reach
 * it. HTTP does, and a gateway with no tenant block had none -- it would bind
 * to every interface and answer whoever connected, with no warning. Those
 * callers get every tool the policy allows.
 */
const UPSTREAM = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-upstream.mjs");
const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
});

let dir: string;
let gateway: Gateway;
let serving: ServingHttp | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-httpauth-"));
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "http-auth",
      policy: { version: 1 },
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    }),
    policy: parsePolicy({
      version: 1,
      rules: [{ id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }],
      approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
      audit: { path: join(dir, "audit.jsonl") }
    }),
    cwd: dir
  });
  await gateway.connectUpstreams();
});

afterEach(async () => {
  if (serving) await serving.close();
  serving = undefined;
  await gateway.close();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(options: Partial<ServeHttpOptions> = {}): Promise<ServingHttp> {
  serving = await serveHttp(gateway, { port: 0, ...options });
  return serving;
}

function post(headers: Record<string, string>, body = INIT): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: serving!.port,
        path: "/mcp",
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }
      },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("binding beyond loopback", () => {
  it("is refused when nothing could tell one caller from another", async () => {
    await expect(serve({ host: "0.0.0.0", allowedHosts: ["gw.internal"] })).rejects.toThrow(/HMCP_GATEWAY_TOKEN/);
  });

  it("is allowed once callers have to present a token", async () => {
    await serve({ host: "0.0.0.0", allowedHosts: ["127.0.0.1"], bearerToken: "s3cret-token-value" });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer s3cret-token-value" })).status).toBe(200);
  });

  it("stays available on loopback with no token, as before", async () => {
    await serve();
    expect((await post({})).status).toBe(200);
  });
});

describe("a static bearer token", () => {
  beforeEach(async () => {
    await serve({ bearerToken: "s3cret-token-value" });
  });

  it("is required on every request, not once per session", async () => {
    const opened = await post({ authorization: "Bearer s3cret-token-value" });
    expect(opened.status).toBe(200);
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post({ authorization: "Bearer s3cret-token-value-and-more" })).status).toBe(401);
  });

  it("does not say whether the token was missing or wrong", async () => {
    const missing = await post({});
    const wrong = await post({ authorization: "Bearer wrong" });
    expect(missing.body).toBe(wrong.body);
    expect(wrong.body).not.toContain("s3cret");
  });

  it("lets a real client through when it sends the token", async () => {
    const client = new Client({ name: "agent", version: "1" }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${serving!.port}/mcp`), {
        requestInit: { headers: { authorization: "Bearer s3cret-token-value" } }
      })
    );
    try {
      const result = (await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } })) as {
        isError?: boolean;
      };
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
    }
  });
});

describe("a request that says it comes from a web page", () => {
  it("is refused unless that origin was allowed", async () => {
    await serve();
    const refused = await post({ origin: "https://evil.example" });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatch(/origin/i);
  });

  it("is answered for an origin the operator named", async () => {
    await serve({ allowedOrigins: ["http://localhost:6274"] });
    expect((await post({ origin: "http://localhost:6274" })).status).toBe(200);
    expect((await post({ origin: "http://localhost:6275" })).status).toBe(403);
  });

  it("does not affect a client that sends no Origin, which is every MCP client that is not a browser", async () => {
    await serve();
    expect((await post({})).status).toBe(200);
  });
});

describe("the number of open sessions", () => {
  it("is capped, so initialize cannot be used to exhaust the process", async () => {
    await serve({ maxSessions: 3 });
    for (let i = 0; i < 3; i++) expect((await post({})).status).toBe(200);
    const fourth = await post({});
    expect(fourth.status).toBe(503);
    expect(serving!.sessionCount()).toBe(3);
  });
});
