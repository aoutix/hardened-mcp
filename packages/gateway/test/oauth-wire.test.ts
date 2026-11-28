import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { parsePolicy } from "hmcp-core";
import { Gateway } from "../src/gateway.js";
import { GatewayConfigSchema } from "../src/config.js";
import { NeedsSignIn, type UpstreamTokenSource } from "../src/contracts.js";
import { startMockHttpUpstream, type MockHttpUpstream } from "./fixtures/mock-http-upstream.js";
import { FakeSecrets, connectAgent, openPolicy, tempDir, textOf, waitFor } from "./fixtures/live-harness.js";

/**
 * An HTTP server the person signed in to. The gateway asks the token source
 * for the Authorization header on every request; on a 401 it asks for a
 * refresh once and retries; and when the source says only a person can fix
 * it, the server is shown as "sign in again" rather than failing forever.
 *
 * The token source here is a fake standing in for workstream C's
 * `oauthTokenSource`; what is under test is the wiring, not the OAuth.
 */
let dir: string;
let upstream: MockHttpUpstream;
let gateway: Gateway | undefined;

class FakeTokens implements UpstreamTokenSource {
  n = 1;
  refreshes = 0;
  canRefresh = true;
  signedOut = false;
  constructor(private readonly mock: () => MockHttpUpstream) {}
  async header(): Promise<string | undefined> {
    if (this.signedOut) throw new NeedsSignIn("notes_login", "invalid_grant");
    return `Bearer t${this.n}`;
  }
  async onUnauthorized(): Promise<boolean> {
    this.refreshes += 1;
    if (!this.canRefresh) return false;
    this.n += 1;
    this.mock().reject401 = false;
    return true;
  }
}

beforeEach(async () => {
  dir = tempDir("oauth");
  upstream = await startMockHttpUpstream();
});
afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  await upstream.close();
  rmSync(dir, { recursive: true, force: true });
});

function build(tokens: FakeTokens): Gateway {
  gateway = new Gateway({
    config: GatewayConfigSchema.parse({
      version: 1,
      name: "oauth",
      policy: { version: 1 },
      upstreams: [{ name: "notes", transport: "http", url: upstream.url, oauth: { secret: "notes_login" } }]
    }),
    policy: parsePolicy(
      openPolicy(dir, {
        egress: {
          allow: ["127.0.0.1"],
          methods: ["GET", "POST", "DELETE"],
          block_private_ips: false,
          allow_http: true,
          allow_ip_literals: true
        }
      })
    ),
    cwd: dir,
    secrets: new FakeSecrets(),
    liveState: null,
    tokenSource: (spec) => {
      expect(spec.oauth?.secret).toBe("notes_login");
      return tokens;
    }
  });
  return gateway;
}

describe("signed-in HTTP servers", () => {
  it("sends the token source's header on every request", async () => {
    const tokens = new FakeTokens(() => upstream);
    const g = build(tokens);
    await g.connectUpstreamsDegraded(() => undefined);
    expect(g.upstreamStates()[0]!.state).toBe("connected");
    expect(upstream.auth.length).toBeGreaterThan(0);
    expect(upstream.auth.every((a) => a === "Bearer t1")).toBe(true);
  });

  it("on a 401, refreshes once and retries the request", async () => {
    const tokens = new FakeTokens(() => upstream);
    const g = build(tokens);
    await g.connectUpstreamsDegraded(() => undefined);
    const agent = await connectAgent(g);

    upstream.reject401 = true;
    const result = await agent.client.callTool({ name: "notes__get_note", arguments: { id: "7" } });
    expect(textOf(result)).toBe("note 7");
    expect(tokens.refreshes).toBe(1);
    const tail = upstream.auth.slice(-2);
    expect(tail).toEqual(["Bearer t1", "Bearer t2"]);
    await agent.client.close();
  });

  it("when a refresh cannot help, the server needs signing in again and leaves the menu", async () => {
    const tokens = new FakeTokens(() => upstream);
    const g = build(tokens);
    await g.connectUpstreamsDegraded(() => undefined);
    const agent = await connectAgent(g);
    expect(await agent.toolNames()).toEqual(["notes__get_note"]);

    tokens.canRefresh = false;
    upstream.reject401 = true;
    const result = await agent.client.callTool({ name: "notes__get_note", arguments: { id: "7" } }).catch((e: unknown) => e);
    expect(JSON.stringify(result instanceof Error ? result.message : result)).toMatch(/sign-in/);

    const state = g.upstreamStates()[0]!;
    expect(state.state).toBe("needs-sign-in");
    expect(state.problem).toMatchObject({ code: "needs-sign-in", detail: { secret: "notes_login" } });
    await waitFor(async () => (await agent.toolNames()).length === 0, 3000, "the tools to leave");
    await agent.client.close();
  });

  it("a sign-in that is already gone at startup is needs-sign-in, not a crash", async () => {
    const tokens = new FakeTokens(() => upstream);
    tokens.signedOut = true;
    const g = build(tokens);
    await g.connectUpstreamsDegraded(() => undefined);
    const state = g.upstreamStates()[0]!;
    expect(state.state).toBe("needs-sign-in");
    expect(state.problem?.code).toBe("needs-sign-in");
    expect(state.next_retry_at).toBeUndefined();
  });
});
