import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { EgressDenied, EgressGuard, parsePolicy, PolicySource } from "../src/index.js";

/*
 * Egress is in LIVE_POLICY_FIELDS, which is a claim that a reload reaches the
 * guard. These prove the guard's half of that claim: after `reconfigure`, the
 * next request is judged by the new rules -- in both directions -- and a
 * request already in flight is not torn down.
 */

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function local(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

const egress = (extra: Record<string, unknown> = {}) =>
  parsePolicy({ version: 1, egress: { allow_http: true, allow_ip_literals: true, block_private_ips: false, ...extra } })
    .egress;

describe("live egress", () => {
  it("applies a widened allowlist to the next request", async () => {
    const port = await local((_req, res) => res.end("ok"));
    const guard = new EgressGuard(egress({ allow: ["example.com"] }));
    try {
      await expect(guard.fetch(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ code: "host" });
      guard.reconfigure(egress({ allow: [`127.0.0.1:${port}`] }));
      const res = await guard.fetch(`http://127.0.0.1:${port}/`);
      expect(res.body.toString()).toBe("ok");
    } finally {
      await guard.close();
    }
  });

  it("applies a narrowed allowlist and methods to the next request", async () => {
    const port = await local((_req, res) => res.end("ok"));
    const guard = new EgressGuard(egress({ allow: [`127.0.0.1:${port}`], methods: ["GET", "POST"] }));
    try {
      expect((await guard.fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "x" })).status).toBe(200);
      guard.reconfigure(egress({ allow: [`127.0.0.1:${port}`], methods: ["GET"] }));
      expect(guard.check(`http://127.0.0.1:${port}/`, "POST").code).toBe("method");
      guard.reconfigure(egress({ allow: [] }));
      await expect(guard.fetch(`http://127.0.0.1:${port}/`)).rejects.toBeInstanceOf(EgressDenied);
    } finally {
      await guard.close();
    }
  });

  it("turns private-address blocking back on for a new connection", async () => {
    const port = await local((_req, res) => res.end("ok"));
    const guard = new EgressGuard(egress({ allow: [`127.0.0.1:${port}`] }));
    try {
      expect((await guard.fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
      guard.reconfigure(egress({ allow: [`127.0.0.1:${port}`], block_private_ips: true }));
      await expect(guard.fetch(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ code: "private-address" });
    } finally {
      await guard.close();
    }
  });

  it("lets a stream already open finish after a reconfigure", async () => {
    const port = await local((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 100);
    });
    const guard = new EgressGuard(egress({ allow: [`127.0.0.1:${port}`] }));
    try {
      const response = await guard.streamingFetch(`http://127.0.0.1:${port}/`);
      guard.reconfigure(egress({ allow: ["elsewhere.example.com"] }));
      expect(await response.text()).toBe("data: one\n\ndata: two\n\n");
      // ...while a new one is judged by the new rules.
      await expect(guard.streamingFetch(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ code: "host" });
    } finally {
      await guard.close();
    }
  });

  it("is what a policy reload hands over: applied, egressChanged, and the guard follows", async () => {
    const port = await local((_req, res) => res.end("ok"));
    const dir = mkdtempSync(join(tmpdir(), "hmcp-egress-live-"));
    dirs.push(dir);
    const path = join(dir, "policy.yaml");
    const doc = (allow: string[]) => ({
      version: 1,
      egress: { allow, allow_http: true, allow_ip_literals: true, block_private_ips: false }
    });
    writeFileSync(path, stringifyYaml(doc([])));
    const source = new PolicySource(parsePolicy(doc([])), { path });
    const guard = new EgressGuard(source.current().egress);
    try {
      writeFileSync(path, stringifyYaml(doc([`127.0.0.1:${port}`])));
      const result = source.reload();
      expect(result).toMatchObject({ kind: "applied", egressChanged: true });
      // What the gateway does with it:
      if (result.kind === "applied" && result.egressChanged) guard.reconfigure(source.current().egress);
      expect((await guard.fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    } finally {
      await guard.close();
    }
  });
});
