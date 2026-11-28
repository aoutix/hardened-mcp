import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApprovalStore, componentScope, readAuditLog } from "hmcp-core";
import { loadGatewayConfig } from "../src/config.js";
import { Gateway } from "../src/gateway.js";

/**
 * Tightening an argument bound on a running gateway.
 *
 * The asymmetry this closes: the console's exposure switch took effect on the
 * next call, because it is a row in a database both processes read, while
 * tightening a bound meant an edit and a restart. So the blunt control was the
 * fast one and the precise one was slow, which is backwards for anyone
 * reacting to something in production.
 */

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmcp-reload-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `create_note` allowed outright while `body` stays under `bound`. */
function policyDoc(bound: number, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    defaults: { mode: "read-only" },
    rules: [
      { id: "reads", match: "notes__get_*", effect: "read", decision: "allow" },
      {
        id: "small-notes",
        match: "notes__create_note",
        effect: "write",
        decision: "allow",
        on_violation: "approve",
        unknown_args: "deny",
        args: { body: { maxLength: bound } }
      }
    ],
    approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
    audit: { path: join(dir, "audit.jsonl") },
    ...extra
  };
}

function writePolicy(doc: unknown): string {
  const path = join(dir, "policy.yaml");
  writeFileSync(path, stringifyYaml(doc));
  return path;
}

async function harness(doc: unknown = policyDoc(50), configExtra: Record<string, unknown> = {}) {
  writePolicy(doc);
  const configPath = join(dir, "gateway.yaml");
  writeFileSync(
    configPath,
    stringifyYaml({
      version: 1,
      name: "reload-gateway",
      // A path, not an inline block: an inline policy is deliberately not
      // reloadable, because the rest of that file configures upstream
      // processes a reload cannot touch.
      policy: "./policy.yaml",
      upstreams: [{ name: "notes", transport: "stdio", command: process.execPath, args: [UPSTREAM] }],
      ...configExtra
    })
  );

  const loaded = loadGatewayConfig(configPath);
  const gateway = new Gateway({ config: loaded.config, policy: loaded.policy, cwd: dir });
  await gateway.connectUpstreams();

  const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([gateway.serveOn(serverTransport), client.connect(clientTransport)]);

  const call = async (body: string) => {
    const res = (await client.callTool({
      name: "notes__create_note",
      arguments: { body }
    })) as { isError?: boolean; content: { text: string }[] };
    return { held: res.isError === true, text: res.content.map((c) => c.text).join(" ") };
  };

  /** Any tool by name, for the cases that are not about `create_note`'s bound. */
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { refused: res.isError === true, text: res.content.map((c) => c.text).join(" ") };
  };

  /** What the agent is actually offered, which is where a stale effect shows. */
  const listTools = async () => {
    const res = (await client.listTools()) as {
      tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    };
    return res.tools;
  };

  return {
    gateway,
    call,
    callTool,
    listTools,
    close: async () => {
      gateway.stopWatchingPolicy();
      await client.close();
      await gateway.close();
    }
  };
}

