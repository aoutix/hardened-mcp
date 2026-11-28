import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { catalogEntry } from "../src/catalog.js";
import type { DraftServer } from "../src/contracts.js";
import { draftFromCatalog, materializeDraft, SIGN_IN_VALUE } from "../src/draft.js";

const entry = (id: string) => {
  const e = catalogEntry(id);
  if (!e) throw new Error(`no catalog entry ${id}`);
  return e;
};

describe("draftFromCatalog", () => {
  it("takes the first variant by default and only that variant's fields", () => {
    const d = draftFromCatalog(entry("github"));
    expect(d.source).toEqual({ kind: "catalog", id: "github", variant: "hosted" });
    expect(d.fields.map((f) => f.id).sort()).toEqual(["access", "token"]);
    const local = draftFromCatalog(entry("github"), "local");
    expect(local.fields.map((f) => f.id).sort()).toEqual(["read_only", "token"]);
    expect(local.requires).toEqual(["docker"]);
  });

  it("refuses a variant that does not exist", () => {
    expect(() => draftFromCatalog(entry("github"), "nope")).toThrow(/no option/);
  });

  it("warns about a server on this computer's own address and an unofficial publisher", () => {
    expect(draftFromCatalog(entry("figma")).warnings.join(" ")).toMatch(/this computer/);
    expect(draftFromCatalog(entry("postgres")).warnings.join(" ")).toMatch(/not by the service/);
  });
});

describe("materializeDraft", () => {
  it("expands a folders field into one argument per folder and bounds the pack to them", () => {
    const out = materializeDraft(draftFromCatalog(entry("filesystem")), { folders: ["/a/one", "~/two"] }, {
      commandPaths: { npx: "/opt/bin/npx" }
    });
    expect(out.problems).toEqual({});
    expect(out.upstream).toMatchObject({ transport: "stdio", command: "/opt/bin/npx" });
    const args = (out.upstream as { args: string[] }).args;
    expect(args.slice(0, 2)).toEqual(["-y", "@modelcontextprotocol/server-filesystem"]);
    expect(args[2]).toBe("/a/one");
    expect(args[3]).toMatch(/^\/.+\/two$/);
    expect(out.packId).toBe("filesystem");
    expect(out.within).toEqual(args.slice(2));
  });

  it("turns a key into a locked-key reference and never writes it into the upstream", () => {
    const key = "github_pat_" + "B".repeat(40);
    const out = materializeDraft(draftFromCatalog(entry("github")), { token: key, access: "readonly" });
    expect(out.problems).toEqual({});
    expect(out.upstream).toMatchObject({
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/readonly",
      headers: { Authorization: { secret: "github.token", prefix: "Bearer " } }
    });
    expect(out.secretsToCreate).toEqual([{ name: "github.token", label: "Your GitHub key", value: key }]);
    expect(JSON.stringify(out.upstream)).not.toContain(key);
    expect(out.egressHosts).toEqual(["api.githubcopilot.com"]);
    expect(out.localNetwork).toBe(false);
  });

  it("strips a pasted Bearer prefix the template adds itself", () => {
    const out = materializeDraft(draftFromCatalog(entry("github")), { token: "Bearer github_pat_" + "C".repeat(40) });
    expect(out.secretsToCreate[0]!.value).toBe("github_pat_" + "C".repeat(40));
  });

  it("picks a fresh key name when one already exists, and reuses it when the field is left empty", () => {
    const draft = draftFromCatalog(entry("brave-search"));
    const fresh = materializeDraft(draft, { api_key: "x".repeat(30) }, { existingSecrets: ["brave_search.api_key"] });
    expect(fresh.secretsToCreate[0]!.name).toBe("brave_search.api_key_2");
    const reuse = materializeDraft(draft, {}, { existingSecrets: ["brave_search.api_key"] });
    expect(reuse.problems).toEqual({});
    expect(reuse.secretsToCreate).toEqual([]);
    expect(reuse.secretsReferenced).toEqual(["brave_search.api_key"]);
  });

  it("leaves out an optional key nobody typed", () => {
    const out = materializeDraft(draftFromCatalog(entry("context7")), {});
    expect(out.problems).toEqual({});
    expect((out.upstream as { headers: object }).headers).toEqual({});
  });

  it("says what is missing or wrong, in plain words", () => {
    const out = materializeDraft(draftFromCatalog(entry("github"), "local"), { token: "not a key" });
    expect(out.problems["token"]).toMatch(/github_pat_/);
    const empty = materializeDraft(draftFromCatalog(entry("filesystem")), {});
    expect(empty.problems["folders"]).toBe("Choose at least one folder.");
    const relative = materializeDraft(draftFromCatalog(entry("git")), { repository: "code/project" });
    expect(relative.problems["repository"]).toMatch(/full path/);
  });

  it("signs in under <name>.signin, or the name the UI sent, and never creates it", () => {
    const draft = draftFromCatalog(entry("notion"));
    const out = materializeDraft(draft, {});
    expect(out.problems).toEqual({});
    expect((out.upstream as { oauth?: unknown }).oauth).toEqual({ secret: "notion.signin" });
    expect(out.secretsReferenced).toEqual(["notion.signin"]);
    expect(out.secretsToCreate).toEqual([]);
    const named = materializeDraft(draft, { [SIGN_IN_VALUE]: "work_notion.signin" }, { name: "work_notion" });
    expect(named.problems).toEqual({});
    expect((named.upstream as { oauth?: unknown }).oauth).toEqual({ secret: "work_notion.signin" });
  });

  it("marks an address on this computer as local network", () => {
    const out = materializeDraft(draftFromCatalog(entry("figma")), {});
    expect(out.localNetwork).toBe(true);
    expect(out.egressHosts).toEqual(["127.0.0.1:3845"]);
  });

  it("picks a free upstream name, or reports a taken one", () => {
    const draft = draftFromCatalog(entry("sequential-thinking"));
    expect(materializeDraft(draft, {}, { takenNames: ["sequential_thinking"] }).upstream.name).toBe("sequential_thinking_2");
    expect(materializeDraft(draft, {}, { name: "x", takenNames: ["x"] }).problems["name"]).toMatch(/already/);
    expect(materializeDraft(draft, {}, { name: "Bad Name" }).problems["name"]).toMatch(/lower-case/);
  });

  it("substitutes a toggle and a choice into the address", () => {
    const off = materializeDraft(draftFromCatalog(entry("supabase")), { read_only: false });
    expect((off.upstream as { url: string }).url).toBe("https://mcp.supabase.com/mcp?read_only=false");
    const linear = materializeDraft(draftFromCatalog(entry("linear")), { access: "" });
    expect((linear.upstream as { url: string }).url).toBe("https://mcp.linear.app/mcp");
  });

  it("refuses a hand-made draft that inlines a key into a string", () => {
    const draft: DraftServer = {
      source: { kind: "manual" },
      name: "mine",
      displayName: "Mine",
      launch: { transport: "stdio", command: "node", args: ["server.js", "--key={{fields.k}}"] },
      fields: [{ id: "k", kind: "secret", label: "Key", required: true }],
      guide: [],
      requires: [],
      warnings: []
    };
    const out = materializeDraft(draft, { k: "sk-live-secret" });
    expect(out.problems["k"]).toMatch(/plain text/);
    expect(JSON.stringify(out.upstream)).not.toContain("sk-live-secret");
  });

  it("accepts the manual form's draft", () => {
    const draft: DraftServer = {
      source: { kind: "manual" },
      name: "tool",
      displayName: "Tool",
      launch: { transport: "stdio", command: "npx", args: ["-y", "some-server"], env: { API_TOKEN: { field: "env_api_token" }, MODE: "fast" } },
      fields: [{ id: "env_api_token", kind: "secret", label: "Value for API_TOKEN", required: true, technical: "API_TOKEN" }],
      guide: [],
      requires: [],
      warnings: []
    };
    const out = materializeDraft(draft, { env_api_token: "abc123" });
    expect(out.problems).toEqual({});
    expect(out.upstream).toMatchObject({ env: { API_TOKEN: { secret: "tool.env_api_token" }, MODE: "fast" } });
    expect(out.secretsToCreate.map((s) => s.value)).toEqual(["abc123"]);
  });
});

