import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { openGateway } from "../src/open.js";
import type { Gateway } from "../src/gateway.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * A gateway is started by whatever launches it -- usually an MCP client, from
 * whatever directory that client happens to be in. Its config says
 * `policy: ./policy.yaml`, and the policy says `audit.path: ./audit.jsonl`,
 * and both mean "beside this file".
 *
 * The file was *loaded* from beside the config, but then *watched* relative to
 * the process's working directory, and the audit log and approvals database
 * were opened there too. So a gateway launched from anywhere else never
 * noticed an edit to its policy, and wrote its log somewhere the console --
 * which resolves everything against the config's directory -- did not look.
 */
let root: string;
let home: string;
let elsewhere: string;
let previous: string;
let gateway: Gateway | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hmcp-relative-")));
  home = join(root, "project", ".hmcp");
  elsewhere = join(root, "somewhere-else");
  mkdirSync(home, { recursive: true });
  mkdirSync(elsewhere);
  previous = process.cwd();
});
afterEach(async () => {
  process.chdir(previous);
  if (gateway) await gateway.close();
  gateway = undefined;
  rmSync(root, { recursive: true, force: true });
});

function writePolicy(mode: string): void {
  writeFileSync(
    join(home, "policy.yaml"),
    stringifyYaml({
      version: 1,
      defaults: { mode },
      approvals: { mode: "cli", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" }
    })
  );
}

function open(): Gateway {
  writePolicy("read-only");
  writeFileSync(
    join(home, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "relative",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
  // Launched from a directory that is not the config's.
  process.chdir(elsewhere);
  gateway = openGateway(join(home, "gateway.yaml")).gateway;
  return gateway;
}

describe("a gateway started from a directory other than its config's", () => {
  it("notices an edit to the policy file beside its config", () => {
    const g = open();
    writePolicy("approve-writes");
    expect(g.reloadPolicy().kind).toBe("applied");
  });

  it("keeps its audit log and approvals database beside its config, where the console looks", async () => {
    const g = open();
    await g.connectUpstreams();
    // Reloading writes an audit record, which creates the log.
    writePolicy("locked");
    g.reloadPolicy();
    expect(existsSync(join(home, "audit.jsonl"))).toBe(true);
    expect(existsSync(join(home, "approvals.sqlite"))).toBe(true);
    expect(existsSync(join(elsewhere, "audit.jsonl"))).toBe(false);
    expect(existsSync(join(elsewhere, "approvals.sqlite"))).toBe(false);
  });

  it("names the real policy file when it tells the operator where to switch enforcement on", () => {
    writePolicy("read-only");
    const g = open();
    writeFileSync(
      join(home, "policy.yaml"),
      stringifyYaml({
        version: 1,
        enforcement: "observe",
        approvals: { mode: "cli", store_path: "./approvals.sqlite" },
        audit: { path: "./audit.jsonl" }
      })
    );
    const logged: string[] = [];
    g.reloadPolicy((line) => logged.push(line));
    expect(logged.join("\n")).toContain(join(home, "policy.yaml"));
  });
});
