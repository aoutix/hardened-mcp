import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EgressGuard, parsePolicy } from "hmcp-core";
import { UpstreamConnection } from "../src/upstream.js";
import { type Upstream } from "../src/config.js";

const NOISY = resolve(import.meta.dirname, "./fixtures/noisy-upstream.mjs");

/**
 * What a stdio upstream says on stderr.
 *
 * stdout is the protocol, so stderr is the only channel a stdio server has
 * for telling anyone what went wrong: a missing credential, a database it
 * could not open, the reason it is about to exit. The gateway piped that
 * stream and then never read it, so every one of those lines was discarded:
 * an upstream that fails to start fails invisibly behind a gateway that
 * reports only "connection closed".
 *
 * The audit also claimed an unread pipe would fill and block the server on
 * its own write. That was tested against a fixture writing 400 KB -- far past
 * any pipe buffer -- and the server kept answering, because Node buffers a
 * child's own stderr writes in process rather than blocking on the pipe. So
 * the cost here is the lost diagnostics, plus unbounded memory in a chatty
 * child; it is not a hang. No test is kept for a claim that does not
 * reproduce.
 */
let dir: string;
let conn: UpstreamConnection | undefined;

const guard = (): EgressGuard =>
  new EgressGuard(parsePolicy({ version: 1, defaults: { mode: "read-only" } }).egress);

const spec = (flood: boolean): Upstream =>
  ({
    name: "notes",
    transport: "stdio",
    command: process.execPath,
    args: [NOISY],
    env: {},
    pass_env: flood ? ["HMCP_TEST_FLOOD"] : []
  }) as unknown as Upstream;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-stderr-"));
});
afterEach(async () => {
  await conn?.close().catch(() => undefined);
  conn = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("an upstream that writes to stderr", () => {
  it("has its lines handed to the gateway, named by upstream", async () => {
    const lines: string[] = [];
    conn = await UpstreamConnection.connect(spec(false), guard(), { onStderr: (l) => lines.push(l) });
    await conn.refreshTools();
    // The server writes before it connects, so by now both lines exist; the
    // drain is asynchronous, so allow the stream a turn.
    await new Promise((r) => setTimeout(r, 200));

    expect(lines.join("\n")).toContain("using the database at ./notes.db");
    expect(lines.join("\n")).toContain("GITHUB_TOKEN is not set");
    // Named, because the whole point is knowing which of several servers said it.
    expect(lines.every((l) => l.includes("notes"))).toBe(true);
  });
});
