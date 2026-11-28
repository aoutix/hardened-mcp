import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalStore,
  LATEST_SCHEMA_VERSION,
  contractDigest,
  type ToolChangeInput,
  type ToolContract
} from "../src/index.js";

/**
 * The changes a gateway is holding, published for the console.
 *
 * The gateway finds a changed contract in its own memory; these pin down that
 * what it publishes is replaced rather than accumulated, that an acceptance
 * settles a row even before the gateway re-checks, and that a pin the gateway
 * moved itself settles nothing.
 */

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-changes-"));
  path = join(dir, "approvals.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const contract = (description: string): ToolContract => ({
  effect: "read",
  description,
  inputSchema: { type: "object" },
  annotations: null
});

function change(tool: string, before: ToolContract, after: ToolContract, over: Partial<ToolChangeInput> = {}): ToolChangeInput {
  return {
    tool,
    digest: contractDigest(after),
    contract: after,
    was: contractDigest(before),
    wasContract: before,
    pinnedAt: 1000,
    pinnedBy: "gateway",
    withheld: true,
    ...over
  };
}

describe("migrating to the tool_changes table", () => {
  it("adds it to a database stamped at the previous version", () => {
    new ApprovalStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE tool_changes");
    // tool_changes is migration 8; a later one has been added since.
    db.exec(`PRAGMA user_version = 7`);
    db.close();

    const store = new ApprovalStore(path);
    expect(store.toolChanges("gateway:notes")).toEqual([]);
    store.close();

    const check = new DatabaseSync(path);
    const row = check.prepare("PRAGMA user_version").get() as { user_version: number };
    check.close();
    expect(Number(row.user_version)).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBe(9);
  });
});

describe("publishing changed contracts", () => {
  it("replaces the previous set, so a change that went away disappears", () => {
    const store = new ApprovalStore(path);
    const a = contract("a");
    const b = contract("b");
    store.publishToolChanges("gateway:notes", 1, [change("get_note", a, b), change("list_notes", a, b)]);
    expect(store.toolChanges("gateway:notes").map((r) => r.tool)).toEqual(["get_note", "list_notes"]);

    store.publishToolChanges("gateway:notes", 1, [change("get_note", a, b)]);
    const rows = store.toolChanges("gateway:notes");
    expect(rows.map((r) => r.tool)).toEqual(["get_note"]);
    expect(rows[0]!.contract).toEqual(b);
    expect(rows[0]!.wasContract).toEqual(a);
    expect(rows[0]!.withheld).toBe(true);
    expect(rows[0]!.pid).toBe(1);
    expect(store.toolChanges("gateway:other")).toEqual([]);
    store.close();
  });

  it("is settled by a person accepting the published digest, before the gateway re-checks", () => {
    const store = new ApprovalStore(path);
    const a = contract("a");
    const b = contract("b");
    store.pinTool("gateway:notes", "get_note", contractDigest(a), "gateway", 1000, a);
    store.publishToolChanges("gateway:notes", 1, [change("get_note", a, b)]);

    store.acceptPin("gateway:notes", "get_note", contractDigest(b), "alice", 2000, b);
    // The gateway may republish the same list before it rebuilds its tools.
    store.publishToolChanges("gateway:notes", 1, [change("get_note", a, b)]);
    expect(store.toolChanges("gateway:notes")).toEqual([]);
    store.close();
  });

  it("is not settled by the gateway moving the pin itself under warn", () => {
    const store = new ApprovalStore(path);
    const a = contract("a");
    const b = contract("b");
    store.pinTool("gateway:notes", "get_note", contractDigest(a), "gateway", 1000, a);
    // warn: the gateway advances the pin as it reports the change.
    store.pinTool("gateway:notes", "get_note", contractDigest(b), "gateway", 1500, b);
    store.publishToolChanges("gateway:notes", 1, [change("get_note", a, b, { withheld: false })]);
    expect(store.toolChanges("gateway:notes").map((r) => r.tool)).toEqual(["get_note"]);

    // Accepting re-attributes the pin to the person, which is what settles it.
    store.acceptPin("gateway:notes", "get_note", contractDigest(b), "alice", 2000, b);
    expect(store.listPins("gateway:notes")[0]).toMatchObject({ pinnedBy: "alice", pinnedAt: 2000 });
    expect(store.toolChanges("gateway:notes")).toEqual([]);
    store.close();
  });

  it("leaves a pin that has not changed alone when nothing reported a change to it", () => {
    const store = new ApprovalStore(path);
    const a = contract("a");
    store.pinTool("gateway:notes", "get_note", contractDigest(a), "alice", 1000, a);
    expect(store.acceptPin("gateway:notes", "get_note", contractDigest(a), "operator", 2000, a)).toBe(false);
    expect(store.listPins("gateway:notes")[0]).toMatchObject({ pinnedBy: "alice", pinnedAt: 1000 });
    // A changed digest is still recorded as accepted.
    const b = contract("b");
    expect(store.acceptPin("gateway:notes", "get_note", contractDigest(b), "operator", 3000, b)).toBe(true);
    expect(store.listPins("gateway:notes")[0]).toMatchObject({ pinnedBy: "operator", pinnedAt: 3000 });
    store.close();
  });

  it("can be cleared one tool at a time", () => {
    const store = new ApprovalStore(path);
    store.publishToolChanges("gateway:notes", 1, [change("get_note", contract("a"), contract("b"))]);
    store.clearToolChange("gateway:notes", "get_note");
    expect(store.toolChanges("gateway:notes")).toEqual([]);
    store.close();
  });

  it("returns a pin in full, so it can be put back", () => {
    const store = new ApprovalStore(path);
    const a = contract("a");
    store.pinTool("gateway:notes", "get_note", contractDigest(a), "gateway", 1000, a);
    expect(store.getPin("gateway:notes", "get_note")).toEqual({
      digest: contractDigest(a),
      contract: a,
      pinnedAt: 1000,
      pinnedBy: "gateway"
    });
    expect(store.getPin("gateway:notes", "nope")).toBeUndefined();
    store.close();
  });
});
