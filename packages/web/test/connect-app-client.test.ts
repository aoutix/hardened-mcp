import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../ui/src/api";
import { connectApi, connectAppBody, type ConnectAppInfo } from "../ui/src/api/connect";
import { canConnect, requestFor, toolboxToConfirm } from "../ui/src/pages/connections/AppPicker";

/*
 * What the app picker sends, and what it does with the answers: the request
 * each click makes (guard only for Claude Code, a toolbox only once it was
 * confirmed), the three routes it calls, and the 409 that asks the page to
 * confirm a toolbox. `fetch` and the CSRF cookie are stand-ins; nothing
 * leaves the test.
 */

type Sent = { path: string; method: string; headers: Record<string, string>; body: unknown };
let sent: Sent[] = [];
let answer: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  sent = [];
  vi.stubGlobal("document", { cookie: "theme=dark; hmcp_csrf=tok123" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      sent.push({
        path,
        method: init.method ?? "GET",
        headers: (init.headers as Record<string, string>) ?? {},
        body: init.body ? JSON.parse(String(init.body)) : undefined
      });
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const toolbox = { id: "main", label: "My toolbox", servers: ["github"], needsConfirm: true, mode: "watching" as const };

describe("the picker's calls", () => {
  it("reads the apps with a plain GET", async () => {
    answer = { status: 200, body: { toolbox: null, apps: [], cloud: [] } };
    await expect(connectApi.apps()).resolves.toEqual({ toolbox: null, apps: [], cloud: [] });
    expect(sent).toEqual([{ path: "/api/v1/connect/apps", method: "GET", headers: {}, body: undefined }]);
  });

  it("connects with the CSRF header, and sends only what was chosen", async () => {
    answer = { status: 200, body: { status: "needs-server", app: "claude-desktop", left: [] } };
    await connectApi.connectApp("claude-desktop");
    await connectApi.connectApp("claude-code", { guard: true, toolbox: "main" });
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ["POST", "/api/v1/connect/app", { app: "claude-desktop", confirm: true }],
      ["POST", "/api/v1/connect/app", { app: "claude-code", guard: true, toolbox: "main", confirm: true }]
    ]);
    expect(sent[0]!.headers).toMatchObject({ "Content-Type": "application/json", "X-HMCP-CSRF": "tok123" });
  });

  it("turns a 409 that asks for a toolbox into an ApiError carrying that toolbox", async () => {
    answer = {
      status: 409,
      body: { error: { code: "conflict", message: "Choose that toolbox on the page to confirm.", detail: { needs: "toolbox", toolbox: { id: "main", label: "My toolbox", servers: ["github"] } } } }
    };
    const err = await connectApi.connectApp("cursor").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError & { detail?: unknown }).detail).toEqual({ needs: "toolbox", toolbox: { id: "main", label: "My toolbox", servers: ["github"] } });
  });

  it("undoes one app's click", async () => {
    answer = { status: 200, body: { app: "claude-desktop", restored: ["notes"] } };
    await connectApi.undoApp("claude-desktop");
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([["POST", "/api/v1/connect/app/undo", { app: "claude-desktop", confirm: true }]]);
  });
});

describe("what one click sends", () => {
  const desktop: Pick<ConnectAppInfo, "id" | "toolbox"> = { id: "claude-desktop", toolbox: { ...toolbox, needsConfirm: false } };
  const code: Pick<ConnectAppInfo, "id" | "toolbox"> = { id: "claude-code", toolbox };

  it("sends the guard only for Claude Code, as the box is ticked", () => {
    expect(requestFor(desktop, { guard: true, confirmed: undefined })).toEqual({});
    expect(requestFor({ id: "claude-code", toolbox: null }, { guard: true, confirmed: undefined })).toEqual({ guard: true });
    expect(requestFor({ id: "claude-code", toolbox: null }, { guard: false, confirmed: undefined })).toEqual({ guard: false });
    expect(connectAppBody("claude-code", { guard: false })).toEqual({ app: "claude-code", guard: false, confirm: true });
  });

  it("sends a toolbox that already has servers only once that very toolbox was confirmed", () => {
    expect(requestFor(code, { guard: true, confirmed: undefined })).toEqual({ guard: true });
    expect(requestFor(code, { guard: true, confirmed: "main" })).toEqual({ guard: true, toolbox: "main" });
    // A toolbox that needs no confirming is never named.
    expect(requestFor(desktop, { guard: true, confirmed: "main" })).toEqual({});
  });

  it("forgets a tick for a toolbox the page has since replaced (M1)", () => {
    // Ticked for "main"; then a 409 said the click would now use "work".
    const asked = { id: "work", label: "Work", servers: ["jira"] };
    expect(requestFor(code, { guard: false, confirmed: "main", asked })).toEqual({ guard: false });
    expect(canConnect({ installed: true, error: null, connection: null, toolbox }, "main", asked)).toBe(false);
    expect(canConnect({ installed: true, error: null, connection: null, toolbox }, "work", asked)).toBe(true);
    // And a toolbox listed again with another id.
    expect(canConnect({ installed: true, error: null, connection: null, toolbox: { ...toolbox, id: "main-2" } }, "main")).toBe(false);
  });

  it("asks about the toolbox a 409 named, even where the page showed none", () => {
    const asked = { id: "work", label: "Work", servers: ["jira"] };
    expect(toolboxToConfirm({ toolbox: null }, asked)).toBe(asked);
    expect(requestFor({ id: "cursor", toolbox: null }, { guard: true, confirmed: "work", asked })).toEqual({ toolbox: "work" });
    expect(toolboxToConfirm({ toolbox: null })).toBeNull();
  });

  it("lets Connect be pressed only for an app that is here, readable, not connected the older way, and confirmed where it must be", () => {
    const base = { installed: true, error: null, connection: null, toolbox: null } as const;
    expect(canConnect(base, undefined)).toBe(true);
    expect(canConnect({ ...base, installed: false }, undefined)).toBe(false);
    expect(canConnect({ ...base, error: "it can't be read" }, undefined)).toBe(false);
    expect(canConnect({ ...base, connection: "adopt" }, undefined)).toBe(false);
    expect(canConnect({ ...base, connection: "entry-missing" }, undefined)).toBe(false);
    expect(canConnect({ ...base, connection: "console" }, undefined)).toBe(true);
    expect(canConnect({ ...base, toolbox }, undefined)).toBe(false);
    expect(canConnect({ ...base, toolbox }, "main")).toBe(true);
  });
});
