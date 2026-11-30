import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ServerProtection } from "../ui/src/api";
import type { ConnectAppConnected, ConnectAppInfo, ConnectApps, ConnectAppServer } from "../ui/src/api/connect";
import { PageCtx, type PageContextValue } from "../ui/src/shell/PageContext";

/*
 * "Connect your AI app" in one click, as the page draws it: the app picker
 * (a card per app, no project folder), the screen after the click, and the
 * Tools page showing what the servers offered when tested, before the app
 * has restarted. Rendered to a string, with each loader answered by the data
 * for the call it makes, as in tools-simple.test.ts.
 */

const appsCall = vi.fn(() => new Promise(() => undefined));
const protectionCall = vi.fn(() => new Promise(() => undefined));
const changesCall = vi.fn(() => new Promise(() => undefined));

let appsData: ConnectApps | null = null;
let protectionData: unknown = null;

vi.mock("../ui/src/kit", async (original) => ({
  ...(await original<typeof import("../ui/src/kit")>()),
  useResource: (load: () => unknown) => {
    appsCall.mockClear();
    protectionCall.mockClear();
    changesCall.mockClear();
    load();
    const data = appsCall.mock.calls.length
      ? appsData
      : protectionCall.mock.calls.length
        ? protectionData
        : changesCall.mock.calls.length
          ? { changed: [] }
          : null;
    return { data, error: null, loading: false, reload: () => undefined };
  },
  Dialog: () => null,
  // A drawer renders in place when open, so the Connections drawer's contents can be read.
  Drawer: ({ open, children }: { open: boolean; children?: unknown }) => (open ? h("div", { role: "dialog" }, children as never) : null)
}));

vi.mock("../ui/src/api", async (original) => {
  const actual = await original<typeof import("../ui/src/api")>();
  return { ...actual, api: { ...actual.api, protection: protectionCall } };
});

vi.mock("../ui/src/api/connect", async (original) => {
  const actual = await original<typeof import("../ui/src/api/connect")>();
  return { ...actual, connectApi: { ...actual.connectApi, apps: appsCall } };
});

vi.mock("../ui/src/api/runtime", async (original) => ({
  ...(await original<typeof import("../ui/src/api/runtime")>()),
  getToolChanges: changesCall
}));

const { AppPicker, keptAfter, remember, resetAppPicker } = await import("../ui/src/pages/connections/AppPicker");
const { ConnectResult, UndoneView } = await import("../ui/src/pages/connections/ConnectResult");
const { ProvisionalTools } = await import("../ui/src/pages/tools/ProvisionalTools");
const { ConnectionsPage } = await import("../ui/src/pages/Connections");
const { ToolsPage } = await import("../ui/src/pages/Tools");
const { ToastProvider } = await import("../ui/src/kit");

/** The page's text, with tags gone and React's escapes undone. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ :/g, ":");

/** The code's words, which must not reach the screen. */
const CODE_WORDS = /\b(upstreams?|gateways?|tenants?|guard|HTTPS|shell)\b/i;

/** The opening tag of the button whose text includes `label`. */
const buttonTag = (html: string, label: string): string => {
  const at = html.indexOf(label);
  expect(at, label).toBeGreaterThan(-1);
  const start = html.lastIndexOf("<button", at);
  return html.slice(start, html.indexOf(">", start) + 1);
};

const server = (name: string, over: Partial<ConnectAppServer> = {}): ConnectAppServer => ({
  name,
  transport: "stdio",
  source: "config",
  importable: true,
  keysLocked: [],
  needsLocalHttp: false,
  scope: "claude-desktop",
  auto: true,
  ...over
});

const app = (over: Partial<ConnectAppInfo> & Pick<ConnectAppInfo, "id" | "label">): ConnectAppInfo => ({
  scope: "claude-desktop",
  scopeLabel: over.label,
  installed: true,
  connected: false,
  connection: null,
  undoable: false,
  toolbox: null,
  running: null,
  error: null,
  servers: [],
  ...over
});

