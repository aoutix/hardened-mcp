import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { ConfigSource, configTextDigest, parseConfigText } from "../src/config-source.js";

/**
 * One restart-only edit (a timeout) must not freeze every later "Save and
 * turn on": once a refusal stands, a later edit that only moves the servers
 * carries those servers, and the refusal stays.
 */
let dir: string;
let path: string;

const server = (name: string) => ({ name, transport: "stdio", command: "/bin/true" });

function write(upstreams: unknown[], extra: Record<string, unknown> = {}): string {
  const text = stringify({ version: 1, name: "live", policy: "./policy.yaml", upstreams, ...extra });
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
  return text;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-cfg-carry-"));
  path = join(dir, "gateway.yaml");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function boot(): ConfigSource {
  const text = write([server("a")]);
  return new ConfigSource(path, parseConfigText(text), configTextDigest(text));
}

describe("a change outside upstreams, then a server added", () => {
  it("refuses the first change whole", () => {
    const source = boot();
    write([server("a")], { connect_timeout_ms: 5000 });
    const change = source.check();
    expect(change.kind).toBe("refused");
    if (change.kind !== "refused") return;
    expect(change.fields).toEqual(["connect_timeout_ms"]);
    expect(change.upstreams).toBeUndefined();
  });

  it("carries a later server-only edit, and keeps the refusal standing", () => {
    const source = boot();
    write([server("a")], { connect_timeout_ms: 5000 });
    source.check();
    write([server("a"), server("b")], { connect_timeout_ms: 5000 });
    const change = source.check();
    expect(change.kind).toBe("refused");
    if (change.kind !== "refused") return;
    expect(change.fields).toEqual(["connect_timeout_ms"]);
    expect(change.refusal).toMatch(/The servers were updated/);
    expect(change.upstreams?.added).toEqual(["b"]);
    // The settings carried are the running ones, not the refused timeout.
    expect(change.upstreams?.config.connect_timeout_ms).not.toBe(5000);
    expect(change.upstreams?.config.upstreams.map((u) => u.name)).toEqual(["a", "b"]);
  });

  it("carries the servers even when the refused part changed again", () => {
    const source = boot();
    write([server("a")], { connect_timeout_ms: 5000 });
    source.check();
    write([server("a"), server("b")], { connect_timeout_ms: 6000 });
    const change = source.check();
    expect(change.kind).toBe("refused");
    if (change.kind !== "refused") return;
    expect(change.upstreams?.added).toEqual(["b"]);
    expect(change.refusal).toMatch(/The servers were updated/);
  });

  it("carries servers added in the same look as the setting edit, which the file never repeats (R3 NEW-1)", () => {
    // A burst of writes inside one poll: a timeout edited several times, then a
    // server added, removed and added again. The watcher sees only the end.
    const source = boot();
    write([server("a"), server("seq")], { connect_timeout_ms: 29999 });
    const change = source.check();
    expect(change.kind).toBe("refused");
    if (change.kind !== "refused") return;
    expect(change.upstreams?.added).toEqual(["seq"]);
    source.accept(change.upstreams!.config);
    // Nothing more is written; the next look finds nothing new, and nothing is lost.
    expect(source.check().kind).toBe("unchanged");
  });

  it("says server changes still apply when a setting is refused and no server moved", () => {
    const source = boot();
    write([server("a")], { connect_timeout_ms: 5000 });
    const change = source.check();
    expect(change.kind === "refused" && change.refusal).toMatch(/Server changes are still applied/);
  });

  it("does not carry when the refused change turns live reload off", () => {
    const source = boot();
    write([server("a")], { upstream_reload: false });
    source.check();
    write([server("a"), server("b")], { upstream_reload: false });
    const change = source.check();
    expect(change.kind === "refused" && change.upstreams).toBeFalsy();
  });

  it("applies normally once the refused setting is put back", () => {
    const source = boot();
    write([server("a")], { connect_timeout_ms: 5000 });
    source.check();
    write([server("a"), server("b")]);
    const change = source.check();
    expect(change.kind).toBe("apply");
  });
});
