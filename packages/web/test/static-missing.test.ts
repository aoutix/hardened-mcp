import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createConsoleServer } from "../src/http.js";

/**
 * A missing build file is a 404, a missing page is the app.
 *
 * The UI bundle names a source map that the package does not ship. Answering
 * that request with index.html (200, text/html) made browser developer tools
 * report a map that would not parse.
 */
let dir: string;
let server: Server;
let port: number;

async function start(onPort: number): Promise<Server> {
  const s = createConsoleServer({ routes: [], token: "test-token-abcdefghijklmnop", uiDir: join(dir, "ui"), port: onPort, actor: "tester" });
  await new Promise<void>((done) => s.listen(onPort, "127.0.0.1", done));
  return s;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-static-"));
  mkdirSync(join(dir, "ui", "assets"), { recursive: true });
  writeFileSync(join(dir, "ui", "index.html"), "<!doctype html><title>console</title>");
  writeFileSync(join(dir, "ui", "assets", "index-abc.js"), "console.log(1)\n//# sourceMappingURL=index-abc.js.map\n");
  // The Host check is built from the configured port, so learn it first.
  const probe = await start(0);
  port = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));
  server = await start(port);
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual" });

describe("static files", () => {
  it("serves a build file that exists", async () => {
    const res = await get("/assets/index-abc.js");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("console.log(1)");
  });

  it("answers a missing source map with 404, not the app", async () => {
    for (const path of ["/assets/index-abc.js.map", "/assets/gone.css", "/fonts/x.woff2.map"]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("<title>console</title>");
    }
  });

  it("still answers a page route with the app", async () => {
    const res = await get("/start");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>console</title>");
  });
});