const APPS: ConnectApps = {
  toolbox: { id: "main", label: "My toolbox", servers: ["github", "memory"] },
  apps: [
    app({
      id: "claude-desktop",
      label: "Claude Desktop",
      running: true,
      toolbox: { id: "main", label: "My toolbox", servers: ["github", "memory"], needsConfirm: false, mode: "watching" },
      servers: [
        server("github"),
        server("notion"),
        server("Filesystem", { source: "extension", extensionId: "ant.fs", enabled: true }),
        server("postgres", { auto: false, kind: "cant-move", why: "its key is in the command line, so the upstream stays in the app" }),
        server("localdb", { auto: false, kind: "needs-ok", why: "It needs your OK first: it is on your local network." })
      ]
    }),
    app({
      id: "claude-code",
      label: "Claude Code",
      scope: "user",
      toolbox: { id: "main", label: "My toolbox", servers: ["github", "memory"], needsConfirm: true, mode: "watching" },
      servers: [
        server("memory", { scope: "user" }),
        server("proj", { scope: "project", auto: false, kind: "project-only", why: "It is set for one project only (/work/site), so it stays in Claude Code." })
      ]
    }),
    app({ id: "codex", label: "Codex and ChatGPT desktop", scope: "codex", connection: "adopt", servers: [server("linear", { scope: "codex" })] }),
    app({ id: "cursor", label: "Cursor", scope: "cursor-user", installed: false }),
    app({ id: "vscode", label: "VS Code", scope: "vscode-user", installed: false })
  ],
  cloud: [
    { label: "Claude on claude.ai", note: "Connectors (add-ons) you added on claude.ai live in your Claude account, not on this computer, so they can't be connected from here." },
    {
      label: "ChatGPT on chatgpt.com",
      note: "ChatGPT on chatgpt.com, and connectors added to your ChatGPT account, live in OpenAI's cloud. They need a public web address with sign-in, which a toolbox on this computer isn't."
    },
    { label: "Gemini on the web", note: "Gemini's web app runs in Google's cloud, so it can't reach a toolbox on this computer." }
  ]
};

function renderPicker(data: ConnectApps = APPS, keep = false): string {
  appsData = data;
  return renderToString(
    h(AppPicker, {
      toolsHref: (id: string, a: string) => `/tools?server=${id}&app=${a}`,
      protect: (id: string) => ({ href: `/protection?server=${id}` }),
      addServer: { href: "/connections?add=server" },
      keep
    })
  );
}

