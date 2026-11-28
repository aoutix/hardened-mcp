import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPack, loadPacks, packFor } from "../src/packs.js";

/**
 * A ready-made classification for a server everyone uses.
 *
 * Day one is the problem these solve: an unclassified tool is a question or a
 * wall, and a new user meets several before they have read anything. A pack
 * answers them in advance for the servers most people put behind a gateway
 * first.
 *
 * What a pack must never do is classify something that is not there, or
 * classify a tool it only recognises by the shape of its name. So every rule
 * names an exact tool, and a rule that matched nothing the server actually
 * advertised is reported rather than written: a pack written against last
 * year's release has to fail loudly, not quietly classify nothing.
 */
describe("the packs that ship with the gateway", () => {
  it("load, and name exact tools rather than patterns", () => {
    const packs = loadPacks();
    expect(packs.map((p) => p.name).sort()).toEqual([
      "brave-search",
      "context7",
      "fetch",
      "filesystem",
      "git",
      "github",
      "huggingface",
      "memory",
      "playwright",
      "sequential-thinking",
      "time"
    ]);
    for (const pack of packs) {
      for (const tool of Object.keys(pack.tools)) {
        expect(tool).not.toMatch(/[*?{}]/);
      }
    }
  });

  it("never classify a write or a delete as a read", () => {
    // The one mistake a pack could make that costs something.
    for (const pack of loadPacks()) {
      for (const [name, rule] of Object.entries(pack.tools)) {
        if (/^(write|edit|create|update|delete|remove|merge|push|move|fork)/.test(name)) {
          expect(rule.effect, name).not.toBe("read");
        }
      }
    }
  });

  it("are found from what the client runs", () => {
    expect(
      packFor({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/srv/project"] })?.name
    ).toBe("filesystem");
    expect(packFor({ command: "docker", args: ["run", "ghcr.io/github/github-mcp-server"] })?.name).toBe("github");
    expect(packFor({ command: "uvx", args: ["mcp-server-git", "--repository", "/srv/repo"] })?.name).toBe("git");
    // "mcp-server-git" is a prefix of the GitHub server's name; it must not be taken for it.
    expect(packFor({ command: "npx", args: ["-y", "mcp-server-github"] })?.name).not.toBe("git");
    expect(packFor({ command: "node", args: ["./my-own-server.js"] })).toBeUndefined();
  });
});

describe("applying a pack to what a server actually advertises", () => {
  const pack = loadPacks().find((p) => p.name === "filesystem")!;

  it("writes a rule only for a tool that is really there", () => {
    const { rules, unmatched } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__read_text_file", "fs__write_file"],
      within: "/srv/project"
    });

    expect(rules.map((r) => r.match)).toEqual(["fs__read_text_file", "fs__write_file"]);
    expect(rules.find((r) => r.match === "fs__read_text_file")).toMatchObject({ effect: "read", decision: "allow" });
    // Everything else the pack knows about is reported, not written.
    expect(unmatched).toContain("directory_tree");
    expect(unmatched).not.toContain("write_file");
  });

  it("bounds a filesystem write to the directory being adopted", () => {
    const { rules } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__write_file", "fs__move_file"],
      within: "/srv/project"
    });

    expect(rules.find((r) => r.match === "fs__write_file")).toMatchObject({
      decision: "approve",
      on_violation: "deny",
      args: { path: { within: "/srv/project" } }
    });
    // `content` is not a path: a rule that refused unbounded arguments
    // refused every real write.
    expect(rules.find((r) => r.match === "fs__write_file")!.unknown_args).not.toBe("deny");
    // Both ends of a move: out of the directory is as much an escape as a
    // write outside it.
    expect(rules.find((r) => r.match === "fs__move_file")!.args).toEqual({
      source: { within: "/srv/project" },
      destination: { within: "/srv/project" }
    });
  });

  it("writes no path bound when it was given no directory to bound to", () => {
    const { rules, skippedBounds } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__write_file"],
      within: undefined
    });
    // A bound nobody can state is left out and said out loud, rather than
    // guessed at: the wrong directory is worse than none.
    expect(rules[0]!.args).toBeUndefined();
    expect(skippedBounds).toContain("fs__write_file");
  });

  it("produces rules a real policy will accept", async () => {
    const { parsePolicy } = await import("hmcp-core");
    const { rules } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__read_text_file", "fs__write_file", "fs__move_file"],
      within: "/srv/project"
    });

    expect(() =>
      parsePolicy({
        version: 1,
        defaults: { mode: "approve-writes" },
        rules,
        approvals: { mode: "cli", store_path: "/tmp/a.sqlite" },
        audit: { path: "/tmp/a.jsonl" }
      })
    ).not.toThrow();
  });
});

