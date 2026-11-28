import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it, vi } from "vitest";
import { Servers } from "../ui/src/pages/connections/GatewaySettings";
import { PageCtx, type PageContextValue } from "../ui/src/shell/PageContext";
import { ToastProvider } from "../ui/src/kit";
import type { GatewayFileView } from "../ui/src/api/runtime";

/*
 * UT5 round 3, P0: "Edit" or "Add one by hand" in a toolbox's settings blanked
 * the whole console (React error #300), because a hook ran after an early
 * return. Two guards: the hooks rule over every UI file (the same check
 * `npm run typecheck` runs as lint:ui), and the server form itself rendered
 * in both of its editing states.
 */

// A dialog renders through a portal, which needs a page; here it renders in place.
vi.mock("../ui/src/kit", async (original) => ({
  ...(await original<typeof import("../ui/src/kit")>()),
  Dialog: ({ open, title, children }: { open: boolean; title: string; children?: unknown }) =>
    open ? h("div", { role: "dialog" }, title, children as never) : null
}));

const ui = fileURLToPath(new URL("../ui/", import.meta.url));

describe("console UI hooks", () => {
  it("no component calls a hook after an early return or inside a condition", async () => {
    const eslint = new ESLint({ cwd: ui, overrideConfigFile: `${ui}eslint.config.js` });
    const results = await eslint.lintFiles(["src"]);
    const problems = results.flatMap((r) => r.messages.map((m) => `${r.filePath}:${m.line} ${m.message}`));
    expect(results.length).toBeGreaterThan(50);
    expect(problems).toEqual([]);
  }, 60_000);

  it("the rule catches the bug that shipped", async () => {
    const eslint = new ESLint({ cwd: ui, overrideConfigFile: `${ui}eslint.config.js` });
    const code = `import { useState } from "react";
export function Servers({ editing }: { editing: boolean }) {
  const [a] = useState(0);
  if (editing) return <p>{a}</p>;
  const [b] = useState(1);
  return <p>{b}</p>;
}`;
    const [r] = await eslint.lintText(code, { filePath: `${ui}src/probe.tsx` });
    expect(r!.messages.map((m) => m.ruleId)).toContain("react-hooks/rules-of-hooks");
  });
});

const file: GatewayFileView = {
  broken: null,
  path: "/tmp/home/.hmcp/gateway.yaml",
  text: "",
  config: {
    upstreams: [
      { name: "filesystem", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/notes"] },
      { name: "brave", transport: "stdio", command: "npx", args: ["-y", "brave-search"], env: { BRAVE_API_KEY: { secret: "brave-key" } } }
    ]
  } as unknown as GatewayFileView["config"],
  digest: "d1",
  policyInline: false,
  restartNeededFor: [],
  settings: [],
  guarded: { policy_writes: false, policy_overrides: false },
  keptSecret: "(kept secret)"
};

const page: PageContextValue = {
  server: null,
  serverId: "main",
  servers: [],
  tenant: null,
  tenantInfo: null,
  reload: () => undefined,
  pendingCount: null,
  highFindings: null,
  nav: { path: "/connections", query: new URLSearchParams("manage=main&tab=servers") }
};

function render(start?: Parameters<typeof Servers>[0]["start"]): string {
  return renderToString(
    h(
      PageCtx.Provider,
      { value: page },
      h(ToastProvider, null, h(Servers, { id: "main", file, write: async () => true, live: null, running: false, onReload: () => undefined, start }))
    )
  );
}

describe("toolbox settings: connected servers", () => {
  it("renders the list", () => {
    const html = render();
    expect(html).toContain("Add one by hand");
    expect(html).toContain("filesystem");
  });
  it("renders the form for Edit", () => {
    const html = render({ kind: "edit", server: "filesystem" });
    expect(html).toContain("Edit filesystem");
    expect(html).toContain("Save server");
  });
  it("opens on Replace the key when Home's link asks for it (UT2 NEW-3)", () => {
    const html = render({ kind: "replace-key", server: "brave" });
    expect(html).toContain("Replace the key");
    expect(html).toContain("brave-key");
    // A server with no locked key opens its form instead.
    expect(render({ kind: "replace-key", server: "filesystem" })).toContain("Edit filesystem");
  });

  it("renders the empty form for Add one by hand", () => {
    const html = render({ kind: "by-hand" });
    expect(html).toContain("Add a server");
    expect(html).toContain("Add server");
  });
});