describe("the app picker", () => {
  const html = renderPicker();
  const words = text(html);

  it("asks for the app, never for a project folder", () => {
    expect(words).not.toMatch(/project folder/i);
    expect(html).not.toContain('type="text"');
  });

  it("gives each app on this computer a card with what moves and what stays, and why", () => {
    expect(words).toContain("Claude Desktop 3 servers will move into your toolbox · 2 stay");
    expect(words).toContain("Moves: github, notion, Filesystem");
    expect(words).toContain("Why 2 stay");
    expect(words).toContain("postgres — Its key is in the command line, so the server stays in the app.");
    expect(words).toContain("localdb — It needs your OK first: it is on your local network.");
    expect(words).toContain("Claude Code 1 server will move into your toolbox · 1 stays");
    expect(words).toContain("proj — It is set for one project only (/work/site), so it stays in Claude Code.");
  });

  it("says to quit an app that is open first", () => {
    expect(words).toContain("Claude Desktop is open. Quit it completely first, so it doesn't write its old list of servers back.");
    expect(words.match(/is open\. Quit it/g)?.length).toBe(1);
  });

  it("offers recording what Claude Code does by itself as a box that starts unticked, honest about a toolbox that only watches", () => {
    const label = "Also record what Claude Code does by itself (reading and editing files, running commands)";
    expect(words).toContain(label);
    expect(html).toMatch(/<input type="checkbox"(?:(?!checked="")[^>])*\/>(?:(?!<input).)*Also record what Claude Code does by itself/s);
    expect(words).toContain("Written down only, nothing is blocked. Once you turn on protection, these will wait for your OK here, like other changes.");
    // The toolbox to confirm is the other box, and it starts unticked.
    expect(html).toMatch(/<input type="checkbox"(?:(?!checked="")[^>])*\/>(?:(?!<input).)*Use My toolbox/s);
    // Only on Claude Code's card.
    expect(words.match(/Also record what Claude Code does/g)?.length).toBe(1);
  });

  it("names the servers already in a toolbox it would share, and waits for an explicit Use", () => {
    expect(words).toContain("Claude Code's servers would go into My toolbox, which already has github, memory. Claude Code would be able to use those too.");
    expect(words).toContain("Use My toolbox");
    expect(buttonTag(html, "Connect Claude Code")).toContain('disabled=""');
    // Claude Desktop's toolbox needs no confirming.
    expect(buttonTag(html, "Connect Claude Desktop")).not.toContain('disabled=""');
  });

  it("can't connect an app connected the older way, and says where to undo it", () => {
    expect(words).toContain('It was connected the older way. Use "Undo connection" under Advanced in Connect your AI app, then connect it again here.');
    expect(buttonTag(html, "Connect Codex and ChatGPT desktop")).toContain('disabled=""');
  });

  it("lists apps that aren't here, and the ones that live in the cloud", () => {
    expect(words).toContain("Not on this computer: Cursor · VS Code");
    expect(words).toContain("Can't be connected from here");
    expect(words).toContain("Claude on claude.ai:");
    expect(words).toContain("ChatGPT on chatgpt.com:");
    expect(words).toContain("Gemini on the web:");
    expect(html).not.toContain("Connect Cursor");
  });

  it("uses the console's words, not the code's", () => {
    expect(words).not.toMatch(CODE_WORDS);
  });

  it("with no app on this computer, says so and links to them", () => {
    const none = text(renderPicker({ ...APPS, apps: APPS.apps.map((a) => ({ ...a, installed: false })) }));
    expect(none).toContain("No AI app was found on this computer.");
    expect(none).toContain("Get Claude Desktop");
    expect(none).toContain("Check again");
  });
});

const CONNECTED: ConnectAppConnected = {
  status: "connected",
  app: "claude-desktop",
  toolbox: { id: "main", label: "My toolbox", created: true },
  configPath: "/home/me/Library/Application Support/Claude/claude_desktop_config.json",
  backupPath: "/home/me/Library/Application Support/Claude/.hmcp-adopt-backup.json",
  alreadyConnected: false,
  imported: [
    { name: "github", upstream: "github", tools: 5 },
    { name: "Filesystem", upstream: "filesystem", tools: 2 }
  ],
  takenOut: [{ name: "memory", upstream: "memory" }],
  undoable: true,
  left: [
    { name: "postgres", kind: "cant-move", why: "its key is in the command line" },
    { name: "localdb", kind: "needs-ok", why: "It needs your OK first: the upstream is on your local network." }
  ],
  allowedHosts: ["api.githubcopilot.com"],
  toolCount: 7,
  extensionsToSwitchOff: [{ id: "ant.fs", name: "Filesystem", enabled: true }],
  guard: null,
  notRecorded: [
    "Claude Desktop's own built-in tools",
    "Connectors added on claude.ai: they run in your Claude account, not on this computer",
    '"postgres", which stays in Claude Desktop'
  ],
  restartHint: "Quit Claude Desktop completely (Cmd+Q) and open it again.",
  otherApps: ["Cursor"],
  warning: null
};

