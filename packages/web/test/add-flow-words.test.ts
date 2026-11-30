import { describe, expect, it } from "vitest";
import { draftFromCatalog, loadCatalog } from "hmcp-gateway";
import type { CatalogField, DraftServer, LiveResponse, ProbeOutcome, ProbeTool } from "../ui/src/api/onboarding";
import { parseInline, pathCrumbs } from "../ui/src/kit/richText";
import {
  brokenServers,
  catalogMatch,
  draftFromUpstream,
  valuesFromUpstream,
  fillTemplate,
  groupTools,
  initialValues,
  liveOutcome,
  liveSettled,
  manualDraft,
  nextLive,
  missingRuntimes,
  nameProblem,
  runtimeChips,
  searchCatalog,
  signInSecretName,
  strangerLocalAddress,
  testProgressWords,
  testSummary,
  validateAll,
  validateField,
  worthALook
} from "../ui/src/pages/add/model";
import { APP_DOWNLOADS, appLabel, canAttach, plain, plainSkip, hasLiteralKeys, healthLine, lockedMarker, parseLocked } from "../ui/src/pages/connections/words";

/*
 * The add-a-server flow's plain logic: what counts as filled in, how the hand
 * form becomes a draft (keys to the locked file, never YAML), how Test it's
 * findings are grouped, and the words for health.
 */

const field = (f: Partial<CatalogField> & Pick<CatalogField, "id" | "kind">): CatalogField => ({ label: f.id, ...f });

const draft = (fields: CatalogField[]): DraftServer => ({
  source: { kind: "catalog", id: "x", variant: "local" },
  name: "x",
  displayName: "X",
  launch: { transport: "stdio", command: "npx" },
  fields,
  guide: [],
  requires: [],
  warnings: []
});

describe("field values", () => {
  it("starts each field empty in its own shape, or at its default", () => {
    const d = draft([
      field({ id: "key", kind: "secret" }),
      field({ id: "dirs", kind: "folders", default: ["/tmp"] }),
      field({ id: "on", kind: "toggle", default: true }),
      field({ id: "pick", kind: "choice", choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }] })
    ]);
    expect(initialValues(d)).toEqual({ key: "", dirs: ["/tmp"], on: true, pick: "a" });
  });

  it("keeps known values (a pasted key) but not ones of the wrong shape", () => {
    const d = draft([field({ id: "key", kind: "secret" }), field({ id: "dirs", kind: "folders" })]);
    expect(initialValues(d, { key: "sk-1", dirs: "/not-a-list" })).toEqual({ key: "sk-1", dirs: [] });
  });

  it("asks for required fields in words that fit the kind", () => {
    expect(validateField(field({ id: "k", kind: "secret", required: true }), "")).toBe("Paste the key here.");
    expect(validateField(field({ id: "f", kind: "folders", required: true }), [])).toBe("Choose at least one folder.");
    expect(validateField(field({ id: "t", kind: "text" }), "")).toBeNull();
  });

  it("checks addresses and the catalog's own pattern", () => {
    expect(validateField(field({ id: "u", kind: "url" }), "not a url")).toMatch(/https:\/\//);
    expect(validateField(field({ id: "u", kind: "url" }), "ftp://x")).toMatch(/https:\/\//);
    expect(validateField(field({ id: "u", kind: "url" }), "https://mcp.example.com/mcp")).toBeNull();
    const gh = field({ id: "k", kind: "secret", validate: { pattern: "^(ghp_|github_pat_)", message: "GitHub keys start with ghp_." } });
    expect(validateField(gh, "nope")).toBe("GitHub keys start with ghp_.");
    expect(validateField(gh, "ghp_abc")).toBeNull();
  });

  it("does not let a broken catalog pattern stop anyone", () => {
    expect(validateField(field({ id: "k", kind: "text", validate: { pattern: "(", message: "m" } }), "x")).toBeNull();
  });

  it("collects every problem by field id", () => {
    const d = draft([field({ id: "a", kind: "text", required: true }), field({ id: "b", kind: "text" })]);
    expect(validateAll(d, { a: "", b: "" })).toEqual({ a: "Fill this in." });
  });

  it("fills a launch template from the values", () => {
    expect(fillTemplate("https://{{fields.host}}/mcp", { host: "x.example" })).toBe("https://x.example/mcp");
  });
});