describe("the filesystem pack under protection", () => {
  /*
   * What "Protect me now" promises, checked against the real decision rather
   * than the rule's shape: reads in the folder run, a change in the folder
   * waits for a person -- with its content, which is not a path -- and
   * anything outside the folder is blocked.
   */
  it("reads run, changes inside ask, changes outside are blocked", async () => {
    const { parsePolicy, decide } = await import("hmcp-core");
    const pack = loadPacks().find((p) => p.name === "filesystem")!;
    const { rules } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__read_text_file", "fs__write_file", "fs__edit_file", "fs__move_file"],
      within: "/srv/project"
    });
    const policy = parsePolicy({
      version: 1,
      enforcement: "enforce",
      defaults: { mode: "approve-writes" },
      rules,
      approvals: { mode: "cli", store_path: "/tmp/a.sqlite" },
      audit: { path: "/tmp/a.jsonl" }
    });
    const verdict = (tool: string, args: Record<string, unknown>) =>
      decide({ policy, tool, args }).kind;

    expect(verdict("fs__read_text_file", { path: "/srv/project/a.txt" })).toBe("allow");
    expect(verdict("fs__write_file", { path: "/srv/project/a.txt", content: "hello" })).toBe("approve");
    expect(verdict("fs__edit_file", { path: "/srv/project/a.txt", edits: [{ oldText: "a", newText: "b" }], dryRun: false })).toBe("approve");
    expect(verdict("fs__write_file", { path: "/etc/passwd", content: "x" })).toBe("deny");
    expect(verdict("fs__move_file", { source: "/srv/project/a.txt", destination: "/tmp/a.txt" })).toBe("deny");
  });
});