function renderResult(result: Parameters<typeof ConnectResult>[0]["result"], enforcement: "observe" | "enforce" = "observe"): string {
  protectionData = { enforcement } as Partial<ServerProtection>;
  return renderToString(
    h(ConnectResult, {
      app: { id: "claude-desktop", label: "Claude Desktop", scope: "claude-desktop" },
      result,
      toolsHref: "/tools?server=main&app=claude-desktop",
      protect: { href: "/protection?server=main" },
      addServer: { href: "/connections?add=server" },
      onUndone: () => undefined,
      onAnother: () => undefined
    })
  );
}

describe("the screen after connecting", () => {
  const html = renderResult(CONNECTED);
  const words = text(html);

  it("lists the servers that moved with their tools, and links to them", () => {
    expect(words).toContain("Connected Claude Desktop");
    expect(words).toContain("2 servers will go through My toolbox once you restart Claude Desktop (7 tools):");
    expect(words).toContain("github · 5 tools");
    expect(words).toContain("Filesystem · 2 tools");
    expect(html).toContain('href="/tools?server=main&amp;app=claude-desktop"');
    expect(words).toContain("See tools");
    expect(words).toContain("Already in your toolbox, so Claude Desktop's own copy was taken out: memory.");
  });

  it("lists what was left, with reasons, and offers a review for the one that needs an OK", () => {
    expect(words).toContain("Left in Claude Desktop, outside your toolbox (not recorded)");
    expect(words).toContain("postgres — Its key is in the command line.");
    expect(words).toContain("localdb — It needs your OK first: the server is on your local network.");
    expect(words).toContain("Review");
  });

  it("names the web addresses that were allowed, in plain words", () => {
    expect(words).toContain("Web addresses your toolbox may now reach");
    expect(words).toContain("The servers you moved live at these addresses, so your toolbox was allowed to connect to them.");
    expect(words).toContain("api.githubcopilot.com");
  });

  it("says the extension still to switch off, what isn't recorded, how to restart, and Undo and Protect me", () => {
    expect(words).toContain("1 step left");
    expect(words).toContain("Switch off “Filesystem” in Claude Desktop Still on");
    expect(words).toContain("In Claude Desktop, open Settings, then Extensions, and switch off Filesystem.");
    expect(words).toContain("Not recorded");
    expect(words).toContain("Claude Desktop's own built-in tools.");
    expect(words).toContain('"postgres", which stays in Claude Desktop.');
    expect(words).toContain("→ Quit Claude Desktop completely (Cmd+Q) and open it again.");
    expect(words).toContain("Watching only: everything runs and is written down.");
    expect(words).toContain("Cursor also uses this toolbox, so it gets these servers too.");
    expect(words).toContain("Undo connecting Claude Desktop");
    expect(html).toContain('href="/protection?server=main"');
    expect(words).toContain("Protect me");
    expect(words).toContain("Backup of how it was:");
  });

  it("uses the console's words, not the code's", () => {
    expect(words).not.toMatch(CODE_WORDS);
  });

  it("says when the toolbox already protects, and when the app was connected already", () => {
    expect(text(renderResult(CONNECTED, "enforce"))).toContain("Protecting: changes ask you first, and everything is written down.");
    const again = text(renderResult({ ...CONNECTED, alreadyConnected: true, imported: [], takenOut: [], toolCount: 0 }));
    expect(again).toContain("Claude Desktop was already connected");
    expect(again).toContain("No new servers moved this time.");
    expect(again).not.toContain("See tools");
  });

  it("with Claude Code's own actions recorded, says so", () => {
    expect(text(renderResult({ ...CONNECTED, guard: { settingsPath: "/home/me/.claude/settings.json" } }))).toContain(
      "Claude Code's own actions (reading and editing files, running commands, opening web pages) are recorded too."
    );
  });

  it("when none of the app's servers could come in and there was no toolbox, says nothing changed and why", () => {
    const words = text(renderResult({ status: "needs-server", app: "claude-desktop", left: [{ name: "fromvar", kind: "cant-move", why: "Its key comes from ${TOKEN}." }] }));
    expect(words).toContain("Claude Desktop wasn't connected");
    expect(words).toContain("None of Claude Desktop's servers could be brought in. Nothing was changed. The list below says why.");
    expect(words).toContain("Add a server");
    expect(words).toContain("fromvar — Its key comes from ${TOKEN}.");
    expect(words).not.toContain("Undo");
  });

  it("when the app has no servers at all, says to add one first", () => {
    const words = text(renderResult({ status: "needs-server", app: "claude-desktop", left: [] }));
    expect(words).toContain("Claude Desktop has no servers to bring in yet");
    expect(words).toContain("Nothing was changed. Add a server first: that makes your toolbox. Then connect Claude Desktop to it.");
  });

  it("offers no Undo when the click couldn't save what Undo needs", () => {
    const words = text(renderResult({ ...CONNECTED, undoable: false }));
    expect(words).not.toContain("Undo connecting");
    expect(words).toContain("Protect me");
  });
});

