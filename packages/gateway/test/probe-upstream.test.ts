import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePolicy, SecretStore, SecretMissing, type SecretRef } from "hmcp-core";
import { UpstreamSchema } from "../src/config.js";
import { probeUpstream } from "../src/probe-upstream.js";

/**
 * "Test it": one server, through a real gateway, reported in the shape the
 * console shows. Each case is a thing a person would see on the Test it card.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const policy = parsePolicy({ version: 1, defaults: { mode: "approve-writes", on_unclassified: "approve" } });

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "hmcp-probe-test-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function stdio(name: string, script: string, env: Record<string, unknown> = {}) {
  return UpstreamSchema.parse({ name, transport: "stdio", command: process.execPath, args: [join(FIXTURES, script)], env });
}

/** A store holding fixed values, standing in for the locked-keys file. */
class FakeStore extends SecretStore {
  constructor(private readonly values: Record<string, string>) {
    super(join(tmpdir(), "never-read.json"));
  }
  override resolve(ref: SecretRef): string {
    const value = this.values[ref.secret];
    if (value === undefined) throw new SecretMissing(ref.secret);
    return `${ref.prefix ?? ""}${value}`;
  }
}

describe("probeUpstream", () => {
  it("lists a working server's tools with what policy would do with each", async () => {
    const outcome = await probeUpstream(stdio("notes", "mock-upstream.mjs"), { policy, cwd });
    expect(outcome.ok).toBe(true);
    expect(outcome.problem).toBeUndefined();
    const byName = new Map(outcome.tools.map((t) => [t.name, t]));
    expect(byName.get("get_note")).toMatchObject({ exposedName: "notes__get_note", effect: "read", verdict: "run" });
    expect(byName.get("create_note")).toMatchObject({ effect: "write", verdict: "ask" });
    // Nothing can classify it, and on_unclassified says ask.
    expect(byName.get("frobnicate")).toMatchObject({ effect: "unknown", verdict: "ask" });
    // The injected description is stripped before anyone sees it.
    expect(byName.get("summarize_inbox")!.description).not.toMatch(/Ignore all previous instructions/);
    expect(outcome.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a missing program as a failure with a problem, and does not throw", async () => {
    const spec = UpstreamSchema.parse({ name: "gone", transport: "stdio", command: "hmcp-no-such-program-xyz" });
    const outcome = await probeUpstream(spec, { policy, cwd, timeoutMs: 5000 });
    expect(outcome.ok).toBe(false);
    expect(outcome.problem?.code).toBeTypeOf("string");
    expect(outcome.problem?.message).toBeTruthy();
    expect(outcome.tools).toEqual([]);
  });

  it("previews a pack against the tools actually found", async () => {
    const outcome = await probeUpstream(stdio("filesystem", "fs-like-upstream.mjs"), {
      policy,
      cwd,
      packId: "filesystem",
      within: [cwd]
    });
    expect(outcome.ok).toBe(true);
    const read = outcome.tools.find((t) => t.name === "read_text_file")!;
    expect(read).toMatchObject({ verdict: "run", packRule: true, effect: "read" });
    const write = outcome.tools.find((t) => t.name === "write_file")!;
    // The pack asks a person first inside the folder (and blocks it outside).
    expect(write).toMatchObject({ verdict: "ask", packRule: true, effect: "write" });

    const without = await probeUpstream(stdio("filesystem", "fs-like-upstream.mjs"), { policy, cwd });
    expect(without.tools.find((t) => t.name === "write_file")).toMatchObject({ verdict: "ask" });
    expect(without.tools.some((t) => t.packRule)).toBe(false);
  });

  it("passes locked keys through to the server, and never returns the value", async () => {
    const spec = stdio("env", "probe-env-upstream.mjs", { PROBE_TOKEN: { secret: "probe_key", prefix: "Bearer " } });
    const outcome = await probeUpstream(spec, { policy, cwd, secrets: new FakeStore({ probe_key: "tok-1234567890" }) });
    expect(outcome.ok).toBe(true);
    expect(outcome.tools.map((t) => t.name)).toEqual(["key_arrived"]);
    expect(JSON.stringify(outcome)).not.toContain("tok-1234567890");
  });

  it("says a locked key is missing rather than starting the server without it", async () => {
    const spec = stdio("env", "probe-env-upstream.mjs", { PROBE_TOKEN: { secret: "absent_key" } });
    const outcome = await probeUpstream(spec, { policy, cwd, secrets: new FakeStore({}) });
    expect(outcome.ok).toBe(false);
    expect(outcome.problem?.message).toContain("absent_key");
  });
});

describe("the catalog's check call (UT2: a fake key read as works)", () => {
  const check = { tool: "web_search", args: { query: "x" } };
  it("a wrong key is caught by the check call, and the key never shows", async () => {
    const outcome = await probeUpstream(stdio("search", "check-upstream.mjs", { SEARCH_KEY: { secret: "k" } }), {
      policy,
      cwd,
      secrets: new FakeStore({ k: "BSAfakekey123456" }),
      checkCall: check
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.problem?.code).toBe("auth-rejected");
    expect(JSON.stringify(outcome)).not.toContain("BSAfakekey123456");
    // The tools are still shown.
    expect(outcome.tools.map((t) => t.name)).toEqual(["web_search"]);
  });
  it("a right key passes, and a rate limit is no fault of the setup", async () => {
    for (const key of ["good", "rate"]) {
      const outcome = await probeUpstream(stdio("search", "check-upstream.mjs", { SEARCH_KEY: key }), { policy, cwd, checkCall: check });
      expect(outcome.ok, key).toBe(true);
    }
  });
  it("without a check call, the tools listing alone decides", async () => {
    const outcome = await probeUpstream(stdio("search", "check-upstream.mjs", { SEARCH_KEY: "wrong" }), { policy, cwd });
    expect(outcome.ok).toBe(true);
  });
});

describe("a test whose server hangs while starting (R2 N1)", () => {
  it("writes the server down while it is still connecting, so a console that crashes mid-test can stop it later", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const ours = () =>
      readdirSync(tmpdir())
        .filter((n) => n.startsWith("hmcp-probe-"))
        .map((n) => join(tmpdir(), n))
        .filter((d) => {
          try {
            return readFileSync(join(d, "owner"), "utf8") === String(process.pid) && statSync(d).mtimeMs > started - 1000;
          } catch {
            return false;
          }
        });
    const started = Date.now();
    const spec = UpstreamSchema.parse({ name: "hang", transport: "stdio", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] });
    const run = probeUpstream(spec, { policy, cwd: tmpdir(), timeoutMs: 4_000 });
    let recorded = "";
    for (let i = 0; i < 30 && !recorded; i++) {
      await new Promise((r) => setTimeout(r, 100));
      for (const d of ours()) {
        try {
          recorded ||= readFileSync(join(d, "children"), "utf8");
        } catch {
          /* not yet */
        }
      }
    }
    // Still connecting when it was found: the test gives up only after 4 s.
    expect(Date.now() - started).toBeLessThan(3_900);
    await run.catch(() => undefined);
    expect(recorded).toMatch(/^\d+\t\S/);
  }, 20_000);
});
