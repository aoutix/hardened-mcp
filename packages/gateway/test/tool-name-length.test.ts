import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { readAuditLog } from "hmcp-core";
import { runAdoptCommand } from "../src/adopt-cli.js";
import { openGateway } from "../src/open.js";
import { CLIENT_TOOL_NAME_LIMIT, clientToolName, toolNameBudget } from "../src/toolname.js";

const LONG = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "long-names.mjs");

/**
 * The model API accepts a tool name of at most 64 characters, and a client
 * builds the name it sends from its own prefix: Claude Code sends
 * `mcp__<server>__<tool>`. Behind a gateway the server is the gateway's entry
 * and the tool carries the upstream's name too, so every name grows:
 *
 *   direct           mcp__github__add_pull_request_review_comment_to_pending_review   62
 *   through "hmcp"   mcp__hmcp__github__add_pull_request_review_comment_to_pending_review   68
 *
 * That tool is a real one, from a release of the official GitHub server. It
 * works directly and fails wrapped, and the failure is not one refused call:
 * the API rejects the whole tool list, which ends the session.
 */
describe("the name a client sends for a gateway tool", () => {
  it("is the client's prefix, the gateway's entry and the namespaced tool", () => {
    expect(clientToolName("hmcp", "github__get_issue")).toBe("mcp__hmcp__github__get_issue");
    expect(CLIENT_TOOL_NAME_LIMIT).toBe(64);
  });

  it("leaves a budget for the gateway's own tool names that depends on the entry's name", () => {
    expect(toolNameBudget("hmcp")).toBe(64 - "mcp__hmcp__".length);
    expect(toolNameBudget("h")).toBe(64 - "mcp__h__".length);
    const real = "github__add_pull_request_review_comment_to_pending_review";
    expect(clientToolName("hmcp", real).length).toBe(68);
    expect(real.length).toBeGreaterThan(toolNameBudget("hmcp"));
    // The direct name, which is why the server works without a gateway.
    expect("mcp__github__add_pull_request_review_comment_to_pending_review".length).toBe(62);
  });
});

describe("a gateway told how long a tool name may be", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-longname-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function open(limit: number | undefined) {
    writeFileSync(
      join(dir, "policy.yaml"),
      stringifyYaml({ version: 1, approvals: { store_path: "./a.sqlite" }, audit: { path: "./audit.jsonl" } })
    );
    writeFileSync(
      join(dir, "gateway.yaml"),
      stringifyYaml({
        version: 1,
        name: "long",
        policy: "./policy.yaml",
        ...(limit !== undefined ? { max_tool_name_length: limit } : {}),
        upstreams: [{ name: "github", transport: "stdio", command: process.execPath, args: [LONG] }]
      })
    );
    const { gateway } = openGateway(join(dir, "gateway.yaml"));
    await gateway.connectUpstreams();
    return gateway;
  }

  it("withholds a tool whose name would not fit, and serves the rest", async () => {
    const gateway = await open(toolNameBudget("hmcp"));
    try {
      const served = gateway.inventory().map((t) => t.localName);
      expect(served).toContain("github__get_issue");
      expect(served).not.toContain("github__add_pull_request_review_comment_to_pending_review");
      const withheld = gateway.withheld().find((w) => w.localName.endsWith("to_pending_review"))!;
      expect(withheld.reason).toMatch(/57 characters/);
      expect(withheld.reason).toMatch(/53/);
      const record = readAuditLog(join(dir, "audit.jsonl")).find((r) => r.rule_id === "gateway.unusable-tool-name");
      expect(record?.tool).toBe("github__add_pull_request_review_comment_to_pending_review");
    } finally {
      await gateway.close();
    }
  });

  it("serves everything when it has not been told a limit", async () => {
    const gateway = await open(undefined);
    try {
      expect(gateway.inventory().map((t) => t.localName)).toContain(
        "github__add_pull_request_review_comment_to_pending_review"
      );
    } finally {
      await gateway.close();
    }
  });
});

describe("adopt, and a server with a tool name that only fits unwrapped", () => {
  let root: string;
  let project: string;
  let out: string[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hmcp-adopt-long-"));
    project = join(root, "project");
    mkdirSync(join(root, "home"), { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { github: { command: process.execPath, args: [LONG] } } })
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function adopt(extra: Record<string, unknown> = {}): Promise<string> {
    out = [];
    await runAdoptCommand({
      cwd: project,
      home: join(root, "home"),
      scope: "project",
      registry: join(root, "servers.json"),
      local: true,
      write: (line) => out.push(line),
      ...extra
    });
    return out.join("\n");
  }
  const config = () => parseYaml(readFileSync(join(project, ".hmcp", "gateway.yaml"), "utf8")) as Record<string, unknown>;

  it("says which name will not fit, by how much, and how to make room", async () => {
    const report = await adopt();
    expect(report).toMatch(/NAME TOO LONG/);
    expect(report).toContain("mcp__hmcp__github__add_pull_request_review_comment_to_pending_review");
    expect(report).toMatch(/68 characters/);
    expect(report).toMatch(/--name github=/);
    expect(report).toMatch(/--entry-name/);
  });

  it("writes the limit into the gateway's config, so a name that appears later is caught too", async () => {
    await adopt({ apply: true });
    expect(config()["max_tool_name_length"]).toBe(toolNameBudget("hmcp"));
  });

  it("has nothing to say once the upstream's name is short enough", async () => {
    const report = await adopt({ names: ["github=gh"] });
    // mcp__hmcp__gh__add_pull_request_review_comment_to_pending_review is 64: it fits.
    expect(report).not.toMatch(/NAME TOO LONG/);
  });

  it("budgets for the entry name it was given", async () => {
    await adopt({ apply: true, entryName: "g" });
    expect(config()["max_tool_name_length"]).toBe(toolNameBudget("g"));
  });
});