describe("the screen after Undo", () => {
  const undone = (over: Partial<Parameters<typeof UndoneView>[0]["undone"]> = {}) =>
    text(
      renderToString(
        h(UndoneView, {
          app: { label: "Claude Desktop" },
          undone: {
            app: "claude-desktop",
            restored: ["notes"],
            removed: [],
            keptInToolbox: [],
            keysDeleted: [],
            toolboxDeleted: true,
            disconnected: true,
            guardRemoved: false,
            restartHint: "Quit Claude Desktop completely (Cmd+Q) and open it again.",
            note: null,
            warning: null,
            ...over
          },
          onAnother: () => undefined
        })
      )
    );

  it("says the app is back as it was, what went back, and how to restart", () => {
    const words = undone();
    expect(words).toContain("Claude Desktop is back as it was");
    expect(words).toContain("Put back in the app: notes. The toolbox made for it was removed.");
    expect(words).toContain("Quit Claude Desktop completely (Cmd+Q) and open it again.");
    expect(words).toContain("Back to the apps");
    expect(words).not.toMatch(CODE_WORDS);
  });

  it("for an app connected before the click, says it stays connected, and lists what was taken out and what stayed", () => {
    const words = undone({ disconnected: false, toolboxDeleted: false, removed: ["two"], keptInToolbox: ["base"], guardRemoved: true });
    expect(words).toContain("Undone: Claude Desktop stays connected to your toolbox, as it was before");
    expect(words).not.toContain("is back as it was");
    expect(words).toContain("Taken out of your toolbox: two.");
    expect(words).toContain("Still in your toolbox: base.");
    expect(words).toContain("Claude Code's own actions are no longer recorded.");
  });
});

describe("what the picker shows when it comes back", () => {
  const desktop = APPS.apps[0]!;

  it("keeps only a connect that went through", () => {
    expect(keptAfter({ kind: "result", app: desktop, result: CONNECTED })).toEqual({ app: desktop, result: CONNECTED });
    expect(keptAfter({ kind: "result", app: desktop, result: { status: "needs-server", app: "claude-desktop", left: [] } })).toBeNull();
    expect(keptAfter({ kind: "undone" })).toBeNull();
    expect(keptAfter({ kind: "back" })).toBeNull();
  });

  it("in the guide, shows the last connect again, but the apps after Undo or a needs-server answer", () => {
    remember({ kind: "result", app: desktop, result: CONNECTED });
    expect(text(renderPicker(APPS, true))).toContain("Connected Claude Desktop");
    remember({ kind: "undone" });
    expect(text(renderPicker(APPS, true))).toContain("Claude Desktop 3 servers will move into your toolbox");
    remember({ kind: "result", app: desktop, result: { status: "needs-server", app: "claude-desktop", left: [] } });
    const words = text(renderPicker(APPS, true));
    expect(words).not.toContain("has no servers to bring in yet");
    expect(words).toContain("Claude Desktop 3 servers will move into your toolbox");
    resetAppPicker();
  });

  it("opening the Connections drawer again starts at the apps, whatever was connected before", () => {
    remember({ kind: "result", app: desktop, result: CONNECTED });
    appsData = APPS;
    const ctx: PageContextValue = {
      server: null,
      serverId: null,
      servers: [],
      tenant: null,
      tenantInfo: null,
      reload: () => undefined,
      pendingCount: null,
      highFindings: null,
      nav: { path: "/connections", query: new URLSearchParams("connect=1") }
    } as never;
    const words = text(renderToString(h(ToastProvider, null, h(PageCtx.Provider, { value: ctx }, h(ConnectionsPage)))));
    expect(words).toContain("Claude Desktop 3 servers will move into your toolbox");
    expect(words).not.toContain("Connected Claude Desktop");
    resetAppPicker();
  });
});

