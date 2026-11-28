import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { startConsole, type StartedConsole } from "../src/start.js";

/**
 * `hmcp start`: one command, the browser opens signed in, a console already
 * running is reused, and a busy default port moves along instead of failing.
 */

let dir: string;
const started: StartedConsole[] = [];
const squatters: Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-start-"));
  writeFileSync(join(dir, "servers.json"), JSON.stringify({ version: 1, servers: [] }));
});
afterEach(async () => {
  for (const s of started.splice(0)) await s.close();
  for (const s of squatters.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

function options(over: Parameters<typeof startConsole>[0] = {}) {
  const lines: string[] = [];
  const opened: string[] = [];
  return {
    lines,
    opened,
    opts: {
      registryPath: join(dir, "servers.json"),
      tokenPath: join(dir, "web-token"),
      uiDir: join(dir, "ui"),
      handleSignals: false,
      print: (l: string) => lines.push(l),
      opener: async (url: string) => void opened.push(url),
      ...over
    }
  };
}

async function squat(port = 0): Promise<number> {
  const s = createServer((_req, res) => res.end("not the console"));
  await new Promise<void>((r) => s.listen(port, "127.0.0.1", r));
  squatters.push(s);
  return (s.address() as AddressInfo).port;
}

describe("starting the console", () => {
  it("listens on any free port with port 0, opens the browser signed in, and says it in plain lines", async () => {
    const { lines, opened, opts } = options({ port: 0 });
    const c = await startConsole(opts);
    started.push(c);
    expect(c.reused).toBe(false);
    expect(c.port).toBeGreaterThan(0);
    expect(c.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${c.port}/\\?t=`));
    expect(opened).toEqual([c.url]);
    expect(lines.join("\n")).toMatch(/keep working if you close this window/);
    // The health check answers, and the API works with the port picked.
    const health = await (await fetch(`http://127.0.0.1:${c.port}/api/v1/ping`)).json();
    expect(health.app).toBe("hmcp-web");
  });

  it("does not open the browser when told not to", async () => {
    const { opened, opts } = options({ port: 0, open: false });
    started.push(await startConsole(opts));
    expect(opened).toEqual([]);
  });

  it("moves to the next port when the default one is busy", async () => {
    const busy = await squat();
    const { lines, opts } = options({ port: busy });
    const c = await startConsole(opts);
    started.push(c);
    expect(c.port).toBeGreaterThan(busy);
    expect(c.port).toBeLessThanOrEqual(busy + 10);
    expect(lines.join("\n")).toMatch(new RegExp(`Port ${busy} was busy`));
  });

  it("keeps to a port asked for by name", async () => {
    const busy = await squat();
    const { opts } = options({ port: busy, strictPort: true });
    await expect(startConsole(opts)).rejects.toThrow(/already in use/);
  });

  it("opens the console that is already running instead of starting another", async () => {
    const first = options({ port: 0 });
    const c = await startConsole(first.opts);
    started.push(c);
    const second = options({ port: c.port });
    const again = await startConsole(second.opts);
    expect(again.reused).toBe(true);
    expect(again.url).toBe(c.url);
    expect(second.opened).toEqual([c.url]);
    expect(second.lines.join("\n")).toMatch(/already running/);
  });

  it("does not reuse another home folder's console on the port: it takes the next one (R1)", async () => {
    const first = options({ port: 0 });
    const c = await startConsole(first.opts);
    started.push(c);
    // A demo, or another account: its own token file.
    const other = options({ port: c.port, tokenPath: join(dir, "other-token") });
    const mine = await startConsole(other.opts);
    started.push(mine);
    expect(mine.reused).toBe(false);
    expect(mine.port).not.toBe(c.port);
    expect(mine.url).not.toBe(c.url);
  });
});

describe("the hmcp command", () => {
  const CLI = resolve(import.meta.dirname, "..", "..", "cli", "dist", "cli.js");

  it("keeps its other subcommands", () => {
    const out = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8", env: { ...process.env, HOME: dir } });
    for (const cmd of ["start", "pending", "approve", "deny"]) expect(out).toContain(cmd);
  });
});