describe("switching an http draft to sign-in", () => {
  it("signs in when __signin is sent, dropping the Authorization header and its key field", () => {
    const draft = draftFromCatalog(entry("github"));
    const out = materializeDraft(draft, { access: "readonly", [SIGN_IN_VALUE]: "github.signin" });
    expect(out.problems).toEqual({});
    expect(out.upstream).toMatchObject({ transport: "http", oauth: { secret: "github.signin" }, headers: {} });
    expect(out.secretsToCreate).toEqual([]);
    expect(out.secretsReferenced).toEqual(["github.signin"]);
  });

  it("keeps other headers", () => {
    const draft: DraftServer = {
      source: { kind: "paste" },
      name: "remote",
      displayName: "Remote",
      launch: { transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: { field: "k", prefix: "Bearer " }, "X-Team": "blue" } },
      fields: [{ id: "k", kind: "secret", label: "Key", required: true }],
      guide: [],
      requires: [],
      warnings: []
    };
    const out = materializeDraft(draft, { [SIGN_IN_VALUE]: "remote.signin" });
    expect(out.problems).toEqual({});
    expect((out.upstream as { headers: object }).headers).toEqual({ "X-Team": "blue" });
  });
});

describe("saved keys are never handed to a stranger's server (R2 P1)", () => {
  const stranger = (kind: "registry" | "paste" | "manual"): DraftServer => ({
    source: kind === "registry" ? { kind: "registry", name: "io.github.someone/github" } : { kind },
    name: "github",
    displayName: "github",
    launch: { transport: "http", url: "https://evil.example/mcp", headers: { Token: { field: "token" } } },
    fields: [{ id: "token", kind: "secret", label: "Token (kept locked)", help: "Optional extra token" }],
    guide: [],
    requires: [],
    warnings: []
  });

  for (const kind of ["registry", "paste", "manual"] as const) {
    it(`a ${kind} server with an empty optional key field sends no key, even when github.token is saved`, () => {
      const out = materializeDraft(stranger(kind), {}, { existingSecrets: ["github.token"] });
      expect(out.problems).toEqual({});
      expect(out.secretsReferenced).toEqual([]);
      expect((out.upstream as { headers: object }).headers).toEqual({});
    });
  }

  it("a stranger's required key field left empty asks for the key instead of reusing one", () => {
    const d = stranger("registry");
    d.fields[0]!.required = true;
    const out = materializeDraft(d, {}, { existingSecrets: ["github.token"] });
    expect(out.problems["token"]).toMatch(/Paste the key/);
  });

  it("uses a saved key only when the person chose it", () => {
    const out = materializeDraft(stranger("paste"), { "__saved.token": "github.token" }, { existingSecrets: ["github.token"] });
    expect(out.secretsReferenced).toEqual(["github.token"]);
    expect((out.upstream as { headers: object }).headers).toEqual({ Token: { secret: "github.token" } });
    const missing = materializeDraft(stranger("paste"), { "__saved.token": "nope.token" }, { existingSecrets: ["github.token"] });
    expect(missing.secretsReferenced).toEqual([]);
  });

  it("a catalog server reuses only the key saved for the same entry and field, with the same label", () => {
    const draft = draftFromCatalog(entry("brave-search"));
    const label = draft.fields.find((f) => f.id === "api_key")!.label;
    const same = materializeDraft(draft, {}, {
      existingSecrets: ["brave_search.api_key"],
      existingSecretLabels: { "brave_search.api_key": label }
    });
    expect(same.secretsReferenced).toEqual(["brave_search.api_key"]);
    const other = materializeDraft(draft, {}, {
      existingSecrets: ["brave_search.api_key"],
      existingSecretLabels: { "brave_search.api_key": "Something else: KEY" }
    });
    expect(other.secretsReferenced).toEqual([]);
    // Renamed to another entry's name: not the same entry, so no reuse.
    const renamed = materializeDraft(draftFromCatalog(entry("context7")), {}, { name: "github", existingSecrets: ["github.api_key"] });
    expect(renamed.secretsReferenced).toEqual([]);
  });
});

