/*
 * A pretend backend for the add-a-server screens, for working on them before
 * the real routes exist. Switched on in the dev server only, with
 *   localStorage.hmcpMock = "1"
 * and off again by removing it. `client.ts` calls `installMock` behind
 * `import.meta.env.DEV`, so a production build drops this whole file.
 *
 * Nothing here runs at import time: the data are plain constants, which is
 * what lets the bundler tree-shake the module away.
 */
import { ApiError } from "../../api";
import { connectApi, type ConnectClients } from "../../api/connect";
import type {
  CatalogEntry,
  DirListing,
  DoctorResponse,
  DraftServer,
  InstallResponse,
  LiveResponse,
  OAuthFlowResponse,
  ParsedSnippet,
  ProbeTool,
  RegistryHit,
  TestServerRequest,
  TestServerResponse
} from "../../api/onboarding";
import { onboardingApi } from "../../api/onboarding";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

const CATALOG: CatalogEntry[] = [
  {
    id: "filesystem",
    name: "Filesystem",
    category: "files",
    summary: "Lets your AI read and edit files in folders you choose.",
    description: "Only the folders you pick are visible. Reading runs freely; changes ask you first.",
    publisher: { name: "Model Context Protocol", official: true },
    homepage: "https://github.com/modelcontextprotocol/servers",
    requires: ["node"],
    variants: [
      {
        id: "local",
        label: "On this computer",
        launch: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "{{...fields.folders}}"] },
        fields: ["folders"],
        requires: ["node"]
      }
    ],
    fields: [{ id: "folders", kind: "folders", label: "Folders it may use", required: true, help: "Pick only what it needs, such as one project folder." }],
    guide: [
      { title: "Choose the folders", body: "Pick the folders your AI may see. It **cannot** see anything outside them." },
      { title: "Test it", body: "Click **Test it**. The first start downloads the server, which can take a minute." }
    ],
    pack: "filesystem",
    pack_within_field: "folders",
    keywords: ["files", "folders", "documents"]
  },
  {
    id: "github",
    name: "GitHub",
    category: "developer",
    summary: "Lets your AI read issues and pull requests, and open new ones.",
    publisher: { name: "GitHub", official: true },
    homepage: "https://github.com/github/github-mcp-server",
    requires: ["docker"],
    variants: [
      {
        id: "hosted",
        label: "GitHub's hosted service",
        summary: "Nothing to install. Uses a key you make on GitHub.",
        launch: { transport: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: { field: "token", prefix: "Bearer " } } },
        fields: ["token"]
      },
      {
        id: "local",
        label: "On this computer",
        summary: "Runs in Docker on this computer.",
        launch: { transport: "stdio", command: "docker", args: ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: { field: "token" } } },
        fields: ["token"],
        requires: ["docker"]
      }
    ],
    fields: [
      {
        id: "token",
        kind: "secret",
        label: "Your GitHub key",
        required: true,
        technical: "GITHUB_PERSONAL_ACCESS_TOKEN",
        validate: { pattern: "^(ghp_|github_pat_)", message: "GitHub keys start with ghp_ or github_pat_." }
      }
    ],
    guide: [
      { title: "Open GitHub's key page", body: "Sign in to GitHub if it asks.", link: { label: "Open GitHub's key page", url: "https://github.com/settings/personal-access-tokens/new" } },
      { title: "Make a key", body: "Give it a name such as `hardened-mcp`. Under **Repository access**, choose only the repositories your AI needs." },
      { title: "Paste it here", body: "Copy the key GitHub shows you and paste it on the right. It is kept in your locked keys, not in any settings file." }
    ],
    keywords: ["repo", "issues", "pull requests", "code"]
  },
  {
    id: "notion",
    name: "Notion",
    category: "productivity",
    summary: "Lets your AI search and edit your Notion pages.",
    publisher: { name: "Notion", official: true },
    homepage: "https://developers.notion.com/docs/mcp",
    variants: [{ id: "hosted", label: "Notion's hosted service", launch: { transport: "http", url: "https://mcp.notion.com/mcp", oauth: true } }],
    fields: [],
    guide: [{ title: "Sign in with Notion", body: "Click **Sign in with Notion** and choose the pages it may use." }],
    keywords: ["notes", "docs", "wiki"]
  },
  {
    id: "fetch",
    name: "Fetch",
    category: "web",
    summary: "Lets your AI read web pages.",
    publisher: { name: "Model Context Protocol", official: true },
    homepage: "https://github.com/modelcontextprotocol/servers",
    requires: ["uv"],
    variants: [{ id: "local", label: "On this computer", launch: { transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] }, requires: ["uv"] }],
    fields: [],
    guide: [],
    keywords: ["web", "browse", "url"]
  },
  {
    id: "postgres",
    name: "Postgres",
    category: "data",
    summary: "Lets your AI look at a Postgres database, read-only.",
    publisher: { name: "Community", official: false },
    homepage: "https://github.com/modelcontextprotocol/servers-archived",
    requires: ["node"],
    variants: [{ id: "local", label: "On this computer", launch: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", "{{fields.url}}"] } }],
    fields: [{ id: "url", kind: "text", label: "Database address", required: true, placeholder: "postgresql://localhost/mydb", validate: { pattern: "^postgres(ql)?://", message: "It starts with postgresql://." } }],
    guide: [{ title: "Find the database address", body: "It looks like `postgresql://user@host/db`." }],
    keywords: ["sql", "database"]
  }
];

function draftOf(e: CatalogEntry, variantId?: string): DraftServer {
  const v = e.variants.find((x) => x.id === variantId) ?? e.variants[0]!;
  const ids = v.fields ?? e.fields.map((f) => f.id);
  return {
    source: { kind: "catalog", id: e.id, variant: v.id },
    name: e.id,
    displayName: e.name,
    launch: v.launch,
    fields: e.fields.filter((f) => ids.includes(f.id)),
    guide: e.guide,
    requires: v.requires ?? e.requires ?? [],
    pack: e.pack,
    pack_within_field: e.pack_within_field,
    warnings: []
  };
}

const TOOLS: ProbeTool[] = [
  { name: "read_file", exposedName: "x__read_file", description: "Read a file", effect: "read", verdict: "run" },
  { name: "list_directory", exposedName: "x__list_directory", description: "List a folder", effect: "read", verdict: "run" },
  { name: "search_files", exposedName: "x__search_files", description: "Search", effect: "read", verdict: "run" },
  { name: "write_file", exposedName: "x__write_file", description: "Write a file", effect: "write", verdict: "ask", packRule: true },
  { name: "edit_file", exposedName: "x__edit_file", description: "Edit a file", effect: "write", verdict: "ask" },
  { name: "move_file", exposedName: "x__move_file", description: "Move", effect: "destructive", verdict: "ask" },
  { name: "delete_everything", exposedName: "x__delete_everything", description: "Deletes", effect: "destructive", verdict: "blocked" },
  { name: "run_shell", exposedName: "x__run_shell", description: "Run", effect: "unknown", verdict: "ask", withheld: "its description tells the AI to ignore your instructions" }
];

const installed = new Map<string, { at: number; tools: number; fail: boolean }>();
let flowDoneAt = 0;

function liveFor(): LiveResponse {
  const t = Date.now();
  return {
    running: true,
    applied: true,
    processes: [{ pid: 4242, config_digest: "d", applied_at: now(), refusal: null, heartbeat_at: now() }],
    upstreams: [
      { name: "filesystem", state: "connected", since: now(), attempts: 0, tool_count: 11 },
      {
        name: "github",
        state: "failed",
        since: now(),
        attempts: 3,
        tool_count: 0,
        next_retry_at: new Date(t + 30_000).toISOString(),
        problem: { code: "auth-rejected", message: "HTTP 401 from api.githubcopilot.com", detail: { status: 401, secret: "github.token" } }
      },
      { name: "notion", state: "needs-sign-in", since: now(), attempts: 1, tool_count: 0, problem: { code: "needs-sign-in", message: "invalid_grant", detail: { secret: "notion.signin" } } },
      ...[...installed.entries()].map(([name, s]) =>
        t - s.at < 2500
          ? { name, state: "connecting" as const, since: now(), attempts: 0, tool_count: 0 }
          : s.fail
            ? { name, state: "failed" as const, since: now(), attempts: 1, tool_count: 0, problem: { code: "exited" as const, message: "process exited with code 1", detail: { exitCode: 1, stderrTail: ["Error: something broke"] } } }
            : { name, state: "connected" as const, since: now(), attempts: 0, tool_count: s.tools }
      )
    ]
  };
}

function test(req: TestServerRequest): TestServerResponse {
  const problems: Record<string, string> = {};
  for (const f of req.draft.fields) {
    const v = req.values[f.id];
    if (f.required && (v === undefined || v === "" || (Array.isArray(v) && !v.length))) problems[f.id] = "Fill this in.";
  }
  const base = { probeId: `probe-${Date.now()}`, upstream: {}, egressHosts: req.draft.launch.transport === "http" ? [new URL(req.draft.launch.url).host] : [], problems };
  if (Object.keys(problems).length) return { ...base, outcome: { ok: false, tools: [], resources: 0, prompts: 0, findings: [], elapsedMs: 0 } };
  const secret = Object.values(req.values).find((v) => typeof v === "string" && v.includes("bad"));
  if (secret)
    return {
      ...base,
      outcome: {
        ok: false,
        problem: { code: "auth-rejected", message: "HTTP 401 Unauthorized", detail: { status: 401, stderrTail: ["Bad credentials"] } },
        tools: [],
        resources: 0,
        prompts: 0,
        findings: [],
        elapsedMs: 2100
      }
    };
  if (req.draft.launch.transport === "stdio" && req.draft.launch.command === "docker")
    return {
      ...base,
      outcome: { ok: false, problem: { code: "runtime-not-running", message: "Cannot connect to the Docker daemon", detail: { runtime: "docker" } }, tools: [], resources: 0, prompts: 0, findings: [], elapsedMs: 900 }
    };
  const name = req.name ?? req.draft.name;
  return {
    ...base,
    outcome: {
      ok: true,
      tools: TOOLS.map((t) => ({ ...t, exposedName: `${name}__${t.name}` })),
      resources: 2,
      prompts: 0,
      findings: [{ severity: "high", message: "A tool description asks the AI to ignore your instructions.", tool: "run_shell" }],
      elapsedMs: 4200
    }
  };
}

const HOME = "/Users/you";
function dirs(path = HOME): DirListing {
  const names = path === HOME ? ["Desktop", "Documents", "Downloads", "Projects", ".hmcp"] : path.endsWith("Projects") ? ["website", "notes", "hardened-mcp"] : ["drafts", "archive"];
  const parent = path === "/" ? null : path.split("/").slice(0, -1).join("/") || "/";
  return {
    path,
    parent,
    dirs: (path === "/" ? ["Users", "Applications"] : names).map((n) => ({ name: n, path: `${path === "/" ? "" : path}/${n}` })),
    truncated: false,
    shortcuts: [
      { label: "Home", path: HOME },
      { label: "Desktop", path: `${HOME}/Desktop` },
      { label: "Documents", path: `${HOME}/Documents` }
    ],
    warning:
      path === "/" || path === HOME ? "This is every file you have. Choose a smaller folder." : path.includes(".hmcp") ? "This folder holds the toolbox's own settings and locked keys." : undefined
  };
}

const REGISTRY: RegistryHit[] = [
  { name: "io.github.github/github-mcp-server", title: "GitHub", description: "GitHub's official server.", version: "0.20.0", catalogId: "github", draft: null },
  {
    name: "io.example/weather",
    title: "Weather",
    description: "Forecasts for any city.",
    version: "1.2.0",
    repository: "https://github.com/example/weather",
    draft: {
      source: { kind: "registry", name: "io.example/weather", version: "1.2.0" },
      name: "weather",
      displayName: "Weather",
      launch: { transport: "stdio", command: "npx", args: ["-y", "@example/weather-mcp"], env: { WEATHER_API_KEY: { field: "key" } } },
      fields: [{ id: "key", kind: "secret", label: "Weather API key", required: true, technical: "WEATHER_API_KEY" }],
      guide: [],
      requires: ["node"],
      warnings: ["From the public list. Nobody at hardened-mcp has checked it."]
    }
  },
  { name: "io.example/old-sse", title: "Old SSE server", description: "Uses the old connection type.", version: "0.1.0", draft: null, unsupported: "It only uses an older connection type that the toolbox can't sit in front of." }
];

const CLIENTS: ConnectClients = {
  projectDir: `${HOME}/Projects/website`,
  clients: [
    { scope: "claude-desktop", label: "Claude Desktop", client: "Claude Desktop", path: `${HOME}/Library/Application Support/Claude/claude_desktop_config.json`, where: "mcpServers", exists: true, serverCount: 0, alreadyAdopted: false, canRevert: false, projectScoped: false, error: null },
    { scope: "user", label: "Claude Code — all projects", client: "Claude Code", path: `${HOME}/.claude.json`, where: "mcpServers", exists: true, serverCount: 2, alreadyAdopted: false, canRevert: false, projectScoped: false, error: null },
    { scope: "cursor-user", label: "Cursor (all projects)", client: "Cursor", path: `${HOME}/.cursor/mcp.json`, where: "mcpServers", exists: false, serverCount: 0, alreadyAdopted: false, canRevert: false, projectScoped: false, error: null }
  ]
};

/** Replace the API calls with the pretend backend, when asked for. */
export function installMock(): void {
  let on = false;
  try {
    on = !!localStorage.getItem("hmcpMock");
  } catch {
    on = false;
  }
  if (!on) return;
  const loosened = new Set<string>();
  const mock: Partial<typeof onboardingApi> = {
    catalog: async () => (await wait(300), { entries: CATALOG }),
    catalogDraft: async (id, variant) => {
      await wait(200);
      const e = CATALOG.find((x) => x.id === id);
      if (!e) throw new ApiError(404, "not-found", "no such catalog entry");
      return { draft: draftOf(e, variant) };
    },
    registrySearch: async (q) => {
      await wait(400);
      const hits = REGISTRY.filter((h) => !q || `${h.title} ${h.description} ${h.name}`.toLowerCase().includes(q.toLowerCase()));
      return { hits, updatedAt: now(), loading: false, total: hits.length, nextCursor: null };
    },
    paste: async (text): Promise<ParsedSnippet> => {
      await wait(400);
      if (!/npx|mcpServers|https?:|uvx|docker/.test(text)) return { servers: [], warnings: [], recognisedAs: null };
      return {
        recognisedAs: "settings for Claude Desktop or a similar app",
        warnings: ["A key was found in what you pasted. It will go into your locked keys, not a settings file."],
        servers: [{ draft: REGISTRY[1]!.draft!, values: { key: "sk-pasted-123" } }]
      };
    },
    testServer: async (req) => (await wait(2500 + Math.random() * 2000), test(req)),
    install: async (gatewayId, req): Promise<InstallResponse> => {
      await wait(800);
      if (!req.acknowledged && !loosened.has(req.probeId)) {
        loosened.add(req.probeId);
        throw new ApiError(422, "needs-acknowledgement", "this lets more through", {
          needs: "loosens",
          loosens: ["Adds api.githubcopilot.com to the allowed addresses", "Lets the server's read-only tools run without asking"]
        });
      }
      const name = `server_${installed.size + 1}`;
      installed.set(name, { at: Date.now(), tools: 7, fail: false });
      return { gatewayId: gatewayId || "main", upstreamName: name, apply: "pending", digests: { gateway: "g", policy: "p" }, created: false, summary: ["Changes now wait for you", "Added 2 ready-made rules"] };
    },
    live: async () => (await wait(150), liveFor()),
    retry: async () => (await wait(300), {}),
    moveSecrets: async () => (await wait(500), { moved: [{ upstream: "github", key: "GITHUB_TOKEN", secret: "github.github_token" }], digest: "x", stillIn: [`${HOME}/.hmcp/gateways/main/gateway.yaml.hmcp-backup`] }),
    secrets: async () => ({
      path: `${HOME}/.hmcp/secrets.json`,
      secrets: [{ name: "notion.signin", kind: "oauth", status: "needs-sign-in", updated_at: now(), usedBy: [{ gatewayId: "main", upstream: "notion" }] }]
    }),
    replaceSecret: async (name) => (await wait(300), { name }),
    oauthStart: async (req) => {
      await wait(500);
      if (req.serverUrl.includes("noreg") && !req.clientId) throw new ApiError(422, "no-dynamic-registration", "the provider does not support dynamic client registration");
      flowDoneAt = Date.now() + 4000;
      return { authorizeUrl: "about:blank#pretend-sign-in", state: `st-${Date.now()}`, hosts: [new URL(req.serverUrl).host], provider: "Notion" };
    },
    oauthFlow: async (state): Promise<OAuthFlowResponse> => (await wait(150), { status: Date.now() > flowDoneAt ? "done" : "waiting", secretName: state }),
    doctor: async (): Promise<DoctorResponse> => (
      await wait(300),
      {
        platform: "darwin",
        arch: "arm64",
        pathDirs: ["/opt/homebrew/bin"],
        checks: [
          { id: "node", found: true, path: "/opt/homebrew/bin/node", version: "22.19.0" },
          { id: "npx", found: true, path: "/opt/homebrew/bin/npx", version: "10.9.0" },
          { id: "uv", found: false, path: null, version: null },
          { id: "uvx", found: false, path: null, version: null },
          { id: "docker", found: true, path: "/usr/local/bin/docker", version: "27.1", running: false },
          { id: "git", found: true, path: "/usr/bin/git", version: "2.45" }
        ]
      }
    ),
    dirs: async (path) => (await wait(150), dirs(path)),
    attach: async (req) => (
      await wait(700),
      {
        configPath: CLIENTS.clients.find((c) => c.scope === req.scope)?.path ?? "/tmp/x.json",
        entryName: "hmcp",
        backupPath: "/tmp/x.json.hmcp-backup",
        alreadyConnected: false,
        restartHint: "Quit it from the menu bar (Claude → Quit), then open it again."
      }
    )
  };
  Object.assign(connectApi, { clients: async () => (await wait(300), CLIENTS) });
  Object.assign(onboardingApi, mock);
}
