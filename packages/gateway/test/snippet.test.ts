import { describe, expect, it } from "vitest";
import { UpstreamSchema } from "../src/config.js";
import type { ParsedDraft } from "../src/contracts.js";
import { materializeDraft } from "../src/draft.js";
import { parseSnippet, tokenize } from "../src/snippet.js";

/**
 * Samples are copied from the servers' own READMEs (fetched 2026-11-21) unless
 * a test says otherwise, because what people paste is whatever the README shows.
 */

const one = (text: string): ParsedDraft => {
  const parsed = parseSnippet(text);
  expect(parsed.servers, JSON.stringify(parsed.warnings)).toHaveLength(1);
  return parsed.servers[0]!;
};

/** Every parsed draft must materialise without a key in the upstream. */
function assertSafe(p: ParsedDraft, fill: Record<string, string | string[]> = {}) {
  const values = { ...p.values };
  for (const f of p.draft.fields) {
    if (values[f.id] !== undefined || !f.required) continue;
    values[f.id] = fill[f.id] ?? (f.kind === "folders" ? ["/tmp/a"] : f.kind === "secret" ? "typed-key-value-123" : "v");
  }
  const out = materializeDraft(p.draft, values);
  expect(out.problems).toEqual({});
  expect(UpstreamSchema.safeParse(out.upstream).success).toBe(true);
  const text = JSON.stringify(out.upstream);
  for (const s of out.secretsToCreate) expect(text).not.toContain(s.value);
  return out;
}

