import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PageCtx, type PageContextValue } from "../ui/src/shell/PageContext";

/*
 * A call made through the toolbox did not appear on the Activity page until
 * someone pressed Refresh: the page loaded the log once and never asked again,
 * while every other live page polls. The page is rendered here with the
 * loader replaced by a recorder, which is enough to see whether the audit
 * query asks to be kept fresh.
 */

const calls: { load: () => unknown; intervalMs: number | undefined }[] = [];
const audit = vi.fn(() => new Promise(() => undefined));

vi.mock("../ui/src/kit", async (original) => ({
  ...(await original<typeof import("../ui/src/kit")>()),
  useResource: (load: () => unknown, _deps: unknown[], intervalMs?: number) => {
    calls.push({ load, intervalMs });
    return { data: null, error: null, loading: true, reload: () => undefined };
  }
}));

vi.mock("../ui/src/api", async (original) => {
  const actual = await original<typeof import("../ui/src/api")>();
  return { ...actual, api: { ...actual.api, audit, redaction: () => new Promise(() => undefined) } };
});

const { ActivityPage } = await import("../ui/src/pages/Activity");
const { ToastProvider } = await import("../ui/src/kit");

const ctx: PageContextValue = {
  server: { id: "main", label: "My toolbox" } as never,
  serverId: "main",
  servers: [],
  tenant: null,
  tenantInfo: null,
  reload: () => undefined,
  pendingCount: null,
  highFindings: null,
  nav: { path: "/activity", query: new URLSearchParams() }
};

describe("the Activity page", () => {
  it("keeps the newest entries fresh without a Refresh", () => {
    calls.length = 0;
    renderToString(h(ToastProvider, null, h(PageCtx.Provider, { value: ctx }, h(ActivityPage))));

    // The loader that reads the audit log is the one to poll.
    const auditCalls = calls.filter((c) => {
      audit.mockClear();
      c.load();
      return audit.mock.calls.length > 0;
    });
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0]!.intervalMs).toBe(5_000);
  });
});
