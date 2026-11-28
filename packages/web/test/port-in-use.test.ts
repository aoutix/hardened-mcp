import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

/**
 * Starting the console when something already has the port.
 *
 * The second person to run `hmcp-web`, and anyone who runs `npm run demo`
 * twice, got an unhandled `'error'` event: fifteen lines of Node internals
 * ending in `EADDRINUSE`. That reads as a broken tool rather than a port
 * that is busy, and it is the first thing either of them sees.
 */
const CLI = resolve(import.meta.dirname, "..", "dist", "cli.js");

let dir: string;
let squatter: Server;
let port: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-port-"));
  writeFileSync(join(dir, "servers.json"), JSON.stringify({ version: 1, servers: [] }));
  squatter = createServer((_req, res) => res.end("not the console"));
  await new Promise<void>((r) => squatter.listen(0, "127.0.0.1", r));
  port = (squatter.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((r) => squatter.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

function startConsole(): { status: number; output: string } {
  try {
    const output = execFileSync(
      process.execPath,
      [CLI, "--registry", join(dir, "servers.json"), "--port", String(port)],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, HOME: dir, HMCP_ACTOR: "test" },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    return { status: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

describe("the console, when its port is taken", () => {
  it("says so, and says what to do about it", () => {
    const { status, output } = startConsole();

    expect(output).toMatch(new RegExp(`${port}`));
    expect(output.toLowerCase()).toMatch(/already in use|in use/);
    // The remedy, because the next thing this person does is pick another port.
    expect(output).toMatch(/--port/);
    expect(status).not.toBe(0);
  });

  it("does not print a stack trace", () => {
    const { output } = startConsole();
    // The failure a reader has to interpret: Node internals, an unhandled
    // 'error' event, and the real cause on line fifteen.
    expect(output).not.toMatch(/node:events/);
    expect(output).not.toMatch(/Unhandled 'error' event/);
    expect(output).not.toMatch(/at Server\.setupListenHandle/);
  });
});