describe("the app cards, once connected or with a toolbox that protects", () => {
  it("offers one-click Undo on a connected card when the API says it can be undone", () => {
    const apps = { ...APPS, apps: [{ ...APPS.apps[0]!, connected: true, undoable: true }, { ...APPS.apps[1]!, connected: true, undoable: false }] };
    const words = text(renderPicker(apps));
    expect(words).toContain("Undo connecting Claude Desktop");
    expect(words).not.toContain("Undo connecting Claude Code");
  });

  it("says plainly that Claude Code's own actions follow the rules of a toolbox that protects", () => {
    const code = { ...APPS.apps[1]!, toolbox: { ...APPS.apps[1]!.toolbox!, mode: "protecting" as const } };
    const words = text(renderPicker({ ...APPS, apps: [code] }));
    expect(words).toContain("Your toolbox is protecting you, so these follow its rules");
    expect(words).toContain("wait for your OK here, and are refused if nobody answers within 2 minutes");
    expect(words).not.toContain("nothing is blocked");
  });

  it("says when a connected app runs an older copy of the toolbox, and offers to update it", () => {
    const old = { ...APPS.apps[0]!, connected: true, connection: "console" as const, outdated: { runs: "toolbox 0.2.3", current: "toolbox 0.2.4" } };
    const html = renderPicker({ ...APPS, apps: [old] });
    const words = text(html);
    expect(words).toContain("Claude Desktop runs an older copy of your toolbox (toolbox 0.2.3). Update it so it uses toolbox 0.2.4.");
    expect(buttonTag(html, "Update Claude Desktop")).not.toContain("disabled");
    expect(words).not.toContain("Connect Claude Desktop again");
    expect(words).not.toMatch(CODE_WORDS);
    expect(words).not.toMatch(/\bnpx\b/);
    // Current: no line, and the usual button.
    const current = text(renderPicker({ ...APPS, apps: [{ ...old, outdated: null }] }));
    expect(current).not.toContain("older copy");
    expect(current).toContain("Connect Claude Desktop again");
  });
});

describe("the screen after updating an app", () => {
  it("says what it uses now and to quit and reopen it", () => {
    const words = text(
      renderResult({ ...CONNECTED, alreadyConnected: true, imported: [], takenOut: [], toolCount: 0, refreshed: { from: "toolbox 0.2.3", to: "toolbox 0.2.4" } })
    );
    expect(words).toContain("Updated Claude Desktop");
    expect(words).toContain("Claude Desktop now uses toolbox 0.2.4. → Quit Claude Desktop completely (Cmd+Q) and open it again.");
    // Said once, by the restart hint.
    expect(words).not.toContain("Quit and reopen it");
    expect(words).not.toContain("was already connected");
    expect(words).not.toMatch(CODE_WORDS);
    expect(words).not.toMatch(/\bnpx\b/);
  });
});

/* -------------------------------------------------- the Tools page, before the app restarts */

