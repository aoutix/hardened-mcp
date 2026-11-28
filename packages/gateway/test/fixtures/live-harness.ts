import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  SecretMissing,
  SecretStore,
  type FileStamp,
  type LiveConfigStateRow,
  type LiveRequest,
  type SecretEntry,
  type SecretRef
} from "hmcp-core";
import type { Gateway, LiveStateSink } from "../../src/gateway.js";

/** Helpers shared by the live-runtime tests (degraded start, reload, crash, secrets, sign-in). */

export const LIVE_UPSTREAM = resolve(import.meta.dirname, "./live-upstream.mjs");
export const MOCK_UPSTREAM = resolve(import.meta.dirname, "./mock-upstream.mjs");

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hmcp-${prefix}-`));
}

/** A policy that lets every tool run, so a test can call what it lists. */
export function openPolicy(dir: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    defaults: { mode: "read-only" },
    rules: [{ id: "everything", match: "*", effect: "read", decision: "allow" }],
    approvals: { mode: "cli", store_path: join(dir, "approvals.sqlite") },
    audit: { path: join(dir, "audit.jsonl") },
    ...extra
  };
}

export const stdioUpstream = (name: string, script = LIVE_UPSTREAM, extra: Record<string, unknown> = {}) => ({
  name,
  transport: "stdio",
  command: process.execPath,
  args: [script],
  ...extra
});

/**
 * A SecretStore standing in for workstream A's, in memory. Every change bumps
 * the stamp, which is all the gateway watches.
 */
export class FakeSecrets extends SecretStore {
  readonly values = new Map<string, string>();
  private version = 0;
  constructor() {
    super("/nonexistent/hmcp-test-secrets.json");
  }
  put(name: string, value: string): void {
    this.values.set(name, value);
    this.version += 1;
  }
  override get(name: string): SecretEntry | undefined {
    const value = this.values.get(name);
    return value === undefined ? undefined : { kind: "value", value, created_at: "", updated_at: "" };
  }
  override resolve(ref: SecretRef): string {
    const value = this.values.get(ref.secret);
    if (value === undefined) throw new SecretMissing(ref.secret);
    return `${ref.prefix ?? ""}${value}`;
  }
  override stamp(): FileStamp {
    return { mtimeMs: this.version, size: this.values.size, ino: 1 };
  }
}

/** Live state, captured instead of written to the approvals database. */
export class FakeLiveSink implements LiveStateSink {
  readonly rows: LiveConfigStateRow[] = [];
  readonly requests: LiveRequest[] = [];
  cleared = false;
  writeLiveState(row: LiveConfigStateRow): void {
    this.rows.push(row);
  }
  takeLiveRequests(component: string, _pid: number): LiveRequest[] {
    const mine = this.requests.filter((r) => r.component === component);
    this.requests.splice(0, this.requests.length, ...this.requests.filter((r) => r.component !== component));
    return mine;
  }
  clearLiveState(): void {
    this.cleared = true;
  }
  retry(component: string, upstream: string): void {
    this.requests.push({ id: this.requests.length + 1, component, upstream, kind: "retry", created_at: new Date().toISOString() });
  }
  get last(): LiveConfigStateRow | undefined {
    return this.rows[this.rows.length - 1];
  }
}

export interface Agent {
  readonly client: Client;
  /** How many tools/list_changed notifications have arrived. */
  changes(): number;
  toolNames(): Promise<string[]>;
}

/** An AI app connected to the gateway over an in-memory session. */
export async function connectAgent(gateway: Gateway): Promise<Agent> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const { server } = gateway.newSessionServer();
  await server.connect(serverSide);
  const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: {} });
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    changes += 1;
  });
  await client.connect(clientSide);
  return {
    client,
    changes: () => changes,
    toolNames: async () => (await client.listTools()).tools.map((t) => t.name).sort()
  };
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000, what = "condition"): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
}

export function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((c) => c.text ?? "").join("");
}