describe("the filesystem pack, with the folder reached through a symlink (UT4 N8) and reads outside it (UT4 N3)", () => {
  const verdicts = async (within: string | string[]) => {
    const { parsePolicy, decide } = await import("hmcp-core");
    const pack = loadPacks().find((p) => p.name === "filesystem")!;
    const { rules } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__read_text_file", "fs__read_multiple_files", "fs__list_directory", "fs__write_file", "fs__move_file"],
      within
    });
    const policy = parsePolicy({
      version: 1,
      enforcement: "enforce",
      defaults: { mode: "approve-writes" },
      rules,
      approvals: { mode: "cli", store_path: "/tmp/a.sqlite" },
      audit: { path: "/tmp/a.jsonl" }
    });
    return {
      rules,
      verdict: (tool: string, args: Record<string, unknown>) => decide({ policy, tool, args }).kind,
      told: (tool: string, args: Record<string, unknown>) => decide({ policy, tool, args }).agentReason
    };
  };

  it("a change in a folder chosen through a symlink asks, under either spelling; outside is blocked", async () => {
    const root = mkdtempSync(join(tmpdir(), "hmcp-pack-link-"));
    try {
      const real = join(realpathSync(root), "my files");
      mkdirSync(real);
      const link = join(root, "linked");
      symlinkSync(real, link);
      const { rules, verdict } = await verdicts(link);
      // The bound is written as the real folder.
      expect(rules.find((r) => r.match === "fs__write_file")!.args).toEqual({ path: { within: real } });
      expect(verdict("fs__write_file", { path: join(real, "new.txt"), content: "x" })).toBe("approve");
      expect(verdict("fs__write_file", { path: join(link, "new.txt"), content: "x" })).toBe("approve");
      expect(verdict("fs__write_file", { path: join(realpathSync(root), "outside.txt"), content: "x" })).toBe("deny");
      expect(verdict("fs__read_text_file", { path: join(real, "a.txt") })).toBe("allow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a read outside the folder is blocked by the toolbox, not passed on for the server to refuse", async () => {
    const { verdict, told } = await verdicts("/srv/project");
    expect(verdict("fs__read_text_file", { path: "/srv/project/a.txt" })).toBe("allow");
    // In plain words the AI can pass on, naming neither the path nor the folder.
    expect(told("fs__read_text_file", { path: "/etc/passwd" })).toBe("that is outside the folders the person chose to share with this server");
    expect(verdict("fs__read_text_file", { path: "/etc/passwd" })).toBe("deny");
    expect(verdict("fs__list_directory", { path: "/" })).toBe("deny");
    expect(verdict("fs__read_multiple_files", { paths: ["/srv/project/a.txt", "/srv/project/b.txt"] })).toBe("allow");
    expect(verdict("fs__read_multiple_files", { paths: ["/srv/project/a.txt", "/etc/passwd"] })).toBe("deny");
  });

  it("every folder chosen counts, not only the first", async () => {
    const { verdict } = await verdicts(["/srv/one", "/srv/two"]);
    expect(verdict("fs__read_text_file", { path: "/srv/two/a.txt" })).toBe("allow");
    expect(verdict("fs__write_file", { path: "/srv/two/a.txt", content: "x" })).toBe("approve");
    expect(verdict("fs__move_file", { source: "/srv/one/a", destination: "/srv/two/a" })).toBe("approve");
    expect(verdict("fs__write_file", { path: "/srv/three/a.txt", content: "x" })).toBe("deny");
  });
});

describe("no pack lets a change run unasked", () => {
  /*
   * What "Protect me now" means: reading runs freely, every change asks the
   * person first. A pack that allows a write outright breaks that promise and
   * is flagged HIGH by the product's own Safety check (HMCP001). Checked for
   * every pack, against the real decision, so a pack rule shape that decide()
   * reads differently is caught too.
   */
  for (const pack of loadPacks()) {
    it(`${pack.name}: every write or delete asks first, reads run`, async () => {
      const { parsePolicy, decide } = await import("hmcp-core");
      const tools = Object.keys(pack.tools);
      const { rules } = applyPack(pack, {
        upstreamName: "s",
        namespace: true,
        advertised: tools.map((t) => `s__${t}`),
        within: "/srv/project"
      });
      const policy = parsePolicy({
        version: 1,
        enforcement: "enforce",
        defaults: { mode: "approve-writes" },
        rules,
        approvals: { mode: "cli", store_path: "/tmp/a.sqlite" },
        audit: { path: "/tmp/a.jsonl" }
      });
      for (const [tool, rule] of Object.entries(pack.tools)) {
        // Inside the folder, so a path bound is met and only the decision speaks.
        const args = pack.path_bound
          ? { path: "/srv/project/a", source: "/srv/project/a", destination: "/srv/project/b" }
          : {};
        const kind = decide({ policy, tool: `s__${tool}`, args }).kind;
        if (rule.effect === "read") {
          expect(rule.decision, tool).not.toBe("deny");
        } else {
          expect(rule.decision, tool).not.toBe("allow");
          expect(kind, tool).not.toBe("allow");
        }
      }
    });
  }
});

describe("a ready-made rule never loosens the stance the person chose", () => {
  /*
   * "Only let it look" (read-only) blocks every change. A pack's write rule
   * says "asks first", which is looser, so it must not turn a block into a
   * question. A person's own rule may still loosen the stance.
   */
  it("read-only plus the filesystem pack: reads run, writes are blocked", async () => {
    const { parsePolicy, decide } = await import("hmcp-core");
    const pack = loadPacks().find((p) => p.name === "filesystem")!;
    const { rules } = applyPack(pack, {
      upstreamName: "fs",
      namespace: true,
      advertised: ["fs__read_text_file", "fs__write_file", "fs__move_file"],
      within: "/srv/project"
    });
    const policy = (extra: unknown[] = []) =>
      parsePolicy({
        version: 1,
        enforcement: "enforce",
        defaults: { mode: "read-only" },
        rules: [...extra, ...rules],
        approvals: { mode: "cli", store_path: "/tmp/a.sqlite" },
        audit: { path: "/tmp/a.jsonl" }
      });
    const verdict = (p: ReturnType<typeof policy>, tool: string, args: Record<string, unknown>) =>
      decide({ policy: p, tool, args }).kind;

    expect(verdict(policy(), "fs__read_text_file", { path: "/srv/project/a.txt" })).toBe("allow");
    expect(verdict(policy(), "fs__write_file", { path: "/srv/project/a.txt", content: "x" })).toBe("deny");
    expect(verdict(policy(), "fs__move_file", { source: "/srv/project/a", destination: "/srv/project/b" })).toBe("deny");

    // The person's own rule, ahead of the pack's, may still let a write ask.
    const own = { id: "my-notes", match: "fs__write_file", effect: "write", decision: "approve" };
    expect(verdict(policy([own]), "fs__write_file", { path: "/srv/project/a.txt", content: "x" })).toBe("approve");
  });
});