describe("names", () => {
  it("refuses names a gateway can't use, and ones already taken", () => {
    expect(nameProblem("Bad Name")).toMatch(/lower-case/);
    expect(nameProblem("github", ["github"])).toMatch(/already/);
    expect(nameProblem("github_2")).toBeNull();
  });

  it("derives a sign-in key name the locked-keys file accepts", () => {
    expect(signInSecretName("notion")).toBe("notion.signin");
    expect(signInSecretName("My Server!")).toMatch(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
  });
});

describe("the hand-written form as a draft", () => {
  it("sends key-like values to the locked keys and keeps the rest", () => {
    const { draft: d, values } = manualDraft({
      name: "weather",
      transport: "stdio",
      command: "npx",
      args: ["-y", "weather"],
      env: { WEATHER_API_KEY: "sk-123", REGION: "eu" }
    });
    expect(d.source).toEqual({ kind: "manual" });
    expect(d.launch).toEqual({ transport: "stdio", command: "npx", args: ["-y", "weather"], env: { WEATHER_API_KEY: { field: "env_weather_api_key" }, REGION: "eu" } });
    expect(d.fields).toEqual([expect.objectContaining({ id: "env_weather_api_key", kind: "secret", technical: "WEATHER_API_KEY" })]);
    expect(values).toEqual({ env_weather_api_key: "sk-123" });
    // The key's value is nowhere in the launch template.
    expect(JSON.stringify(d.launch)).not.toContain("sk-123");
  });

  it("keeps a bearer prefix outside the locked key", () => {
    const { draft: d, values } = manualDraft({ name: "r", transport: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer abc" } });
    expect(d.launch).toEqual({ transport: "http", url: "https://x.example/mcp", headers: { Authorization: { field: "header_authorization", prefix: "Bearer " } } });
    expect(values).toEqual({ header_authorization: "abc" });
  });
});

describe("catalog cards", () => {
  it("says 'Needs a little setup' for uv and Docker, and names the rest", () => {
    expect(runtimeChips(["uv"])).toEqual({ setup: ["uv"], needs: [] });
    expect(runtimeChips(["node", "docker"])).toEqual({ setup: ["docker"], needs: ["Needs Node.js"] });
    expect(runtimeChips(undefined)).toEqual({ setup: [], needs: [] });
  });
});

describe("catalog search and the machine check", () => {
  const e = (id: string, name: string, summary: string, category: "files" | "developer" = "developer") =>
    ({ id, name, summary, category, publisher: { name: "P", official: true }, homepage: "https://x", variants: [], fields: [], guide: [] }) as never;
  const list = [e("fs", "Filesystem", "Read files", "files"), e("gh", "GitHub", "Issues and pull requests"), e("git", "Git", "Local repos")];

  it("puts name matches first and filters by category", () => {
    expect(searchCatalog(list, "git").map((x: { id: string }) => x.id)).toEqual(["gh", "git"]);
    expect(searchCatalog(list, "issues").map((x: { id: string }) => x.id)).toEqual(["gh"]);
    expect(searchCatalog(list, "", "files").map((x: { id: string }) => x.id)).toEqual(["fs"]);
  });

  it("says what is missing, and tells installed-but-closed apart", () => {
    const doctor = {
      platform: "darwin",
      arch: "arm64",
      pathDirs: [],
      checks: [
        { id: "node" as const, found: true, path: "/n", version: "22" },
        { id: "uv" as const, found: false, path: null, version: null },
        { id: "docker" as const, found: true, path: "/d", version: "27", running: false }
      ]
    };
    expect(missingRuntimes(["node", "uv", "docker"], doctor)).toEqual([
      { runtime: "uv", notRunning: false },
      { runtime: "docker", notRunning: true }
    ]);
    expect(missingRuntimes(["uv"], null)).toEqual([]);
  });
});

describe("Test it", () => {
  const tool = (name: string, verdict: ProbeTool["verdict"], withheld?: string): ProbeTool => ({
    name,
    exposedName: `x__${name}`,
    description: "",
    effect: "read",
    verdict,
    ...(withheld ? { withheld } : {})
  });
  const outcome: ProbeOutcome = {
    ok: true,
    tools: [tool("a", "run"), tool("b", "run"), tool("c", "ask"), tool("d", "blocked"), tool("e", "ask", "hidden instructions")],
    resources: 1,
    prompts: 0,
    findings: [
      { severity: "low", message: "minor" },
      { severity: "high", message: "major", tool: "e" }
    ],
    elapsedMs: 10
  };

  it("groups tools by what happens to them, withheld ones apart", () => {
    const g = groupTools(outcome);
    expect(g.run.map((t) => t.name)).toEqual(["a", "b"]);
    expect(g.ask.map((t) => t.name)).toEqual(["c"]);
    expect(g.blocked.map((t) => t.name)).toEqual(["d"]);
    expect(g.withheld.map((t) => t.name)).toEqual(["e"]);
    expect(g.offered).toBe(4);
  });

  it("shows high findings first in amber, low ones folded into one quiet line, then withheld tools", () => {
    const look = worthALook(outcome);
    expect(look.lines.map((l) => [l.tone, l.text])).toEqual([
      ["warn", "major"],
      ["neutral", "Won't be offered: hidden instructions"]
    ]);
    expect(look.quiet?.text).toBe("1 small note about how this server describes its tools. Nothing to do now.");
    expect(look.quiet?.details).toEqual([{ text: "minor" }]);
  });

  it("folds the Filesystem server's many free-form inputs into one quiet line", () => {
    // What the recommended Filesystem server really produced: 29 HMCP006 lines
    // across 14 tools, which read as 29 warnings before.
    const tools = ["read_file", "read_multiple_files", "write_file", "edit_file", "create_directory", "list_directory", "directory_tree", "move_file", "search_files", "get_file_info", "list_allowed_directories", "read_text_file", "read_media_file", "list_directory_with_sizes"];
    const findings: ProbeOutcome["findings"] = [];
    for (let i = 0; i < 29; i++) {
      const t = tools[i % tools.length]!;
      findings.push({
        severity: "medium",
        message: `Overly permissive input schema. filesystem.${t}.inputSchema.path is an unbounded string, so a single argument can carry an arbitrarily large payload.`,
        tool: t
      });
    }
    findings.push({ severity: "high", message: "Prompt injection in tool text. Text in the description of edit_file tells the agent to ignore earlier instructions.", tool: "edit_file" });
    const look = worthALook({ ...outcome, tools: [], findings });
    expect(look.lines).toEqual([
      {
        tone: "warn",
        text: "This tool's description contains text that tries to give your AI orders.",
        tool: "edit_file",
        technical: "HMCP005 · Prompt injection in tool text. Text in the description of edit_file tells the agent to ignore earlier instructions."
      }
    ]);
    expect(look.quiet?.text).toBe("Nothing here needs you. (14 tools accept text of any length, which is normal.)");
    expect(look.quiet?.details).toHaveLength(29);
    expect(look.quiet?.details[0]).toEqual({ tool: "read_file", text: expect.stringContaining("HMCP006 · Overly permissive input schema.") });
  });

  it("has nothing to say when there are no findings", () => {
    expect(worthALook({ ...outcome, tools: [], findings: [] })).toEqual({ lines: [], quiet: null });
  });

  it("sums up in one line", () => {
    expect(testSummary(outcome)).toBe("It offers 4 tools your AI can use.");
  });

  it("changes its words as the seconds pass", () => {
    expect(testProgressWords(0, "stdio")).toBe("Starting the server…");
    expect(testProgressWords(4, "stdio")).toBe("Asking what it can do…");
    expect(testProgressWords(0, "http")).toBe("Reaching the server…");
  });
});

describe("after saving", () => {
  const live = (state: "connecting" | "connected" | "failed", extra = {}): LiveResponse => ({
    running: true,
    applied: true,
    processes: [],
    upstreams: [{ name: "gh", state, since: "", attempts: 0, tool_count: 12, ...extra }]
  });

  it("reads one server's outcome from the live answer", () => {
    expect(liveOutcome(live("connected"), "gh")).toEqual({ kind: "live", tools: 12 });
    expect(liveOutcome(live("connecting"), "gh")).toEqual({ kind: "waiting" });
    expect(liveOutcome(live("failed", { problem: { code: "timeout", message: "t" } }), "gh")).toEqual({ kind: "problem", problem: { code: "timeout", message: "t" } });
    expect(liveOutcome(null, "gh")).toEqual({ kind: "waiting" });
  });

  it("stops watching once settled or after 15 seconds", () => {
    expect(liveSettled({ kind: "waiting" }, 1000)).toBe(false);
    expect(liveSettled({ kind: "waiting" }, 15_000)).toBe(true);
    expect(liveSettled({ kind: "live", tools: 1 }, 0)).toBe(true);
  });

  /*
   * UT5/R3: a save the running toolbox can't take until a restart says so,
   * and why, at once -- not "Turning on…" for 15 seconds first.
   */
  const refusedLive = (refusal: string | null): LiveResponse => ({
    running: true,
    applied: false,
    processes: [{ pid: 1, config_digest: "old", applied_at: "", refusal, heartbeat_at: "" }],
    upstreams: [{ name: "other", state: "connected", since: "", attempts: 0, tool_count: 1 }]
  });
  const REFUSED =
    "gateway.yaml changed connect_timeout_ms, which a running gateway cannot pick up. Nothing in that change was applied, including any change to the servers. Restart the AI app to apply it.";

  it("says why a restart is needed, in plain words, from what the running toolbox reported", () => {
    const o = liveOutcome(refusedLive(REFUSED), "gh");
    expect(o.kind).toBe("needs-restart");
    expect(o.kind === "needs-restart" && o.why).toMatch(/connect_timeout_ms/);
    expect(o.kind === "needs-restart" && o.why).toMatch(/Quit the app completely and open it again/);
    expect(o.kind === "needs-restart" && o.why).not.toMatch(/gateway\.yaml/);
  });

  it("settles a save that needs a restart on the first answer, with the reason", () => {
    const first = nextLive(refusedLive(REFUSED), "gh", "needs-restart", 0);
    expect(first.settled).toBe(true);
    expect(first.live.kind).toBe("needs-restart");
    expect(first.live.kind === "needs-restart" && first.live.why).toMatch(/connect_timeout_ms/);
    // No reason reported yet: still a restart, said at once, without one.
    const bare = nextLive({ running: false, applied: false, processes: [], upstreams: [] }, "gh", "needs-restart", 0);
    expect(bare).toEqual({ live: { kind: "needs-restart" }, settled: true });
    // A server that came on after all (the toolbox took the server part live) says so.
    const on = nextLive(live("connected"), "gh", "needs-restart", 0);
    expect(on).toEqual({ live: { kind: "live", tools: 12 }, settled: true });
    // Anything else polls as before.
    expect(nextLive(live("connecting"), "gh", "pending", 1000)).toEqual({ live: { kind: "waiting" }, settled: false });
  });

  it("orders broken servers failing first", () => {
    const ups = [
      { name: "a", state: "needs-sign-in" as const, since: "", attempts: 0, tool_count: 0 },
      { name: "b", state: "connected" as const, since: "", attempts: 0, tool_count: 0 },
      { name: "c", state: "failed" as const, since: "", attempts: 0, tool_count: 0 }
    ];
    expect(brokenServers(ups).map((u) => u.name)).toEqual(["c", "a"]);
  });
});

describe("connect wizard words", () => {
  it("says toolbox and keys, not gateway and secrets", () => {
    expect(plain("re-run with --copy-env")).toBe("turn on “Copy keys into the toolbox's settings file” under More options");
    expect(plain("/home/me/x already has gateway.yaml")).toBe("/home/me/x already has the toolbox's settings file");
    expect(plainSkip("entry is the gateway itself", "").reason).toBe("This entry is your toolbox itself.");
    expect(plainSkip("listens on 127.0.0.1", "").reason).not.toMatch(/gateway/);
  });
});

describe("no AI app found", () => {
  it("offers the official download pages", () => {
    expect(APP_DOWNLOADS).toEqual([
      { label: "Claude Desktop", url: "https://claude.ai/download" },
      { label: "Cursor", url: "https://cursor.com/downloads" },
      { label: "VS Code", url: "https://code.visualstudio.com/download" }
    ]);
  });
});

describe("health and app words", () => {
  it("says how many servers work and which to fix first", () => {
    expect(
      healthLine(
        [
          { name: "files", state: "connected" },
          { name: "git", state: "connected" },
          { name: "memory", state: "connected" },
          { name: "github", state: "failed" }
        ],
        true
      )
    ).toEqual({ text: "3 of 4 servers working", fix: "GitHub", tone: "bad" });
    expect(healthLine([{ name: "a", state: "connected" }, { name: "b", state: "connected" }], true)).toEqual({ text: "All 2 servers working", fix: null, tone: "ok" });
    expect(healthLine([{ name: "a", state: "connected" }], false)).toBeNull();
  });

  it("names every app, including scopes added later", () => {
    expect(appLabel("claude-desktop")).toBe("Claude Desktop");
    expect(appLabel("vscode-user")).toBe("VS Code");
    expect(appLabel("windsurf")).toBe("Windsurf");
    expect(appLabel("copilot-cli")).toBe("GitHub Copilot CLI");
    expect(appLabel("antigravity-project")).toBe("Antigravity CLI");
    expect(appLabel("devin")).toBe("Devin Desktop");
    expect(appLabel("junie-project")).toBe("Junie");
    expect(appLabel("roo-project")).toBe("Roo Code");
    expect(appLabel("codex")).toBe("Codex and the ChatGPT desktop app");
    expect(appLabel("codex-project")).toBe("Codex");
    expect(appLabel("something-new")).toBe("your AI app");
  });

  it("decides one-click connect from the new flag, or the old shape", () => {
    expect(canAttach({ exists: false, error: null, canAttach: true })).toBe(true);
    expect(canAttach({ exists: true, error: null, canAttach: false })).toBe(false);
    expect(canAttach({ exists: true, error: null })).toBe(true);
    expect(canAttach({ exists: false, error: null, installed: true })).toBe(true);
    expect(canAttach({ exists: true, error: "broken", canAttach: true })).toBe(false);
  });

  it("spots keys written out in a gateway file, not locked-key references", () => {
    expect(hasLiteralKeys({ env: { GITHUB_TOKEN: "[kept secret]" } })).toBe(true);
    expect(hasLiteralKeys({ env: { GITHUB_TOKEN: { secret: "github.token" } } })).toBe(false);
    expect(hasLiteralKeys({ env: { REGION: "eu" } })).toBe(false);
    expect(hasLiteralKeys({ headers: { Authorization: "Bearer x" } })).toBe(true);
  });

  it("round-trips a locked-key reference through the form", () => {
    const m = lockedMarker({ secret: "github.token", prefix: "Bearer " });
    expect(parseLocked(m)).toEqual({ secret: "github.token", prefix: "Bearer " });
    expect(parseLocked("plain value")).toBeNull();
  });
});

describe("guide text", () => {
  it("splits **bold** and `code` and leaves anything else as text", () => {
    expect(parseInline("Click **Test it**, then run `npx x`. <b>no</b>")).toEqual([
      { kind: "text", text: "Click " },
      { kind: "bold", text: "Test it" },
      { kind: "text", text: ", then run " },
      { kind: "code", text: "npx x" },
      { kind: "text", text: ". <b>no</b>" }
    ]);
  });

  it("turns a folder path into breadcrumbs on either kind of computer", () => {
    expect(pathCrumbs("/Users/me")).toEqual([
      { label: "/", path: "/" },
      { label: "Users", path: "/Users" },
      { label: "me", path: "/Users/me" }
    ]);
    expect(pathCrumbs("C:\\Users\\me").map((c) => c.path)).toEqual(["C:\\", "C:\\Users", "C:\\Users\\me"]);
  });
});

describe("what counts as a key by its name", () => {
  it("takes PAT only as a word of its own", async () => {
    const { SECRET_NAME_RE } = await import("../ui/src/pages/add/model");
    for (const key of ["GITHUB_PAT", "PAT", "PAT_VALUE", "API_KEY", "SLACK_BOT_TOKEN", "DB_PASSWORD"]) {
      expect(SECRET_NAME_RE.test(key), key).toBe(true);
    }
    for (const plain of ["MEMORY_FILE_PATH", "PATH", "DATA_PATH", "PATTERN", "COMPATIBILITY"]) {
      expect(SECRET_NAME_RE.test(plain), plain).toBe(false);
    }
  });
});

describe("switching a server to sign-in after Test it", () => {
  it("drops the key header and a field that only fed it, keeps the rest", async () => {
    const { withSignIn } = await import("../ui/src/pages/add/model");
    const draft = {
      source: { kind: "registry", name: "io.example/notes" },
      name: "notes",
      displayName: "Notes",
      launch: {
        transport: "http",
        url: "https://{{fields.region}}.notes.example/mcp",
        headers: { Authorization: { field: "token", prefix: "Bearer " }, "X-Team": "{{fields.team}}" }
      },
      fields: [
        { id: "region", kind: "text", label: "Region", required: true },
        { id: "token", kind: "secret", label: "Key", required: true },
        { id: "team", kind: "text", label: "Team" }
      ],
      guide: [],
      requires: [],
      warnings: []
    } as unknown as DraftServer;
    const out = withSignIn(draft);
    expect(out.launch).toMatchObject({ transport: "http", oauth: true, headers: { "X-Team": "{{fields.team}}" } });
    expect(Object.keys((out.launch as { headers: object }).headers)).not.toContain("Authorization");
    expect(out.fields.map((f) => f.id)).toEqual(["region", "team"]);
  });
});

describe("a stranger's server on a local address (R2 P2)", () => {
  const d = (url: string, kind: "registry" | "paste" | "catalog"): DraftServer => ({
    source: kind === "registry" ? { kind, name: "x/y" } : kind === "catalog" ? { kind, id: "figma", variant: "desktop" } : { kind },
    name: "x",
    displayName: "x",
    launch: { transport: "http", url },
    fields: [],
    guide: [],
    requires: [],
    warnings: []
  });
  it("asks for the person's say-so for this computer and the local network, from the public list or a paste", () => {
    expect(strangerLocalAddress(d("http://127.0.0.1:1/mcp", "registry"), {})).toBe("loopback");
    expect(strangerLocalAddress(d("http://localhost/mcp", "paste"), {})).toBe("loopback");
    expect(strangerLocalAddress(d("http://192.168.1.1/mcp", "paste"), {})).toBe("private");
    expect(strangerLocalAddress(d("http://10.2.3.4/mcp", "registry"), {})).toBe("private");
    expect(strangerLocalAddress(d("https://mcp.example.com/mcp", "registry"), {})).toBeNull();
    // Our own catalog's Figma desktop entry is vetted.
    expect(strangerLocalAddress(d("http://127.0.0.1:3845/mcp", "catalog"), {})).toBeNull();
  });
});

describe("a running toolbox that refused the change (R3 P1)", () => {
  it("says restart, rather than waiting for ever", () => {
    const live = {
      upstreams: [{ name: "fs", state: "connected", since: "", attempts: 0, tool_count: 3 }],
      processes: [{ pid: 1, config_digest: "old", applied_at: "", heartbeat_at: "", refusal: "gateway.yaml changed connect_timeout_ms, which a running gateway cannot pick up." }],
      applied: false,
      running: true
    } as unknown as LiveResponse;
    expect(liveOutcome(live, "seq")).toMatchObject({ kind: "needs-restart", why: expect.stringMatching(/connect_timeout_ms/) });
    expect(liveSettled({ kind: "needs-restart" }, 0)).toBe(true);
    expect(liveOutcome({ ...live, processes: [{ ...live.processes[0]!, refusal: null }] } as unknown as LiveResponse, "seq")).toEqual({ kind: "waiting" });
  });
});

describe("setting a saved server up again (UT3 P1: Choose the folder again)", () => {
  const entries = loadCatalog() as unknown as Parameters<typeof catalogMatch>[1];
  const fs = { name: "filesystem", transport: "stdio" as const, command: "/opt/homebrew/bin/npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/gone", "/Users/me/kept"] };

  it("finds the catalog entry it came from, so its folder rules follow the new folder", () => {
    const m = catalogMatch(fs, entries);
    expect(m?.entry.id).toBe("filesystem");
    const draft = draftFromCatalog(loadCatalog().find((e) => e.id === "filesystem")!, m!.variant) as unknown as DraftServer;
    expect(valuesFromUpstream(draft, fs, "/Users/me/gone")).toEqual({ folders: ["/Users/me/kept"] });
  });

  it("keeps a catalog server's saved key chosen by name", () => {
    const brave = { name: "brave_search", transport: "stdio" as const, command: "npx", args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"], env: { BRAVE_API_KEY: { secret: "brave_search.api_key" } } };
    const m = catalogMatch(brave, entries);
    expect(m?.entry.id).toBe("brave-search");
    const draft = draftFromCatalog(loadCatalog().find((e) => e.id === "brave-search")!, m!.variant) as unknown as DraftServer;
    expect(valuesFromUpstream(draft, brave)).toMatchObject({ "__saved.api_key": "brave_search.api_key" });
  });

  it("turns a pasted server's folder arguments into one folder choice and keeps its keys chosen", () => {
    const up = { name: "files", transport: "stdio" as const, command: "node", args: ["/srv/server.js", "/data/gone", "--flag"], env: { TOKEN: { secret: "files.token" }, MODE: "[kept secret]" } };
    const { draft, values } = draftFromUpstream(up, "/data/gone");
    expect(draft.launch).toMatchObject({ args: ["/srv/server.js", "{{...fields.folders}}", "--flag"], env: { TOKEN: { field: "key_token" }, MODE: "[kept secret]" } });
    expect(draft.fields.map((f) => f.kind).sort()).toEqual(["folders", "secret"]);
    expect(values).toEqual({ folders: [], "__saved.key_token": "files.token" });
    // The saved key counts as filled in.
    expect(validateAll(draft, { ...values, folders: ["/new"] })).toEqual({});
    expect(catalogMatch(up, entries)).toBeNull();
  });
});

describe("catalog search finds servers by the names people know (UT3 P2)", () => {
  const entries = loadCatalog() as unknown as Parameters<typeof searchCatalog>[0];
  it.each([
    ["sequential", "sequential-thinking"],
    ["sequential thinking", "sequential-thinking"],
    ["filesystem", "filesystem"],
    ["server-filesystem", "filesystem"],
    ["playwright", "playwright"],
    ["browser", "playwright"]
  ])("%s finds %s", (q, id) => {
    expect(searchCatalog(entries, q)[0]?.id).toBe(id);
  });
});

describe("problem words for what really happened (UT2/UT6/R3)", () => {
  it("names the program that is missing, and offers to check the spelling, not a second Back to settings (UT6 N2)", async () => {
    const { problemWords } = await import("../ui/src/copy-onboarding");
    const w = problemWords({ code: "command-not-found", detail: { command: "/usr/bin/hmcp-ut6-no-such-program" } });
    expect(w.title).toBe("“hmcp-ut6-no-such-program” isn't on this computer");
    expect(w.explain).toMatch(/\*\*hmcp-ut6-no-such-program\*\*/);
    expect(w.fix).toEqual({ label: "Check the spelling", action: "check-address" });
    expect(problemWords({ code: "command-not-found", detail: { command: "npx", runtime: "npx" } }).fix?.action).toBe("install-runtime");
  });
  it("a first sign-in is not called 'ended'", async () => {
    const { problemWords } = await import("../ui/src/copy-onboarding");
    const first = problemWords({ code: "needs-sign-in", detail: {}, message: 'sign-in for "notion.signin" needs to be done again: there is no sign-in saved under this name' });
    expect(first.title).toBe("This service asks you to sign in");
    expect(first.explain).not.toMatch(/ended/);
    expect(problemWords({ code: "needs-sign-in", detail: {} }, { firstSignIn: true }).fix?.label).toBe("Sign in");
    expect(problemWords({ code: "needs-sign-in", detail: {} }).title).toBe("Sign in again");
  });
  it("Figma's desktop app not open is said as that, not as a mistyped address", async () => {
    const { problemWords } = await import("../ui/src/copy-onboarding");
    const w = problemWords({ code: "network", detail: { host: "127.0.0.1:3845" } }, { desktopApp: "Figma" });
    expect(w.title).toBe("Figma isn't open");
    expect(w.explain).not.toMatch(/mistyped/);
    expect(problemWords({ code: "network", detail: { host: "127.0.0.1:9" } }).explain).toMatch(/on this computer/);
  });
  it("a folder fix on a server with no folder field goes back to settings", async () => {
    const { problemWords } = await import("../ui/src/copy-onboarding");
    expect(problemWords({ code: "folder-missing", detail: { path: "/x" } }, { hasFolderField: false }).fix?.label).toBe("Change its settings");
  });
});

describe("right after a fix is saved (UT3)", () => {
  it("waits past a failure recorded before the save, instead of showing the old folder's error", () => {
    const savedAt = Date.parse("2026-11-27T10:00:05Z");
    const before: LiveResponse = {
      running: true,
      applied: true,
      processes: [],
      upstreams: [{ name: "fs", state: "failed", since: "2026-11-27T10:00:00Z", attempts: 3, tool_count: 0, problem: { code: "folder-missing", message: "gone" } }]
    };
    expect(liveOutcome(before, "fs", savedAt)).toEqual({ kind: "waiting" });
    // A failure after the save is the real answer.
    const after = { ...before, upstreams: [{ ...before.upstreams[0]!, since: "2026-11-27T10:00:07Z" }] };
    expect(liveOutcome(after, "fs", savedAt).kind).toBe("problem");
  });

  it("doesn't call a toolbox that still carries server changes 'needs a restart'", () => {
    const carrying: LiveResponse = {
      running: true,
      applied: false,
      processes: [{ pid: 1, config_digest: "x", applied_at: "", refusal: "gateway.yaml changed connect_timeout_ms, which a running gateway cannot pick up. That setting waits for a restart of the AI app. Server changes are still applied straight away.", heartbeat_at: "" } as never],
      upstreams: []
    };
    expect(liveOutcome(carrying, "seq")).toEqual({ kind: "waiting" });
  });
});
