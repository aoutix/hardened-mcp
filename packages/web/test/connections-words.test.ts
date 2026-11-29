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
    // Junie's file is two folders down, in .junie/mcp: the folder is still the project's.
    expect(labelWithFolder({ label: "Junie — this project", path: "/Users/me/code/webapp/.junie/mcp/mcp.json", projectScoped: true, scope: "junie-project" })).toBe("Junie — this project (webapp)");
    expect(labelWithFolder({ label: "Roo Code — this project", path: "/Users/me/code/webapp/.roo/mcp.json", projectScoped: true })).toBe("Roo Code — this project (webapp)");
    expect(labelWithFolder({ label: "Codex — this project", path: "/Users/me/code/webapp/.codex/config.toml", projectScoped: true })).toBe("Codex — this project (webapp)");
    // Claude Code's "only you" entry lives in the home folder's file: the project folder names it, never the home folder (UT2 round 3).
    expect(labelWithFolder({ label: "Claude Code — this project, only you", path: "/Users/me/.claude.json", projectScoped: true, scope: "local" }, "/Users/me/code/webapp")).toBe("Claude Code — this project, only you (webapp)");
    expect(labelWithFolder({ label: "Claude Code — this project, only you", path: "/Users/me/.claude.json", projectScoped: true, scope: "local" })).toBe("Claude Code — this project, only you");
  });
});

describe("bringing an app's servers into its toolbox", () => {
  const servers = [
    { name: "github", source: "config" as const, importable: true },
    { name: "notes", source: "config" as const, importable: true, inToolbox: "notes" },
    { name: "old", source: "config" as const, importable: false },
    { name: "Files", source: "extension" as const, importable: true, extensionId: "ant.files", enabled: true },
    { name: "Off", source: "extension" as const, importable: true, extensionId: "ant.off", enabled: false }
  ];

  it("ticks only what can come in and isn't in the toolbox already", async () => {
    const { importTicked } = await import("../ui/src/pages/connections/words");
    expect(importTicked(servers)).toEqual(["config:github", "extension:ant.files", "extension:ant.off"]);
  });

  it("a connected app's card says when servers of its own still run directly, instead of claiming they all go through the toolbox", async () => {
    const { connectedLine, runningDirectly } = await import("../ui/src/pages/connections/words");
    // Every entry in its settings, and each extension still switched on; one switched off doesn't run.
    expect(runningDirectly(servers).map((s) => s.name)).toEqual(["github", "notes", "old", "Files"]);
    expect(connectedLine(servers)).toBe(
      "It reaches your toolbox, but 4 servers of its own still run directly, without the toolbox's protection. You can bring them in."
    );
    expect(connectedLine([])).toBe("It reaches its servers through your toolbox.");
    expect(connectedLine(undefined)).not.toMatch(/already reaches its servers/);
  });

  it("an app not connected yet is told it can bring its servers in next", async () => {
    const { attachLine } = await import("../ui/src/pages/connections/words");
    expect(attachLine(0)).toBe("Adds your toolbox to it.");
    expect(attachLine(1)).toBe(
      "Adds your toolbox beside the 1 server it already has. That one keeps working as before, without the toolbox's protection, until you bring it in next."
    );
    expect(attachLine(3)).toMatch(/^Adds your toolbox beside the 3 servers .* until you bring them in next\.$/);
  });

  it("the button counts what was chosen, and the fixed notes say what they must", async () => {
    const { bringLabel, CLOUD_CONNECTORS_NOTE, quitFirst, switchOffSteps } = await import("../ui/src/pages/connections/words");
    expect(bringLabel(0)).toBe("Choose a server to bring in");
    expect(bringLabel(1)).toBe("Bring 1 server into your toolbox");
    expect(bringLabel(2)).toBe("Bring 2 servers into your toolbox");
    expect(CLOUD_CONNECTORS_NOTE).toBe(
      "Connectors added on claude.ai live in your Claude account, not on this computer, so they can't be listed here."
    );
    expect(quitFirst("Claude Desktop")).toMatch(/^Quit Claude Desktop completely before you bring servers in/);
    expect(switchOffSteps("Files")).toMatch(/Settings, then Extensions, and switch off Files/);
  });
});

describe("review fixes: truthful words about what still runs directly", () => {
  const own = [{ name: "github", source: "config" as const, importable: true }];

  it("an app connected the older way is told how to bring servers in, not offered a button it hasn't got", async () => {
    const { connectedLine } = await import("../ui/src/pages/connections/words");
    expect(connectedLine(own, "adopt")).toBe(
      "It reaches your toolbox, but 1 server of its own still runs directly, without the toolbox's protection. " +
        "It was connected the older way: to bring it in here, undo this connection and connect the app again from this page."
    );
    expect(connectedLine(own, "console")).toMatch(/You can bring it in\.$/);
  });

  it("says why a connection can't take servers in: adopted, its entry gone, or its toolbox gone from the console", async () => {
    const { connectedLine, connectionOf } = await import("../ui/src/pages/connections/words");
    expect(connectedLine(own, "entry-missing")).toMatch(/Its toolbox entry is missing from the app's settings: undo this connection, then connect the app again from this page\.$/);
    expect(connectedLine(own, "toolbox-missing")).toMatch(
      /The toolbox it was connected to is no longer in this console; add it back under Connections\.$/
    );
    expect(connectionOf({ connection: "entry-missing", attachedTo: null })).toBe("entry-missing");
    expect(connectionOf({ attachedTo: { gatewayId: "main", entryName: "hmcp" } })).toBe("console");
    // An older console sends neither: only then is "the older way" assumed.
    expect(connectionOf({})).toBe("adopt");
  });

  it("with no server list to go by, a connected app's card claims nothing about where its servers go", async () => {
    const { connectedFallbackLine } = await import("../ui/src/pages/connections/words");
    for (const n of [1, 3]) {
      expect(connectedFallbackLine(n)).not.toMatch(/goes through your toolbox|already go through/i);
    }
    expect(connectedFallbackLine(1)).toBe("Connected to a toolbox.");
    expect(connectedFallbackLine(3)).toBe("Connected to a toolbox. 2 other servers in its settings still run directly.");
  });

  it("after bringing servers in: restart the app, and an extension still switched on keeps running directly", async () => {
    const { importedTitle, stillOnNote } = await import("../ui/src/pages/connections/words");
    expect(importedTitle("Claude Desktop", 2)).toBe("Added to your toolbox. Restart Claude Desktop so it reaches these servers through the toolbox.");
    expect(importedTitle("Cursor", 1)).toBe("Added to your toolbox. Restart Cursor so it reaches this server through the toolbox.");
    expect(importedTitle("Cursor", 0)).toBe("Nothing was brought in");
    expect(stillOnNote(["Files"])).toBe("Files is still switched on in Claude, so Claude keeps running it directly until you switch it off.");
    expect(stillOnNote(["Files", "Notes"])).toMatch(/^Files and Notes are still switched on/);
  });
});
