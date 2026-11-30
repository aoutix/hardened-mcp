import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ServerProtection, ToolProtection } from "../ui/src/api";
import { PageCtx, type PageContextValue } from "../ui/src/shell/PageContext";

/*
 * The Tools page, rendered with the founders' case: a GitHub server under
 * "Lock everything", every labelled tool blocked by the stance, one tool
 * nobody has labelled (it asks), and one turned off. The simple view should
 * say the stance once, show plain names over code names, and offer no
 * "Turn off" on a tool that can't run anyway. The detailed view is today's
 * list. Then the same server while the toolbox only watches, where every
 * call runs and the words must say so.
 */

const protectionCall = vi.fn(() => new Promise(() => undefined));
const changesCall = vi.fn(() => new Promise(() => undefined));

const tool = (name: string, effect: string | null, kind: "allow" | "approve" | "deny", over: Partial<ToolProtection> = {}): ToolProtection =>
  ({
    name,
    description: "Use this when a request is about GitHub",
    rawDescription: "Use this when a request is about GitHub",
    upstream: "github",
    effect,
    effectSource: effect ? "annotation" : "unclassified",
    hiddenByPolicy: false,
    injection: null,
    verdict: { kind, ruleId: effect ? "defaults.mode" : "defaults.on_unclassified", reason: "" },
    verdictStage: "",
    bounds: null,
    reclassifiedTo: null,
    consoleRule: null,
    boundsDrift: null,
    unreachable: false,
    requiresApproval: kind === "approve",
    exposure: { disabled: false, setBy: null, setAt: null, reason: null, policyWouldExpose: true },
    args: [],
    schemaClosed: null,
    unboundedInputs: [],
    unboundedOpen: false,
    standingGrants: [],
    ...over
  }) as ToolProtection;

const founders = [
  tool("github__get_commit", "read", "deny"),
  tool("github__list_issues", "read", "deny"),
  tool("github__create_issue", "write", "deny"),
  tool("github__mystery_tool", null, "approve"),
  tool("github__old_thing", "write", "deny", {
    verdict: { kind: "deny", ruleId: "exposure.disabled", reason: "" },
    exposure: { disabled: true, setBy: "you", setAt: 1, reason: null, policyWouldExpose: true }
  })
];

const protectionFor = (tools: ToolProtection[], enforcement: "enforce" | "observe" = "enforce", approvalsMode = "cli") =>
  ({
    approvals: { mode: approvalsMode },
    id: "main",
    label: "My toolbox",
    defaults: { mode: "locked", onUnclassified: "approve" },
    onUnclassified: "approve",
    enforcement,
    surface: { neverPublished: false, live: true, publishedAt: 1, unclassifiedCount: 1 },
    policyWrite: { ok: true, why: null, path: null, digest: "d", overrides: true },
    tenant: null,
    tools
  }) as unknown as ServerProtection;

let protection = protectionFor(founders);

vi.mock("../ui/src/kit", async (original) => ({
  ...(await original<typeof import("../ui/src/kit")>()),
  // Each loader is run once to see which API call it makes, and answered with that call's data.
  useResource: (load: () => unknown) => {
    protectionCall.mockClear();
    changesCall.mockClear();
    load();
    const data = protectionCall.mock.calls.length ? protection : changesCall.mock.calls.length ? { changed: [] } : null;
    return { data, error: null, loading: false, reload: () => undefined };
  },
  // Overlays render through a portal, which needs a page; none is open here.
  Dialog: () => null,
  Drawer: () => null
}));

vi.mock("../ui/src/api", async (original) => {
  const actual = await original<typeof import("../ui/src/api")>();
  return { ...actual, api: { ...actual.api, protection: protectionCall } };
});

vi.mock("../ui/src/api/runtime", async (original) => ({
  ...(await original<typeof import("../ui/src/api/runtime")>()),
  getToolChanges: changesCall
}));

const { ToolsPage } = await import("../ui/src/pages/Tools");
const { SimpleTools } = await import("../ui/src/pages/tools/SimpleTools");
const { ToastProvider } = await import("../ui/src/kit");