const provisionalProtection = (enforcement: "observe" | "enforce") =>
  ({
    approvals: { mode: "cli" },
    id: "main",
    label: "My toolbox",
    defaults: { mode: "approve-writes", onUnclassified: "approve" },
    onUnclassified: "approve",
    enforcement,
    surface: {
      live: false,
      stale: false,
      neverPublished: true,
      publishedAt: null,
      toolCount: 0,
      injectionCount: 0,
      hiddenCount: 0,
      unclassifiedCount: 0,
      provisional: [
        { name: "github__list_issues", upstream: "github", effect: "read", verdict: "run" },
        { name: "github__create_issue", upstream: "github", effect: "write", verdict: "ask" },
        { name: "notes__wipe", upstream: "notes", effect: "destructive", verdict: "blocked" }
      ]
    },
    policyWrite: { ok: true, why: null, path: null, digest: "d", overrides: true },
    tenant: null,
    tools: []
  }) as unknown as ServerProtection;

function renderTools(query: string, enforcement: "observe" | "enforce" = "observe"): string {
  protectionData = provisionalProtection(enforcement);
  const ctx: PageContextValue = {
    server: { id: "main", label: "My toolbox", upstreams: ["github", "notes"] } as never,
    serverId: "main",
    servers: [],
    tenant: null,
    tenantInfo: null,
    reload: () => undefined,
    pendingCount: null,
    highFindings: null,
    nav: { path: "/tools", query: new URLSearchParams(query) }
  };
  return renderToString(h(ToastProvider, null, h(PageCtx.Provider, { value: ctx }, h(ToolsPage))));
}

describe("the Tools page before the app has restarted", () => {
  const html = renderTools("server=main&app=claude-desktop");
  const words = text(html);

  it("says where the list came from, and that restarting the app makes it live", () => {
    expect(words).toContain("Tools found when you connected");
    expect(words).toContain("Restart Claude Desktop so it starts using your toolbox. Then you can turn tools on or off here.");
    expect(words).not.toContain("No tool list yet");
  });

  it("shows the tools read-only, with plain names and what they'd do", () => {
    expect(words).toContain("List issues github__list_issues Looks at things Runs");
    expect(words).toContain("Create issue github__create_issue Makes changes Would ask you first");
    expect(words).toContain("Wipe notes__wipe Deletes things Would be blocked");
    // Neither the count of the toolbox's tools nor the Simple/Detailed switch: this isn't that list yet.
    expect(html).not.toContain('data-value="simple"');
    expect(html).not.toContain('data-value="detailed"');
    // The list itself has nothing to press or switch.
    const list = renderToString(h(ProvisionalTools, { tools: provisionalProtection("observe").surface.provisional!, watching: true }));
    expect(list).toContain("github__create_issue");
    expect(list).not.toContain("<button");
    expect(list).not.toContain('role="switch"');
  });

  it("without the app in the link, says “your AI app”, and drops “would” once protecting", () => {
    const words = text(renderTools("server=main", "enforce"));
    expect(words).toContain("Restart your AI app so it starts using your toolbox. Then you can turn tools on or off here.");
    expect(words).toContain("Makes changes Asks you first");
    expect(words).toContain("Deletes things Blocked");
  });
});

describe("the help under 'Also record what Claude Code does by itself'", () => {
  it("says nothing is blocked only when the toolbox is known to be only watching, or there is none yet", async () => {
    const { guardHelp } = await import("../ui/src/pages/connections/connect-app-words");
    expect(guardHelp(null)).toContain("nothing is blocked");
    expect(guardHelp({ mode: "watching" })).toMatch(/^Written down only, nothing is blocked\./);
    expect(guardHelp({ mode: "protecting" })).not.toContain("nothing is blocked");
    expect(guardHelp({ mode: "protecting" })).toContain("wait for your OK");
    // A toolbox whose mode couldn't be read: both cases are named, neither is promised.
    const unknown = guardHelp({ mode: null });
    expect(unknown).not.toMatch(/^Written down only/);
    expect(unknown).toContain("while it only watches");
    expect(unknown).toContain("once it protects you");
  });
});