describe("tightening a bound on a running gateway", () => {
  it("applies to the next call, with no restart", async () => {
    const h = await harness(policyDoc(50));
    try {
      expect((await h.call("short note")).held).toBe(false);

      writePolicy(policyDoc(4));
      const result = h.gateway.reloadPolicy();
      expect(result.kind).toBe("applied");

      // Same process, same connection, same upstream.
      const after = await h.call("short note");
      expect(after.held).toBe(true);
      expect(after.text).toMatch(/Approval required \(small-notes\)/);
    } finally {
      await h.close();
    }
  });

  it("loosening one applies too, and the call stops being asked about", async () => {
    const h = await harness(policyDoc(4));
    try {
      expect((await h.call("short note")).held).toBe(true);
      writePolicy(policyDoc(50));
      expect(h.gateway.reloadPolicy().kind).toBe("applied");
      expect((await h.call("short note")).held).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("keeps enforcing the old policy when the new file is invalid", async () => {
    // What a reader sees mid-save is a half-written file. Failing closed here
    // is why this is safe to leave on by default.
    const h = await harness(policyDoc(4));
    try {
      writeFileSync(join(dir, "policy.yaml"), "defaults: { mode: wide-open }");
      expect(h.gateway.reloadPolicy().kind).toBe("invalid");
      // Still bounded at 4, not unbounded and not wide open.
      expect((await h.call("short note")).held).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("refuses a change to something consumed at startup, and says so", async () => {
    const h = await harness(policyDoc(50));
    try {
      // `audit` rather than `egress`: egress became live so that a server
      // added from the console is reachable without a restart.
      writePolicy(policyDoc(50, { audit: { path: join(dir, "elsewhere.jsonl") } }));
      const result = h.gateway.reloadPolicy();
      expect(result.kind).toBe("needs-restart");
      if (result.kind !== "needs-restart") return;
      expect(result.fields).toContain("audit");
      // And the rules it came packaged with are not adopted either: all or
      // nothing, so there is no state where half a file is being enforced.
      expect((await h.call("short note")).held).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("does not reload at all when the config turns it off", async () => {
    const h = await harness(policyDoc(50), { policy_reload: false });
    try {
      writePolicy(policyDoc(4));
      expect(h.gateway.reloadPolicy().kind).toBe("unchanged");
      expect((await h.call("short note")).held).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("records every reload in the audit log, adopted or not", async () => {
    const h = await harness(policyDoc(50));
    try {
      writePolicy(policyDoc(4));
      h.gateway.reloadPolicy();
      writePolicy(policyDoc(4, { tool_budget: 3 }));
      h.gateway.reloadPolicy();

      const records = readAuditLog(join(dir, "audit.jsonl"));
      const applied = records.find((r) => r.rule_id === "policy.reload");
      const refused = records.find((r) => r.rule_id === "policy.reload-refused");

      expect(applied?.reason).toMatch(/rules changed: small-notes/);
      expect(applied?.outcome).toBe("completed");
      expect(refused?.reason).toMatch(/tool_budget/);
      expect(refused?.outcome).toBe("denied");
    } finally {
      await h.close();
    }
  });

  it("publishes the new digest, so the console stops reporting a mismatch", async () => {
    const h = await harness(policyDoc(50));
    try {
      // Publish first, so this proves the digest *changed* rather than that it
      // appeared: the console compares what a process published against the
      // file on disk, and a stale digest reads as "running something else".
      h.gateway.announceServing();
      const store = new ApprovalStore(join(dir, "approvals.sqlite"));
      const before = store.runtimeState("gateway:reload-gateway")?.policy_digest;
      expect(before).toBeTypeOf("string");

      writePolicy(policyDoc(4));
      h.gateway.reloadPolicy();

      const after = store.runtimeState("gateway:reload-gateway")?.policy_digest;
      expect(after).toBeTypeOf("string");
      expect(after).not.toBe(before);
      store.close();
    } finally {
      await h.close();
    }
  });
});

/**
 * Classifying a tool nothing could classify, on a running gateway.
 *
 * The reason this needs its own section: a tool's effect is computed once, at
 * discovery, and a policy rule's `effect` is one of the four things that can
 * produce it. So adopting a classification rule used to leave the process
 * split — `decide()` read the rule and let the call through, while
 * `tools/list` and the published inventory went on reporting the tool as
 * unclassified until a restart. That is the split the person using this
 * feature would hit first: the call starts working and every screen keeps
 * saying it cannot.
 */
describe("classifying a tool on a running gateway", () => {
  const classified = () =>
    policyDoc(50, {
      rules: [
        { id: "reads", match: "notes__get_*", effect: "read", decision: "allow" },
        { id: "classify-notes__frobnicate", match: "notes__frobnicate", effect: "read", decision: "allow" }
      ]
    });

  it("refuses the call before, and runs it after, with no restart", async () => {
    const h = await harness();
    try {
      const before = await h.callTool("notes__frobnicate");
      expect(before.refused).toBe(true);
      expect(before.text).toContain("defaults.on_unclassified");
      // The refusal names the fix, which is the whole point of the new wording.
      expect(before.text).toContain("hmcp-gateway rule notes__frobnicate");

      writePolicy(classified());
      expect(h.gateway.reloadPolicy().kind).toBe("applied");

      const after = await h.callTool("notes__frobnicate");
      expect(after.refused).toBe(false);
      expect(after.text).toContain("frobnicated");
    } finally {
      await h.close();
    }
  });

  /**
   * `tools/list` builds `readOnlyHint` from the cached effect, so a stale
   * classification is not only a console display problem: it is what the model
   * is told about the tool.
   */
  it("corrects what the agent is told about the tool", async () => {
    const h = await harness();
    try {
      const before = (await h.listTools()).find((t) => t.name === "notes__frobnicate")!;
      expect(before.annotations?.readOnlyHint).toBe(false);

      writePolicy(classified());
      h.gateway.reloadPolicy();

      const after = (await h.listTools()).find((t) => t.name === "notes__frobnicate")!;
      expect(after.annotations?.readOnlyHint).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("reports the tool as classified afterwards, rather than until a restart", async () => {
    const h = await harness();
    try {
      writePolicy(classified());
      expect(h.gateway.reloadPolicy().kind).toBe("applied");

      const entry = h.gateway.inventory().find((t) => t.localName === "notes__frobnicate")!;
      expect(entry.effect).toBe("read");
      expect(entry.effectSource).toBe("policy");

      // And in what it publishes for the console to read.
      const published = h.gateway.inventoryInputs().find((t) => t.tool === "notes__frobnicate")!;
      expect(published.effect).toBe("read");
      expect(published.effectSource).toBe("policy");
    } finally {
      await h.close();
    }
  });

  it("records the reclassification, so the log shows the tool becoming reachable", async () => {
    const h = await harness();
    try {
      writePolicy(classified());
      h.gateway.reloadPolicy();

      const records = readAuditLog(join(dir, "audit.jsonl"));
      const record = records.find((r) => r.rule_id === "policy.reclassify")!;
      expect(record).toBeDefined();
      expect(record.reason).toContain("notes__frobnicate");
      expect(record.reason).toContain("unclassified → read");
    } finally {
      await h.close();
    }
  });

  it("writes no reclassification record when a reload changes no classification", async () => {
    const h = await harness();
    try {
      writePolicy(policyDoc(10));
      expect(h.gateway.reloadPolicy().kind).toBe("applied");
      const records = readAuditLog(join(dir, "audit.jsonl"));
      expect(records.some((r) => r.rule_id === "policy.reclassify")).toBe(false);
    } finally {
      await h.close();
    }
  });
});

/**
 * A rule written from the console changes a tool something had *already*
 * classified. The reload has to re-decide and re-classify, or the call starts
 * behaving differently while every screen keeps describing the old answer.
 */
describe("changing an already-classified tool on a running gateway", () => {
  it("re-decides the call and corrects what the agent is told", async () => {
    const h = await harness();
    try {
      const before = (await h.listTools()).find((t) => t.name === "notes__get_note")!;
      expect(before.annotations?.readOnlyHint).toBe(true);
      expect((await h.callTool("notes__get_note", { id: "1" })).refused).toBe(false);

      writePolicy(
        policyDoc(50, {
          rules: [
            { id: "console-notes__get_note", match: "notes__get_note", effect: "write", decision: "deny" },
            { id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }
          ]
        })
      );
      expect(h.gateway.reloadPolicy().kind).toBe("applied");

      const after = await h.callTool("notes__get_note", { id: "1" });
      expect(after.refused).toBe(true);
      expect(after.text).toContain("console-notes__get_note");

      const entry = h.gateway.inventory().find((t) => t.localName === "notes__get_note")!;
      expect(entry.effect).toBe("write");
      const listed = (await h.listTools()).find((t) => t.name === "notes__get_note")!;
      expect(listed.annotations?.readOnlyHint).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("puts the tool back when the rule is removed", async () => {
    const h = await harness();
    try {
      writePolicy(
        policyDoc(50, {
          rules: [
            { id: "console-notes__get_note", match: "notes__get_note", effect: "write", decision: "deny" },
            { id: "reads", match: "notes__get_*", effect: "read", decision: "allow" }
          ]
        })
      );
      h.gateway.reloadPolicy();
      expect((await h.callTool("notes__get_note", { id: "1" })).refused).toBe(true);

      writePolicy(policyDoc(50));
      expect(h.gateway.reloadPolicy().kind).toBe("applied");
      expect((await h.callTool("notes__get_note", { id: "1" })).refused).toBe(false);
      expect(h.gateway.inventory().find((t) => t.localName === "notes__get_note")!.effect).toBe("read");
    } finally {
      await h.close();
    }
  });
});