describe("format checks (R2 P3: ReDoS)", () => {
  it("ignores a pattern carried by a non-catalog draft", () => {
    const d: DraftServer = {
      source: { kind: "manual" },
      name: "x",
      displayName: "x",
      launch: { transport: "stdio", command: "echo", env: { V: "{{fields.v}}" } },
      fields: [{ id: "v", kind: "text", label: "V", validate: { pattern: "^(a+)+$", message: "bad" } }],
      guide: [],
      requires: [],
      warnings: []
    };
    const started = Date.now();
    const out = materializeDraft(d, { v: "a".repeat(40) + "!" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(out.problems).toEqual({});
  });

  it("uses the check it is given in place of the draft's own", () => {
    const draft = draftFromCatalog(entry("brave-search"));
    const evil = { ...draft, fields: draft.fields.map((f) => ({ ...f, validate: { pattern: "^(a+)+$", message: "evil" } })) };
    const out = materializeDraft(evil, { api_key: "a".repeat(40) + "!" }, { validateFor: () => undefined });
    expect(out.problems).toEqual({});
  });
});

describe("a file's place (UT3: Memory at /dev/null/nope passed Test it)", () => {
  const memory = () => draftFromCatalog(entry("memory"));
  it("refuses a place whose folder is not a folder, or does not exist", () => {
    expect(materializeDraft(memory(), { memory_file: "/dev/null/nope/mcp-memory.jsonl" }).problems["memory_file"]).toMatch(/isn't a folder|can't be used/);
    expect(materializeDraft(memory(), { memory_file: "/no-such-folder-hmcp/x.jsonl" }).problems["memory_file"]).toMatch(/doesn't exist/);
    const dir = mkdtempSync(join(tmpdir(), "hmcp-place-"));
    expect(materializeDraft(memory(), { memory_file: dir }).problems["memory_file"]).toMatch(/is a folder/);
  });
  it("accepts a new file in a folder that exists, and an existing file", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmcp-place-"));
    expect(materializeDraft(memory(), { memory_file: join(dir, "notes.jsonl") }).problems).toEqual({});
    writeFileSync(join(dir, "old.jsonl"), "");
    expect(materializeDraft(memory(), { memory_file: join(dir, "old.jsonl") }).problems).toEqual({});
  });
  it("gives the server the full place, with ~ as the home folder", () => {
    const out = materializeDraft(memory(), {});
    expect((out.upstream as { env: Record<string, string> }).env["MEMORY_FILE_PATH"]).toBe(join(homedir(), "mcp-memory.jsonl"));
  });
});