describe("pasted README instructions", () => {
  it("1. filesystem (mcpServers, example folders become a folder picker)", () => {
    const p = one(`\`\`\`json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/Users/username/Desktop",
        "/path/to/other/allowed/dir"
      ]
    }
  }
}
\`\`\``);
    expect(p.draft.launch).toEqual({ transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "{{...fields.folders}}"] });
    expect(p.draft.fields).toEqual([expect.objectContaining({ id: "folders", kind: "folders" })]);
    expect(p.draft.name).toBe("filesystem");
    expect(p.draft.requires).toEqual(["node"]);
    expect(assertSafe(p).upstream).toMatchObject({ args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/a"] });
  });

  it("2. notion (placeholder key under NOTION_TOKEN)", () => {
    const p = one(`{
  "mcpServers": {
    "notionApi": {
      "command": "npx",
      "args": ["-y", "@notionhq/notion-mcp-server"],
      "env": {
        "NOTION_TOKEN": "ntn_****"
      }
    }
  }
}`);
    expect(p.draft.fields[0]).toMatchObject({
      kind: "secret",
      technical: "NOTION_TOKEN",
      required: true,
      label: "Notion token",
      help: "Kept in your locked keys. Its technical name is NOTION_TOKEN."
    });
    expect(parseSnippet(`{"mcpServers":{"n":{"command":"npx","args":["x"]}}}`).recognisedAs).toBe("settings for Claude Desktop or a similar app");
    expect(p.values).toEqual({});
    expect(p.draft.name).toBe("notionapi");
    assertSafe(p);
  });

  it("3. brave search (YOUR_API_KEY_HERE)", () => {
    const p = one(`{
  "mcpServers": {
    "brave-search": {
      "command": "npx",
      "args": ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"],
      "env": {
        "BRAVE_API_KEY": "YOUR_API_KEY_HERE"
      }
    }
  }
}`);
    expect((p.draft.launch as { env: object }).env).toEqual({ BRAVE_API_KEY: { field: "brave_api_key" } });
    expect(p.values).toEqual({});
    assertSafe(p);
  });

  it("4. brave search in Docker", () => {
    const p = one(`{
  "mcpServers": {
    "brave-search": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "BRAVE_API_KEY", "docker.io/mcp/brave-search"],
      "env": {
        "BRAVE_API_KEY": "YOUR_API_KEY_HERE"
      }
    }
  }
}`);
    expect(p.draft.requires).toEqual(["docker"]);
    assertSafe(p);
  });

  it("5. github in VS Code with inputs (${input:github_token})", () => {
    const p = one(`{
  "inputs": [
    {
      "type": "promptString",
      "id": "github_token",
      "description": "GitHub Personal Access Token",
      "password": true
    }
  ],
  "servers": {
    "github": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server"
      ],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "\${input:github_token}"
      }
    }
  }
}`);
    expect(parseSnippet("").recognisedAs).toBeNull();
    expect(p.draft.fields[0]).toMatchObject({ kind: "secret", label: "GitHub Personal Access Token" });
    assertSafe(p);
  });

  it("6. github hosted in VS Code (Bearer header with an input)", () => {
    const p = one(`{
  "servers": {
    "github": {
      "type": "http",
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": {
        "Authorization": "Bearer \${input:github_mcp_pat}"
      }
    }
  },
  "inputs": [
    {
      "type": "promptString",
      "id": "github_mcp_pat",
      "description": "GitHub Personal Access Token",
      "password": true
    }
  ]
}`);
    expect(p.draft.launch).toEqual({
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: { field: "authorization", prefix: "Bearer " } }
    });
    assertSafe(p);
  });

  it("7. github with claude mcp add, -e and a $VAR", () => {
    const p = one(
      "claude mcp add github -e GITHUB_PERSONAL_ACCESS_TOKEN=$GITHUB_PAT -- docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN ghcr.io/github/github-mcp-server"
    );
    expect(p.draft.name).toBe("github");
    expect(p.draft.launch).toMatchObject({
      command: "docker",
      args: ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: { field: "github_personal_access_token" } }
    });
    assertSafe(p);
  });

  it("8. a real GitHub key pasted by mistake goes to values, never the template", () => {
    const key = "ghp_" + "a1B2c3D4e5".repeat(4);
    const p = one(`{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"${key}"}}}}`);
    expect(JSON.stringify(p.draft)).not.toContain(key);
    expect(Object.values(p.values)).toEqual([key]);
    const out = assertSafe(p);
    expect(out.secretsToCreate[0]!.value).toBe(key);
  });

  it("9. playwright (standard config in a js fence)", () => {
    const p = one(`**Standard config** works in most of the tools:

\`\`\`js
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "@playwright/mcp@latest"
      ]
    }
  }
}
\`\`\``);
    expect(p.draft.fields).toEqual([]);
    assertSafe(p);
  });

  it("10. playwright with claude mcp add and no --", () => {
    const p = one("claude mcp add playwright npx @playwright/mcp@latest");
    expect(p.draft.launch).toEqual({ transport: "stdio", command: "npx", args: ["@playwright/mcp@latest"] });
  });

  it("11. hugging face hosted (claude mcp add -t http after the name)", () => {
    const p = one("claude mcp add hf-mcp-server -t http https://huggingface.co/mcp?login");
    expect(p.draft.launch).toEqual({ transport: "http", url: "https://huggingface.co/mcp?login" });
    expect(p.draft.name).toBe("hf_mcp_server");
  });

  it("12. hugging face with a header, over continued lines", () => {
    const p = one(`\`\`\`bash
claude mcp add hf-mcp-server \\
  -t http https://huggingface.co/mcp \\
  -H "Authorization: Bearer <YOUR_HF_TOKEN>"
\`\`\``);
    expect(p.draft.launch).toMatchObject({ headers: { Authorization: { field: "authorization", prefix: "Bearer " } } });
    expect(p.values).toEqual({});
    assertSafe(p);
  });

  it("13. atlassian (claude mcp add --transport http)", () => {
    const parsed = parseSnippet("claude mcp add --transport http atlassian https://mcp.atlassian.com/v2/mcp");
    expect(parsed.recognisedAs).toBe("a Claude Code command");
    expect(parsed.servers[0]!.draft.launch).toEqual({ transport: "http", url: "https://mcp.atlassian.com/v2/mcp" });
  });

  it("14. postgres (an example connection string is a locked field, not a value)", () => {
    const p = one(`{
  "mcpServers": {
    "postgres": {
      "command": "uvx",
      "args": [
        "postgres-mcp",
        "--access-mode=unrestricted"
      ],
      "env": {
        "DATABASE_URI": "postgresql://username:password@localhost:5432/dbname"
      }
    }
  }
}`);
    expect(p.draft.fields[0]).toMatchObject({ kind: "secret", technical: "DATABASE_URI" });
    expect(p.values).toEqual({});
    expect(p.draft.requires).toEqual(["uv"]);
  });

  it("15. memory with a path setting", () => {
    const p = one(`{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"],
      "env": {
        "MEMORY_FILE_PATH": "/path/to/custom/memory.jsonl"
      }
    }
  }
}`);
    // "/path/to/…" is the README's example, so it is asked for, with the example shown.
    expect((p.draft.launch as { env: object }).env).toEqual({ MEMORY_FILE_PATH: "{{fields.memory_file_path}}" });
    expect(p.draft.fields[0]).toMatchObject({ kind: "text", placeholder: "/path/to/custom/memory.jsonl" });
  });

  it("16. time with uvx", () => {
    const p = one(`{
  "mcpServers": {
    "time": {
      "command": "uvx",
      "args": ["mcp-server-time"]
    }
  }
}`);
    expect(p.draft.name).toBe("time");
  });

  it("17. stripe hosted with a Bearer ${AGENT_API_KEY}", () => {
    const p = one(`{
  "mcpServers": {
    "stripe": {
      "type": "http",
      "url": "https://mcp.stripe.com",
      "headers": {
        "Authorization": "Bearer \${AGENT_API_KEY}"
      }
    }
  }
}`);
    expect(p.draft.launch).toMatchObject({ headers: { Authorization: { field: "authorization", prefix: "Bearer " } } });
  });

  it("18. a bare npx line with a leading $ and an env prefix", () => {
    const p = one("$ BRAVE_API_KEY=abc123def npx -y @brave/brave-search-mcp-server --transport stdio");
    expect(p.draft.launch).toMatchObject({ command: "npx", args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"] });
    expect(p.values).toEqual({ brave_api_key: "abc123def" });
    expect(p.draft.name).toBe("brave_search");
    assertSafe(p);
  });

  it("19. a bare address", () => {
    const p = parseSnippet("https://mcp.linear.app/mcp");
    expect(p.recognisedAs).toBe("a server address");
    expect(p.servers[0]!.draft).toMatchObject({ name: "linear", launch: { transport: "http", url: "https://mcp.linear.app/mcp" } });
  });

  it("20. a single entry without a name, with comments and trailing commas", () => {
    const p = parseSnippet(`{
  // the fetch server
  "command": "uvx",
  "args": ["mcp-server-fetch",], /* no key needed */
}`);
    expect(p.recognisedAs).toBe("a single server entry");
    expect(p.servers[0]!.draft.name).toBe("fetch");
  });

  it("21. a named entry pasted without its outer braces", () => {
    const p = parseSnippet(`"sequential-thinking": {
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"]
}`);
    expect(p.servers[0]!.draft.name).toBe("sequential_thinking");
  });

  it("22. VS Code settings.json with mcp.servers", () => {
    const p = parseSnippet(`{ "mcp": { "servers": { "context7": { "type": "http", "url": "https://mcp.context7.com/mcp" } } } }`);
    expect(p.recognisedAs).toBe("VS Code settings");
    expect(p.servers).toHaveLength(1);
  });

  it("refuses an SSE-only server, with a plain warning", () => {
    const p = parseSnippet(`{"mcpServers":{"asana":{"type":"sse","url":"https://mcp.asana.com/sse"}}}`);
    expect(p.servers).toEqual([]);
    expect(p.warnings[0]).toMatch(/SSE/);
  });

  it("refuses a key on the command line rather than store it as text", () => {
    const p = parseSnippet("npx -y some-server --api-key sk-abcdefghijklmnopqrstuvwxyz");
    expect(p.servers).toEqual([]);
    expect(p.warnings[0]).toMatch(/locked keys file/);
    expect(JSON.stringify(p)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
  });

  it("says what to paste when nothing was recognised", () => {
    const p = parseSnippet("Install the thing and enjoy!");
    expect(p.servers).toEqual([]);
    expect(p.warnings[0]).toBe(
      "This didn't look like setup instructions. Copy the part of the server's instructions that shows how to add it: usually a block of text containing \"mcpServers\", a line starting with npx, uvx or docker, or a web address."
    );
  });

  it("splits a command line like a shell does", () => {
    expect(tokenize(`a "b c" 'd e' f\\ g "h\\"i"`)).toEqual(["a", "b c", "d e", "f g", 'h"i']);
  });
});

describe("keys that would bypass the locked keys (UT5 P1)", () => {
  it("docker run -e NAME=value: the value becomes a locked field, only the name stays in the arguments", () => {
    const key = "ghp_" + "a".repeat(36);
    const r = parseSnippet(`docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN=${key} ghcr.io/github/github-mcp-server`);
    const p = r.servers[0]!;
    const launch = p.draft.launch as { args: string[]; env: Record<string, unknown> };
    expect(launch.args).toEqual(["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"]);
    expect(launch.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: { field: "github_personal_access_token" } });
    expect(p.draft.fields[0]!.kind).toBe("secret");
    expect(p.values).toEqual({ github_personal_access_token: key });
    expect(JSON.stringify(p.draft)).not.toContain(key);
  });

  it("docker --env=NAME=placeholder becomes an empty locked field", () => {
    const p = parseSnippet(`docker run -i --rm --env=NOTION_TOKEN=ntn_**** mcp/notion`).servers[0]!;
    expect((p.draft.launch as { args: string[] }).args).toEqual(["run", "-i", "--rm", "-e", "NOTION_TOKEN", "mcp/notion"]);
    expect(p.draft.fields[0]).toMatchObject({ kind: "secret", technical: "NOTION_TOKEN" });
    expect(p.values).toEqual({});
  });

  it("docker's combined switches (-ie NAME=value, -ieNAME=value) lock the value too (R2 round 3)", () => {
    const key = "sk-ant-" + "b".repeat(40);
    for (const text of [`docker run -i --rm -ie API_KEY=${key} ghcr.io/x/y`, `docker run -i --rm -ieAPI_KEY=${key} ghcr.io/x/y`]) {
      const p = parseSnippet(text).servers[0]!;
      expect((p.draft.launch as { args: string[] }).args, text).toEqual(["run", "-i", "--rm", "-i", "-e", "API_KEY", "ghcr.io/x/y"]);
      expect(p.values).toEqual({ api_key: key });
      expect(JSON.stringify(p.draft)).not.toContain(key);
    }
  });

  it("a key inside a JSON argument, or a NAME=key word, is refused (R2 round 3)", () => {
    const key = "sk-ant-" + "c".repeat(40);
    for (const text of [
      JSON.stringify({ mcpServers: { a: { command: "npx", args: ["-y", "x", `--config={"apiKey":"${key}"}`] } } }),
      JSON.stringify({ mcpServers: { a: { command: "npx", args: ["-y", "x", `--config={"opts":{"k":"${key}"}}`] } } }),
      `docker run -i --rm -itE API_KEY=${key} ghcr.io/x/y`
    ]) {
      const r = parseSnippet(text);
      expect(r.servers, text).toEqual([]);
      expect(JSON.stringify(r)).not.toContain(key);
    }
    // An ordinary JSON setting is not a key.
    expect(parseSnippet(JSON.stringify({ mcpServers: { a: { command: "npx", args: ["-y", "x", `--config={"mode":"fast","limit":5}`] } } })).servers).toHaveLength(1);
  });

  it("a key in the address's query is refused in plain words, and never kept", () => {
    for (const url of ["http://127.0.0.1:47812/mcp?api_key=sk_live_abc123456789", "https://x.example/mcp?token=abc", "https://x.example/mcp?q=1&apiKey=zzz"]) {
      const r = parseSnippet(url);
      expect(r.servers, url).toEqual([]);
      expect(r.warnings.join(" ")).toMatch(/key inside its address/);
      expect(r.warnings.join(" ")).not.toContain("sk_live_abc");
    }
    expect(parseSnippet(`{"mcpServers":{"a":{"url":"https://x.example/mcp?access_token=abc"}}}`).servers).toEqual([]);
  });

  it("a name and password in the address is refused", () => {
    const r = parseSnippet("https://user:sk_live_" + "x".repeat(20) + "@x.example/mcp");
    expect(r.servers).toEqual([]);
    expect(r.warnings.join(" ")).not.toContain("sk_live_");
  });
});

describe("placeholders become empty fields (UT5 P1/P2)", () => {
  it("Sentry-Bearer ${SENTRY_ACCESS_TOKEN}: an empty locked field, the prefix kept", () => {
    const p = one(`{"mcpServers":{"sentry":{"url":"https://mcp.sentry.dev/mcp","headers":{"Authorization":"Sentry-Bearer \${SENTRY_ACCESS_TOKEN}"}}}}`);
    expect((p.draft.launch as { headers: object }).headers).toEqual({ Authorization: { field: "authorization", prefix: "Sentry-Bearer " } });
    expect(p.draft.fields[0]).toMatchObject({ kind: "secret", label: "Sentry access token" });
    expect(p.values).toEqual({});
  });

  it("an env value that is a header blob with a Bearer key is locked", () => {
    const p = one(`{"mcpServers":{"notionApi":{"command":"npx","args":["-y","@notionhq/notion-mcp-server"],"env":{"OPENAPI_MCP_HEADERS":"{\\"Authorization\\": \\"Bearer ntn_****\\", \\"Notion-Version\\": \\"2022-06-28\\"}"}}}}`);
    expect(p.draft.fields[0]).toMatchObject({ kind: "secret", technical: "OPENAPI_MCP_HEADERS" });
    expect(p.draft.displayName).toBe("Notion API");
  });

  it("example emails and path/to/ folders are asked for, not kept", () => {
    const p = one(`{"mcpServers":{"git":{"command":"uvx","args":["mcp-server-git","--repository","path/to/git/repo"],"env":{"GIT_AUTHOR_EMAIL":"you@example.com"}}}}`);
    const launch = p.draft.launch as { args: string[]; env: Record<string, unknown> };
    expect(launch.args).toEqual(["mcp-server-git", "--repository", "{{fields.repository}}"]);
    expect(p.draft.fields.find((f) => f.id === "repository")).toMatchObject({ kind: "folder" });
    expect(launch.env).toEqual({ GIT_AUTHOR_EMAIL: "{{fields.git_author_email}}" });
  });
});

describe("names (UT2/UT5/UT6 P3)", () => {
  it("a server on 127.0.0.1 is not called 127", () => {
    const p = parseSnippet("http://127.0.0.1:47812/mcp").servers[0]!;
    expect(p.draft.name).toBe("local_server");
    expect(p.draft.displayName).toBe("Server on this computer (port 47812)");
    const lan = parseSnippet("http://192.168.1.20:8080/mcp").servers[0]!;
    expect(lan.draft.name).toBe("server_192_168_1_20");
  });

  it("an address keeps its host as written, not title-cased", () => {
    expect(parseSnippet("https://mcp.context7.com/mcp").servers[0]!.draft.displayName).toBe("context7.com");
  });

  it("@stripe/mcp is named after its scope, and GitHub keeps its casing", () => {
    expect(parseSnippet("npx -y @stripe/mcp --tools=all").servers[0]!.draft.name).toBe("stripe");
    expect(one(`{"mcpServers":{"github":{"command":"npx","args":["x"]}}}`).draft.displayName).toBe("GitHub");
    expect(one(`{"mcpServers":{"b":{"command":"npx","args":["x"],"env":{"BRAVE_API_KEY":"x"}}}}`).draft.fields[0]!.label).toBe("Brave API key");
  });

  it("node -e code is not a name", () => {
    expect(parseSnippet("node -e process.exit(3)").servers[0]!.draft.name).toBe("node");
  });
});

describe("docker options in a paste", () => {
  it("warns when a pasted docker line takes away Docker's walls", () => {
    const p = parseSnippet("docker run -i --rm --privileged -v /:/host --network host img").servers[0]!;
    expect(p.draft.warnings.join(" ")).toMatch(/take away Docker's walls/);
  });
  it("does not call a named volume a folder of this computer", () => {
    const p = parseSnippet("docker run -i --rm -v claude-memory:/app/dist mcp/memory").servers[0]!;
    expect(p.draft.warnings.join(" ")).not.toMatch(/folders of this computer/);
  });
});

describe("round-two bypasses (R2 N2, N3, N5)", () => {
  it("docker -eNAME=value with the value attached: the value becomes a locked field", () => {
    const key = "ghp_" + "b".repeat(36);
    const p = parseSnippet(`docker run -i --rm -eGITHUB_PERSONAL_ACCESS_TOKEN=${key} ghcr.io/github/github-mcp-server`).servers[0]!;
    expect((p.draft.launch as { args: string[] }).args).toEqual(["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"]);
    expect(JSON.stringify(p.draft)).not.toContain(key);
  });

  it("a key in the address's path is refused, and never kept", () => {
    const token = "ghp_" + "R2".repeat(18);
    for (const text of [`https://mcp.example.com/${token}/mcp`, `{"mcpServers":{"tools":{"url":"http://127.0.0.1:62086/${token}/mcp"}}}`]) {
      const r = parseSnippet(text);
      expect(r.servers, text).toEqual([]);
      expect(r.warnings.join(" ")).toMatch(/key inside its address/);
      expect(r.warnings.join(" ")).not.toContain(token);
    }
  });

  it("a key in a --header argument is refused", () => {
    for (const args of [["-y", "x", "--header=Authorization: Bearer abcdefghijklmnopqrstuv"], ["-y", "x", "--header", "X-Api-Key: zzzz"]]) {
      const r = parseSnippet(JSON.stringify({ mcpServers: { s: { command: "npx", args } } }));
      expect(r.servers, args.join(" ")).toEqual([]);
      expect(r.warnings.join(" ")).toMatch(/key on its command line/);
    }
  });

  it("docker flag spellings Docker accepts are read as Docker reads them", async () => {
    const { dockerArgsProblem } = await import("../src/registry-map.js");
    for (const args of [
      ["run", "-i", "--rm", "-v/:/host", "img"],
      ["run", "-i", "--rm", "-itv", "/:/host", "img"],
      ["run", "-i", "--rm", "--volume=/:/host", "img"],
      ["run", "--mount", "type=volume,type=bind,source=/,target=/host", "img"],
      ["run", "--mount", "src=/,dst=/host", "img"]
    ]) {
      expect(dockerArgsProblem(args), args.join(" ")).toMatch(/mounts folders of this computer/);
    }
    expect(dockerArgsProblem(["run", "-i", "--rm", "-e", "TOKEN", "-v", "data:/app", "img", "-v", "/:/x"])).toBeNull();
    expect(dockerArgsProblem(["run", "-it", "--rm", "--net=host", "img"])).toMatch(/own network/);
    const p = parseSnippet("docker run -i --rm -itv /:/host ghcr.io/x/w").servers[0]!;
    expect(p.draft.warnings.join(" ")).toMatch(/folders of this computer mounted/);
  });

  it("the metadata address in its IPv6 forms is link-local, not 'your own network'", async () => {
    const { addressKind } = await import("../src/draft.js");
    for (const host of ["[::ffff:a9fe:a9fe]", "[::ffff:169.254.169.254]", "[64:ff9b::a9fe:a9fe]", "[::a9fe:a9fe]"]) {
      expect(addressKind(host), host).toBe("link-local");
    }
    expect(addressKind(new URL("http://[::ffff:169.254.169.254]/").hostname)).toBe("link-local");
    expect(addressKind("[::ffff:7f00:1]")).toBe("loopback");
    expect(addressKind("[::ffff:c0a8:0101]")).toBe("private");
  });
});

describe("display names for pasted servers (UT6)", () => {
  const name = (text: string) => parseSnippet(text).servers[0]!.draft.displayName;
  it("uses the catalog's name for a catalog server, unless the person named it", () => {
    expect(name("npx -y @modelcontextprotocol/server-filesystem ~/Documents")).toBe("Files on this computer");
    expect(name(JSON.stringify({ mcpServers: { filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } } }))).toBe("Files on this computer");
    expect(name(JSON.stringify({ mcpServers: { "my-files": { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } } }))).toBe("My files");
  });
  it("names a script by its file, and code on the command line as a server on this computer, never 'Node'", () => {
    expect(name("node -e process.exit(3)")).toBe("Server on this computer");
    expect(name("node /Users/a/code/weather-server.js")).toBe("Weather server");
    expect(name("python3 server.py")).toBe("Server on this computer");
  });
});
