import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ApprovalStore, readAuditLog } from "hmcp-core";
import { openGateway } from "../src/open.js";
import type { Gateway } from "../src/gateway.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * "Approve, and allow calls like this for an hour", answered in the client's
 * own prompt. The second question about the same kind of call is the one that
 * teaches people to stop reading, so the first answer can cover it.
 */
let dir: string;
let gateway: Gateway;
let client: Client;
let prompts: { properties: Record<string, { enum?: string[]; description?: string }> }[];
let answers: Record<string, unknown>[];

async function start(rules: unknown[] = []): Promise<void> {
  writeFileSync(
    join(dir, "policy.yaml"),
    stringifyYaml({
      version: 1,
      defaults: { mode: "approve-writes" },
      rules,
      approvals: { mode: "both", store_path: "./approvals.sqlite" },
      audit: { path: "./audit.jsonl" }
    })
  );
  writeFileSync(
    join(dir, "gateway.yaml"),
    stringifyYaml({
      version: 1,
      name: "demo",
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }]
    })
  );
  gateway = openGateway(join(dir, "gateway.yaml")).gateway;
  await gateway.connectUpstreams();
  client = new Client({ name: "agent", version: "1" }, { capabilities: { elicitation: {} } });
  prompts = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    const params = request.params as { requestedSchema: { properties: (typeof prompts)[number]["properties"] } };
    prompts.push({ properties: params.requestedSchema.properties });
    return { action: "accept", content: answers.shift() ?? { approve: false } } as never;
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([gateway.serveOn(b), client.connect(a)]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-remember-prompt-"));
  answers = [];
});
afterEach(async () => {
  await client.close().catch(() => undefined);
  await gateway.close();
  rmSync(dir, { recursive: true, force: true });
});

const create = async (body: string) =>
  ((await client.callTool({ name: "notes__create_note", arguments: { body } })) as { isError?: boolean }).isError !== true;

function grants() {
  const store = new ApprovalStore(join(dir, "approvals.sqlite"));
  try {
    return store.scoped({ component: "gateway:demo", tenant: "" }).listGrants();
  } finally {
    store.close();
  }
}

describe("the approval prompt for a write", () => {
  it("offers to remember, says what that would allow, and is not asked the second time", async () => {
    await start();
    answers = [{ approve: true, remember: "1 hour" }];
    expect(await create("first")).toBe(true);
    expect(prompts[0]!.properties["remember"]!.enum).toEqual(["10 minutes", "1 hour", "8 hours"]);
    expect(prompts[0]!.properties["remember"]!.description).toMatch(/20 calls/);

    expect(await create("first")).toBe(true);
    expect(await create("first")).toBe(true);
    expect(prompts).toHaveLength(1);

    const [grant] = grants();
    expect(grant).toMatchObject({ tool_match: "notes__create_note", effect: "write", max_uses: 20, uses: 2 });
    const rules = readAuditLog(join(dir, "audit.jsonl")).map((r) => r.rule_id);
    expect(rules).toContain("standing_grant.create");
    expect(rules.filter((r) => r === "standing_grant.use")).toHaveLength(2);
  });

  it("creates nothing when the reviewer only approves, and asks again next time", async () => {
    await start();
    answers = [{ approve: true }, { approve: true }];
    expect(await create("first")).toBe(true);
    expect(await create("second")).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(grants()).toHaveLength(0);
  });

  it("creates nothing when the reviewer declines, whatever else the answer says", async () => {
    await start();
    answers = [{ approve: false, remember: "8 hours" }];
    expect(await create("first")).toBe(false);
    expect(grants()).toHaveLength(0);
  });

  it("stretches a bound the call broke only as far as that call", async () => {
    await start([
      {
        id: "small-notes",
        match: "notes__create_note",
        effect: "write",
        decision: "allow",
        on_violation: "approve",
        args: { body: { maxLength: 10 } }
      }
    ]);
    answers = [{ approve: true, remember: "10 minutes" }, { approve: false }];
    expect(await create("x".repeat(40))).toBe(true); // over the rule's 10: asked, approved, remembered
    expect(JSON.parse(grants()[0]!.constraints)).toEqual({ body: { maxLength: 40 } });
    expect(await create("y".repeat(30))).toBe(true); // inside what was approved: not asked
    expect(prompts).toHaveLength(1);
    expect(await create("z".repeat(200))).toBe(false); // beyond it: asked again, and declined
    expect(prompts).toHaveLength(2);
  });
});

describe("the approval prompt for a delete", () => {
  it("does not offer to remember: a destructive call is approved one at a time", async () => {
    await start();
    answers = [{ approve: true, remember: "8 hours" }];
    await client.callTool({ name: "notes__delete_note", arguments: { id: "n1" } });
    expect(Object.keys(prompts[0]!.properties)).not.toContain("remember");
    expect(grants()).toHaveLength(0);
  });
});
