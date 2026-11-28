import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Gateway } from "../src/gateway.js";
import { loadGatewayConfig } from "../src/config.js";
import { createNotifier, notificationCommand, type ParkedNotice } from "../src/notify.js";

const UPSTREAM = resolve(import.meta.dirname, "./fixtures/mock-upstream.mjs");

/**
 * A call parked for approval waits in silence: the agent is told, the person
 * is not, and the first they know of it is an agent that has stopped. The
 * gateway now says so on the desktop, with the command that releases it.
 *
 * Best effort by construction. A notification that cannot be shown must never
 * be the reason a call fails or a gateway stops.
 */
const notice: ParkedNotice = { tool: "notes__create_note", approvalId: "apr_0123456789ab" };

describe("the command that shows a notification", () => {
  it("is osascript on macOS, with the text passed as arguments rather than written into the script", () => {
    const cmd = notificationCommand("darwin", notice)!;
    expect(cmd.command).toBe("osascript");
    const script = cmd.args.filter((_, i) => cmd.args[i - 1] === "-e").join("\n");
    expect(script).toMatch(/display notification/);
    expect(script).not.toContain("notes__create_note");
    expect(cmd.args.join(" ")).toContain("Waiting for you");
  });

  it("is notify-send on Linux", () => {
    const cmd = notificationCommand("linux", notice)!;
    expect(cmd.command).toBe("notify-send");
    expect(cmd.args.some((a) => a.includes("Waiting for you"))).toBe(true);
  });

  it("is PowerShell on Windows, with the text passed in the environment", () => {
    const cmd = notificationCommand("win32", notice)!;
    expect(cmd.command).toMatch(/powershell/i);
    expect(cmd.args.join(" ")).not.toContain("notes__create_note");
    expect(Object.values(cmd.env ?? {}).join(" ")).toContain("Waiting for you");
  });

  it("is nothing at all on a platform it does not know", () => {
    expect(notificationCommand("aix", notice)).toBeUndefined();
  });

  it("names the tool and where to answer, and never the arguments", () => {
    const text = JSON.stringify(notificationCommand("linux", notice));
    expect(text).toContain("notes__create_note");
    expect(text).toContain("Waiting for you");
    expect(text).toContain("hardened-mcp console");
    expect(text).not.toContain("hmcp approve");
  });

  it.each(["darwin", "linux", "win32"] as const)(
    "cannot be made to run anything by a tool name, on %s",
    (platform) => {
      const hostile = { tool: 'x"; do shell script "id" --`id`$(id)\n', approvalId: "apr_0123456789ab" };
      const cmd = notificationCommand(platform, hostile)!;
      // The script, where there is one, is a constant: the same for any tool.
      const fixed = notificationCommand(platform, notice)!;
      const scriptOf = (c: typeof cmd) =>
        platform === "linux" ? c.command : c.args.filter((_, i) => c.args[i - 1] === "-e" || c.args[i - 1] === "-Command").join("\n");
      expect(scriptOf(cmd)).toBe(scriptOf(fixed));
      // And what is shown has had its control characters taken out.
      expect(JSON.stringify(cmd)).not.toContain("\\n");
    }
  );
});

describe("the notifier", () => {
  it("runs the command, and survives the command not existing", () => {
    const ran: string[] = [];
    const ok = createNotifier({ platform: "linux", spawn: (command) => void ran.push(command) });
    ok(notice);
    expect(ran).toEqual(["notify-send"]);

    const broken = createNotifier({
      platform: "linux",
      spawn: () => {
        throw new Error("spawn notify-send ENOENT");
      }
    });
    expect(() => broken(notice)).not.toThrow();
  });

  it("does not fire again within a few seconds, so a burst of held calls is one notification", () => {
    let now = 1_000_000;
    const ran: string[] = [];
    const notify = createNotifier({ platform: "linux", spawn: (c) => void ran.push(c), now: () => now, minIntervalMs: 5000 });
    notify(notice);
    notify({ ...notice, approvalId: "apr_second" });
    now += 6000;
    notify({ ...notice, approvalId: "apr_third" });
    expect(ran).toHaveLength(2);
  });

  it("does nothing on a platform with no notifier", () => {
    const ran: string[] = [];
    createNotifier({ platform: "aix", spawn: (c) => void ran.push(c) })(notice);
    expect(ran).toEqual([]);
  });
});

describe("when the gateway notifies", () => {
  let dir: string;
  let gateway: Gateway;
  let client: Client;
  let notices: ParkedNotice[];

  async function start(options: { enforcement?: string; elicitation?: boolean } = {}): Promise<void> {
    writeFileSync(
      join(dir, "policy.yaml"),
      stringifyYaml({
        version: 1,
        enforcement: options.enforcement ?? "enforce",
        defaults: { mode: "approve-writes" },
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
    const { config, policy } = loadGatewayConfig(join(dir, "gateway.yaml"));
    notices = [];
    gateway = new Gateway({ config, policy, cwd: dir, notify: (n) => void notices.push(n) });
    await gateway.connectUpstreams();
    client = new Client({ name: "agent", version: "1" }, { capabilities: options.elicitation ? { elicitation: {} } : {} });
    if (options.elicitation) {
      client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { approve: true } }) as never);
    }
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.serveOn(b), client.connect(a)]);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hmcp-notify-"));
  });
  afterEach(async () => {
    await client.close().catch(() => undefined);
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (body: string) => client.callTool({ name: "notes__create_note", arguments: { body } });

  it("says so once when a call is parked, and not again when the agent retries it", async () => {
    await start();
    await create("hello");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ tool: "notes__create_note" });
    expect(notices[0]!.approvalId).toMatch(/^apr_/);
    await create("hello");
    await create("hello");
    expect(notices).toHaveLength(1);
    await create("a different call");
    expect(notices).toHaveLength(2);
  });

  it("stays quiet when the client's own prompt dealt with it", async () => {
    await start({ elicitation: true });
    await create("hello");
    expect(notices).toEqual([]);
  });

  it("stays quiet for a refusal, a read, and anything in observe mode", async () => {
    await start();
    await client.callTool({ name: "notes__get_note", arguments: { id: "n1" } });
    await client.callTool({ name: "notes__frobnicate", arguments: {} });
    expect(notices).toEqual([]);
    await client.close();
    await gateway.close();
    await start({ enforcement: "observe" });
    await create("hello");
    expect(notices).toEqual([]);
  });
});
