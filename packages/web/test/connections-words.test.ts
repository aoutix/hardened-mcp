import { describe, expect, it } from "vitest";
import { plain } from "../ui/src/pages/connections/words";

describe("plain() never rewrites inside a path", () => {
  it("keeps the real backup file name (UT5: .hmcp-adopt-backup.json became .hmcp-connect-backup.json)", () => {
    expect(plain("keep these out too: ~/.claude.json.hmcp-backup and the .hmcp-adopt-backup.json beside it.")).toBe(
      "keep these out too: ~/.claude.json.hmcp-backup and the .hmcp-adopt-backup.json beside it."
    );
    expect(plain("written to /Users/me/adopt/gateway.yaml by adopt")).toBe("written to /Users/me/adopt/gateway.yaml by connect");
  });
  it("still swaps the words outside paths", () => {
    expect(plain("run adopt again")).toBe("and check again");
    expect(plain("the upstream was adopted")).toBe("the server was connected");
  });
});

describe("a server that is connected but whose calls fail (UT3, UT2)", () => {
  it("Home and Connections say the same: the failures, not 'All working'", async () => {
    const { healthWithFailures } = await import("../ui/src/pages/connections/words");
    const ups = [
      { name: "filesystem", state: "connected" },
      { name: "memory", state: "connected" }
    ];
    expect(healthWithFailures(ups, true, [])).toMatchObject({ text: "All 2 servers working", tone: "ok", failing: null });
    expect(healthWithFailures(ups, true, [{ server: "memory", count: 3, error: "EISDIR" }])).toMatchObject({
      text: "Memory: 3 calls failed in the last hour",
      fix: "Memory",
      tone: "bad"
    });
  });

  it("a key the service turned down reads as that, and offers Replace the key for the server's own key", async () => {
    const { failureSentence, looksLikeKeyRefused, problemFromFailures } = await import("../ui/src/pages/connections/words");
    const raw = 'Error: Brave API error: 422 {"type":"ErrorResponse","error":{"status":422,"detail":"The provided API key is invalid."}}';
    expect(looksLikeKeyRefused(raw)).toBe(true);
    expect(failureSentence("brave_search", raw)).toBe("Brave search said the key isn't valid.");
    const upstream = { name: "brave_search", transport: "stdio" as const, command: "npx", env: { BRAVE_API_KEY: { secret: "brave.key" } } };
    expect(problemFromFailures(upstream, { server: "brave_search", count: 1, error: raw })).toMatchObject({
      code: "auth-rejected",
      detail: { secret: "brave.key" }
    });
    expect(problemFromFailures(upstream, { server: "brave_search", count: 1, error: "EISDIR: illegal operation" }).code).toBe("unknown");
    expect(looksLikeKeyRefused("EISDIR: illegal operation on a directory")).toBe(false);
  });
});

describe("which project an app card means (UT2)", () => {
  it("adds the folder to a this-project label", async () => {
    const { labelWithFolder } = await import("../ui/src/pages/connections/ConnectWizard");
    expect(labelWithFolder({ label: "Claude Code — this project", path: "/Users/me/code/webapp/.mcp.json", projectScoped: true })).toBe("Claude Code — this project (webapp)");
    expect(labelWithFolder({ label: "VS Code — this project", path: "/Users/me/code/webapp/.vscode/mcp.json", projectScoped: true })).toBe("VS Code — this project (webapp)");
    expect(labelWithFolder({ label: "Claude Desktop", path: "/x/claude_desktop_config.json", projectScoped: false })).toBe("Claude Desktop");
    // Claude Code's "only you" entry lives in the home folder's file: the project folder names it, never the home folder (UT2 round 3).
    expect(labelWithFolder({ label: "Claude Code — this project, only you", path: "/Users/me/.claude.json", projectScoped: true, scope: "local" }, "/Users/me/code/webapp")).toBe("Claude Code — this project, only you (webapp)");
    expect(labelWithFolder({ label: "Claude Code — this project, only you", path: "/Users/me/.claude.json", projectScoped: true, scope: "local" })).toBe("Claude Code — this project, only you");
  });
});
