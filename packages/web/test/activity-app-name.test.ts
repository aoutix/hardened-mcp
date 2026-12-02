import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AuditRecord } from "../ui/src/api";
import { PageCtx, type PageContextValue } from "../ui/src/shell/PageContext";

/*
 * Activity names the app that made a call by the name the app gave itself
 * when it connected. That name is unchecked, so it never stands alone: the
 * list always says "Your AI app" and puts the claim in brackets after it, and
 * the entry's drawer says it is what the app reports. A record from before
 * the name was kept reads "Your AI app" and nothing more.
 */

const rec = (over: Partial<AuditRecord>): AuditRecord =>
  ({
    ts: "2026-11-30T10:00:00.000Z",
    seq: 1,
    id: "r1",
    actor: "agent",
    session: "s1",
    component: "gateway:main",
    tool: "notes__get_note",
    effect: "read",
    decision: "allow",
    rule_id: "reads",
    reason: "",
    tenant: null,
    args_hash: "h",
    args_redacted: {},
    upstream: null,
    outcome: "completed",
    error: null,
    duration_ms: 4,
    approval_id: null,
    grant_id: null,
    prev_hash: "0",
    hash: "1",
    ...over
  }) as AuditRecord;

const DESKTOP = rec({ seq: 3, id: "r3", client: { name: "claude-ai", version: "0.12.3" } });
const CODE = rec({ seq: 2, id: "r2", client: { name: "claude-code" } });
const OTHER = rec({ seq: 4, id: "r4", client: { name: "some-new-app", version: "1.0" } });
const OLD = rec({ seq: 1, id: "r1" });
// Names chosen to pass for the person, the console, or the plain fallback.
const AS_YOU = rec({ seq: 5, id: "r5", client: { name: "You" } });
const AS_FALLBACK = rec({ seq: 6, id: "r6", client: { name: "Your AI app" } });
const AS_TOOLBOX = rec({ seq: 7, id: "r7", client: { name: "The toolbox" } });
const PAGE = {
  records: [AS_TOOLBOX, AS_FALLBACK, AS_YOU, OTHER, DESKTOP, CODE, OLD],
  nextCursor: null,
  scanned: 7,
  malformed: 0
};

vi.mock("../ui/src/kit", async (original) => ({
  ...(await original<typeof import("../ui/src/kit")>()),
  // The audit query gets the records above; anything else is still loading.
  useResource: (load: () => unknown) => {
    const result = load();
    return result === PAGE
      ? { data: PAGE, error: null, loading: false, reload: () => undefined }
      : { data: null, error: null, loading: true, reload: () => undefined };
  },
  // The drawer renders through a portal, which needs a page; here it renders in place.
  Drawer: ({ open, title, children }: { open: boolean; title: unknown; children?: unknown }) =>
    open ? h("div", { role: "dialog" }, title as never, children as never) : null,
  Dialog: () => null
}));

vi.mock("../ui/src/api", async (original) => {
  const actual = await original<typeof import("../ui/src/api")>();
  return {
    ...actual,
    api: { ...actual.api, audit: () => PAGE, redaction: () => new Promise(() => undefined) }
  };
});

const { ActivityPage } = await import("../ui/src/pages/Activity");
const { RecordDrawer } = await import("../ui/src/pages/activity/RecordDrawer");
const { appAsReported, appLabel, appWho, toCsv } = await import("../ui/src/pages/activity/model");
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

const inPage = (child: unknown) => renderToString(h(ToastProvider, null, h(PageCtx.Provider, { value: ctx }, child as never)));
/** Text only, entities decoded: what a person reads. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");

const drawer = (r: AuditRecord) => text(inPage(h(RecordDrawer, { record: r, onClose: () => undefined, nav: ctx.nav, redaction: null })));

describe("the app's name in Activity", () => {
  it("says 'Your AI app' with the app's claim in brackets, and an older record as 'Your AI app' alone", () => {
    const page = text(inPage(h(ActivityPage)));
    expect(page).toContain("· Your AI app (calls itself Claude) ");
    expect(page).toContain("· Your AI app (calls itself Claude Code or a claude.ai connector) ");
    // A name with no friendly form is quoted as the app sent it.
    expect(page).toContain('· Your AI app (calls itself "some-new-app") ');
    // The record from before apps were named.
    expect(page).toMatch(/· Your AI app (?!\()/);
  });

  it("never lets an app's name pass for the person, the console or the fallback", () => {
    const page = text(inPage(h(ActivityPage)));
    expect(page).toContain('· Your AI app (calls itself "You") ');
    expect(page).toContain('· Your AI app (calls itself "Your AI app") ');
    expect(page).toContain('· Your AI app (calls itself "The toolbox") ');
    // The claim never stands where the trusted words go.
    expect(page).not.toMatch(/· (You|The toolbox) /);
    expect(appWho({ name: "You" })).toBe('Your AI app (calls itself "You")');
    expect(appWho({ name: "Your AI app" })).toBe('Your AI app (calls itself "Your AI app")');
    expect(appWho(undefined)).toBe("Your AI app");
  });

  it("says in the drawer that the name is what the app reports", () => {
    const shown = drawer(DESKTOP);
    expect(shown).toContain("App (as it reports itself)");
    expect(shown).toContain("Claude — claude-ai 0.12.3");
    expect(shown).toContain("Any app can give any name, so it is not checked.");
    expect(drawer(AS_YOU)).toContain("App (as it reports itself) You ");
  });

  it("shows no app line for a record without one", () => {
    expect(drawer(OLD)).not.toContain("as it reports itself");
  });

  it("puts the app's own words in the export", () => {
    const [header, row] = toCsv([DESKTOP]).split("\n");
    expect(header!.split(",")).toContain("client");
    expect(row).toContain('{""name"":""claude-ai"",""version"":""0.12.3""}');
    expect(toCsv([OLD]).split("\n")[1]!.split(",")[header!.split(",").indexOf("client")]).toBe("");
  });
});

describe("appLabel and appAsReported", () => {
  it("maps the names known to belong to an app", () => {
    // Not "Claude Desktop": Claude on the web and on a phone may send the same name.
    expect(appLabel({ name: "claude-ai" })).toBe("Claude");
    expect(appLabel({ name: "claude-code" })).toBe("Claude Code or a claude.ai connector");
  });

  it("shows any other name as sent, and nothing at all for none", () => {
    expect(appLabel({ name: "cursor-vscode" })).toBe("cursor-vscode");
    // Not looked up on an object's prototype.
    expect(appLabel({ name: "constructor" })).toBe("constructor");
    expect(appLabel(undefined)).toBeNull();
    expect(appLabel({ name: "" })).toBeNull();
  });

  it("gives the friendly name and exactly what was sent, without repeating a name", () => {
    expect(appAsReported({ name: "claude-ai", version: "0.12.3" })).toBe("Claude — claude-ai 0.12.3");
    expect(appAsReported({ name: "claude-code" })).toBe("Claude Code or a claude.ai connector — claude-code");
    expect(appAsReported({ name: "some-new-app", version: "1.0" })).toBe("some-new-app 1.0");
    expect(appAsReported(undefined)).toBeNull();
  });
});

describe("an app name carrying the row's own punctuation", () => {
  it("can't close the quote or add parts that look like the row's", async () => {
    const { appWho } = await import("../ui/src/pages/activity/model");
    const who = appWho({ name: 'x") · You · allowed ("' });
    expect(who).toBe(`Your AI app (calls itself "x' You allowed '")`);
    expect(who).not.toContain("·");
    expect(who.match(/"/g)?.length).toBe(2);
  });
});