function render(
  query: string,
  tools = founders,
  enforcement: "enforce" | "observe" = "enforce",
  upstreams?: string[],
  approvalsMode = "cli"
): string {
  protection = protectionFor(tools, enforcement, approvalsMode);
  const ctx: PageContextValue = {
    server: { id: "main", label: "My toolbox", upstreams } as never,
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

/** The page's text, with tags gone and React's escapes undone. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const count = (hay: string, needle: string) => hay.split(needle).length - 1;

describe("the Tools page's simple view", () => {
  const html = render("");
  const words = text(html);

  it("is the default, and says the stance once for the server", () => {
    expect(html).toMatch(/data-value="simple" aria-checked="true"/);
    const why =
      "Apart from the one tool we're not sure about, everything from GitHub is blocked, because the toolbox is set to “Lock everything”.";
    expect(count(words, why)).toBe(1);
  });

  it("has one page-level way to change how careful to be, in plain words", () => {
    expect(count(words, "Change how careful to be (all servers)")).toBe(1);
    expect(html).toContain("/protection?focus=stance");
    expect(words).not.toContain("Change stance");
  });

  it("groups the tools by what they do, with the status in words", () => {
    expect(words).toContain("Looks at things 2 tools Blocked");
    expect(words).toContain("Makes changes 1 tool Blocked");
    expect(words).toContain("We're not sure what it does 1 tool We're not sure what this does, so it asks you first");
    expect(words).toContain("Turned off 1 tool Your AI can't see it or use it");
    // Collapsed: the rows are in the page but hidden.
    expect(count(html, ' hidden=""')).toBe(4);
  });

  it("shows plain names over code names, and no server description", () => {
    for (const [plain, code] of [
      ["Get commit", "github__get_commit"],
      ["Create issue", "github__create_issue"],
      ["Mystery tool", "github__mystery_tool"]
    ]) {
      expect(words).toContain(`${plain} ${code}`);
    }
    expect(words).not.toContain("Use this when a request is about GitHub");
    expect(words).not.toContain("Not labelled");
  });

  it("offers no Turn off on a tool that can't run anyway, only Change, named in plain words", () => {
    for (const [plain, name] of [
      ["Get commit", "github__get_commit"],
      ["List issues", "github__list_issues"],
      ["Create issue", "github__create_issue"],
      ["Old thing", "github__old_thing"]
    ]) {
      expect(html).not.toContain(`Turn off ${name}`);
      expect(html).not.toContain(`Turn on ${name}`);
      expect(html).toContain(`aria-label="Change what ${plain} may do" title="${name}"`);
    }
    // The tool that asks can still be turned off from the list.
    expect(html).toContain("Turn off github__mystery_tool");
  });
});

describe("the simple view while the toolbox only watches (item 1)", () => {
  const html = render("", founders, "observe");
  const words = text(html);

  it("says calls run for now and what would happen later, never a plain “Blocked”", () => {
    // The off switch works even while watching, so the turned-off tool is named as the exception.
    expect(
      count(words, "Apart from the one tool that's turned off, everything from GitHub runs for now, because your toolbox is only watching.")
    ).toBe(1);
    expect(words).toContain("Looks at things 2 tools Runs for now; would be blocked");
    expect(words).toContain("Get commit github__get_commit Would be blocked");
    expect(words).toContain("Mystery tool github__mystery_tool Would ask you first");
    expect(words).not.toMatch(/\bBlocked\b/);
    expect(words).not.toContain("Asks you first");
  });

  it("offers Turn off on every tool that is on, because it is the one control that works", () => {
    for (const name of ["github__get_commit", "github__list_issues", "github__create_issue", "github__mystery_tool"]) {
      expect(html).toContain(`Turn off ${name}`);
    }
    // The turned-off one is off in both modes.
    expect(words).toContain("Old thing github__old_thing Turned off");
  });
});

describe("warnings on a closed group (item 2)", () => {
  it("shows the flag count on the group line and opens a group with a serious one", () => {
    const tools = [...founders];
    tools[0] = tool("github__get_commit", "read", "deny", { injection: ["HMCP005"] });
    const html = render("", tools);
    const words = text(html);
    expect(words).toContain("1 with hidden instructions");
    // Four groups; the one holding the warning is open.
    expect(count(html, ' hidden=""')).toBe(3);
    expect(words).toContain("Hidden instructions found");
  });
});

describe("a pre-approved tool while approvals are switched off (re-review)", () => {
  it("keeps its Turn off switch and says only pre-approved calls run", () => {
    const grant = { grantId: "g", reason: "", covers: true, why: "", heldBounds: [], uses: 0, maxUses: 5, expiresAt: 9e12 };
    const tools = [
      tool("github__create_issue", "write", "approve", { standingGrants: [grant] }),
      tool("github__close_issue", "write", "approve", { unreachable: true })
    ];
    const html = render("", tools, "enforce", undefined, "deny");
    const words = text(html);
    expect(html).toContain("Turn off github__create_issue");
    // The row's own "Pre-approved" flag sits between the names and the status.
    expect(words).toContain("Create issue github__create_issue Pre-approved Pre-approved calls only; others can never run");
    expect(html).not.toContain("Turn off github__close_issue");
    expect(words).not.toContain("none of it can run");
  });
});

describe("a configured server with no tools listed (should-fix)", () => {
  it("gets a card saying so, pointing at Connections", () => {
    const words = text(render("", founders, "enforce", ["github", "jira"]));
    expect(words).toContain("Jira");
    expect(words).toContain("No tools listed yet");
    expect(words).toContain("Connections");
  });
});

describe("folding groups while searching (should-fix)", () => {
  it("shows every group open and doesn't offer a toggle that would do nothing", () => {
    const exposure = { blocked: null, busy: () => false, set: () => undefined, dialog: null };
    const html = renderToString(
      h(SimpleTools, {
        protection: protectionFor(founders),
        tools: founders,
        query: "github",
        onClearQuery: () => undefined,
        changed: new Set<string>(),
        selected: null,
        onOpen: () => undefined,
        exposure: exposure as never,
        configured: [],
        withheld: new Set<string>(),
        connectionsHref: "/connections",
        onPosture: () => undefined
      })
    );
    expect(count(html, ' hidden=""')).toBe(0);
    expect(count(html, 'aria-expanded="true" disabled=""')).toBe(4);
  });
});

describe("the Tools page's detailed view", () => {
  it("is today's list: chips, filters and one row per tool, without the sentence", () => {
    const html = render("list=detailed");
    const words = text(html);
    expect(html).toMatch(/data-value="detailed" aria-checked="true"/);
    expect(html).toContain('aria-label="Show tools that"');
    expect(words).toContain("Not labelled · asks");
    expect(html).toContain("Turn off github__get_commit");
    expect(html).toContain("Open github__get_commit");
    expect(words).toContain("Use this when a request is about GitHub");
    expect(words).not.toContain("the toolbox is set to");
  });
});
