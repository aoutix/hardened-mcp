import { describe, expect, it } from "vitest";
import type { AuditRecord } from "../ui/src/api";
import { actorName, describeRecord, failuresByServer } from "../ui/src/pages/home/words";
import { callVerb } from "../ui/src/pages/activity/model";

const rec = (over: Partial<AuditRecord>): AuditRecord =>
  ({ tool: "memory__create_entities", component: "gateway:main", actor: "agent", decision: "allow", outcome: "completed", rule_id: "r", duration_ms: 5, error: null, observe: false, ...over }) as AuditRecord;

describe("Home's words for the log", () => {
  it("says a call to a tool that doesn't exist plainly, not as blocked (UT5 round 4)", () => {
    for (const observe of [true, false]) {
      const d = describeRecord(rec({ tool: "weather__nope", decision: "deny", outcome: "denied", rule_id: "gateway.unknown-tool", duration_ms: null, observe }));
      expect(d.verb).toBe("Asked for a tool that doesn't exist:");
      expect(d.tool).toBe("weather__nope");
      expect(d.outcome.label).toBe("No such tool");
      // The Activity page says the same.
      expect(callVerb(rec({ decision: "deny", outcome: "denied", rule_id: "gateway.unknown-tool", observe }))).toBe("Asked for a tool that doesn't exist:");
    }
  });

  it("shows turning protection on as a setting change, not as something blocked", () => {
    const d = describeRecord(rec({ tool: "(policy)", component: "hmcp-web", decision: "deny", rule_id: "enforcement", duration_ms: null }));
    expect(d.verb).toBe("Changed the protection settings");
    expect(d.tool).toBeNull();
    expect(d.outcome.label).toBe("Setting changed");
  });

  it("calls the person in the console 'You', not their login name", () => {
    expect(actorName("adityadas", "hmcp-web")).toBe("You, in the console");
    expect(actorName("agent", "gateway:main")).toBe("Your AI app");
  });

  it("counts failed calls by server, leaving the console's own records out", () => {
    const rows = [
      rec({ outcome: "error", error: "ENOTDIR: not a directory" }),
      rec({ outcome: "error" }),
      rec({ tool: "filesystem__read_file", outcome: "error" }),
      rec({ outcome: "completed" }),
      rec({ tool: "(gateway)", component: "hmcp-web", outcome: "error" })
    ];
    expect(failuresByServer(rows)).toEqual([
      { server: "memory", count: 2, error: "ENOTDIR: not a directory" },
      { server: "filesystem", count: 1, error: null }
    ]);
  });

  it("names the console's own records as the Activity page does, as plain events", () => {
    const added = describeRecord(rec({ tool: "(gateway)", component: "hmcp-web", rule_id: "gateway.upstream.add", args_redacted: { upstream: "memory" }, duration_ms: null }));
    expect(added.verb).toBe("Added Memory");
    expect(added.outcome.label).toBe("Setting changed");
    const connected = describeRecord(rec({ tool: "(connect)", component: "hmcp-web", rule_id: "connect.attach", args_redacted: { scope: "claude-desktop" }, duration_ms: null }));
    expect(connected.verb).toMatch(/^Connected /);
    const setting = describeRecord(rec({ tool: "(policy)", component: "hmcp-web", rule_id: "policy.setting", duration_ms: null }));
    expect(setting.verb).toBe("Protection setting changed");
    for (const d of [added, connected, setting]) {
      expect(d.tool).toBeNull();
      expect(d.verb).not.toMatch(/blocked|Ran/);
    }
  });
});

describe("a call the person said no to (UT1 N4, UT3)", () => {
  it("reads as 'You said no', not as blocked by a rule", async () => {
    const { callVerb, decidedByRecord } = await import("../ui/src/pages/activity/model");
    const no = rec({ decision: "approve", outcome: "denied", rule_id: "pack-filesystem-write_file" });
    expect(describeRecord(no)).toMatchObject({ verb: "You said no to", outcome: { label: "You said no" } });
    expect(callVerb(no)).toBe("You said no to");
    expect(decidedByRecord(no)).toBe("You said no");
    // A rule's own block is still "blocked".
    const blocked = rec({ decision: "deny", outcome: "denied" });
    expect(describeRecord(blocked).verb).toBe("Was blocked from");
  });
});

describe("Activity names a server the way the person knows it (UT6 N4)", () => {
  it("says 'Added Files on this computer', not 'Added filesystem'", async () => {
    const { eventOf } = await import("../ui/src/pages/activity/model");
    const r = rec({ tool: "(gateway)", component: "hmcp-web", rule_id: "gateway.upstream.add", duration_ms: null, args_redacted: { upstream: { name: "filesystem" }, display_name: "Files on this computer" } } as Partial<AuditRecord>);
    expect(eventOf(r)?.title).toBe("Added Files on this computer");
    const old = rec({ tool: "(gateway)", component: "hmcp-web", rule_id: "gateway.upstream.add", duration_ms: null, args_redacted: { upstream: { name: "filesystem" } } } as Partial<AuditRecord>);
    // An older record kept only the id: the server's name from the toolbox if it has one, else the id made readable.
    expect(eventOf(old)?.title).toBe("Added Filesystem");
    expect(eventOf(old, (id) => (id === "filesystem" ? "Files on this computer" : id))?.title).toBe("Added Files on this computer");
  });
});

describe("long tool names and the AI app's name (UT3, UT4, UT1 #25)", () => {
  it("break after underscores, not inside a word", async () => {
    const { breakAtUnderscores } = await import("../ui/src/kit/richText");
    const out = breakAtUnderscores("filesystem__read_multiple_files") as unknown[];
    const text = out.flat().filter((p) => typeof p === "string");
    expect(text).toEqual(["filesystem__", "read_", "multiple_", "files"]);
    expect(breakAtUnderscores("ping")).toBe("ping");
  });
  it("calls the app's calls 'Your AI app', as Activity does", () => {
    expect(actorName("agent", "gateway:main")).toBe("Your AI app");
  });
});

describe("the tamper check in plain words (UT5)", () => {
  it("says what happened to the entry", async () => {
    const { integrityWords } = await import("../ui/src/pages/activity/IntegrityDialog");
    expect(integrityWords("record altered: stored hash 154982a93c18 but contents hash to 9c9bc60ddff9")).toBe("This entry was changed after it was written.");
    expect(integrityWords("sequence gap: expected seq 4, found 6 (a record was removed or reordered)")).toMatch(/removed/);
  });
});

describe("Activity says what a connect entry did", () => {
  const event = (rule_id: string, args: Record<string, unknown>) =>
    rec({ tool: "(connect)", component: "hmcp-web", actor: "tester", rule_id, duration_ms: null, args_redacted: args } as Partial<AuditRecord>);

  it("names the app and, when the console still has it, the toolbox", async () => {
    const { eventOf } = await import("../ui/src/pages/activity/model");
    const attach = event("connect.attach", { scope: "claude-desktop", registry_id: "srv_9f3c1d" });
    expect(eventOf(attach, undefined, (id) => (id === "srv_9f3c1d" ? "Main" : null))?.title).toBe("Connected Claude Desktop to Main");
    // A toolbox the console no longer has: the app alone, as before.
    expect(eventOf(attach)?.title).toBe("Connected Claude Desktop");
    const oneClick = (connected_here?: boolean) =>
      event("connect.app", { app: "claude-desktop", scope: "claude-desktop", registry_id: "main", ...(connected_here !== undefined ? { connected_here } : {}) });
    expect(eventOf(oneClick(true))?.title).toBe("Connected Claude Desktop in one click");
    expect(eventOf(oneClick(false))?.title).toBe("Connected Claude Desktop again in one click (it was already connected)");
    // A record from before the field claims neither.
    expect(eventOf(oneClick())?.title).toBe("Used one click on Claude Desktop");
    expect(eventOf(event("connect.app.undo", { app: "cursor", scope: "cursor-user" }))?.title).toBe("Undid connecting Cursor in one click");
    // An app moved to the toolbox copy the console runs now, after an upgrade.
    expect(eventOf(event("connect.refresh", { scope: "claude-desktop", from: "toolbox 0.2.3", to: "toolbox 0.2.4" }))?.title).toBe(
      "Updated Claude Desktop to use toolbox 0.2.4"
    );
    expect(eventOf(event("connect.refresh", { scope: "claude-desktop" }))?.title).toBe("Updated Claude Desktop to use your current toolbox");
    expect(eventOf(event("connect.import.undo", { scope: "claude-desktop", restored: ["notes", "memory"], removed: ["notes", "memory"] }))?.title).toBe(
      "Put 2 servers back in Claude Desktop"
    );
    // Nothing went back to the app (extensions only): what left the toolbox is said instead.
    expect(eventOf(event("connect.import.undo", { scope: "claude-desktop", restored: [], removed: ["extnotes"] }))?.title).toBe(
      "Took 1 server out of your toolbox"
    );
    expect(eventOf(event("connect.import.undo", { scope: "claude-desktop", restored: [], removed: [] }))?.title).toBe("Servers given back to an AI app");
  });

  it("names the servers moved in: an extension by the name Claude shows, the rest by the toolbox's name for them", async () => {
    const { eventOf } = await import("../ui/src/pages/activity/model");
    const one = event("connect.import", {
      scope: "claude-desktop",
      imported: [{ name: "Figma", source: "extension", upstream: "dev_mode_mcp_server_dxt" }],
      taken_out: []
    });
    expect(eventOf(one)?.title).toBe("Brought Figma into your toolbox");
    const two = event("connect.import", {
      scope: "claude-desktop",
      imported: [
        { name: "Figma", source: "extension", upstream: "dev_mode_mcp_server_dxt" },
        { name: "memory", source: "config", upstream: "memory" }
      ]
    });
    expect(eventOf(two)?.title).toBe("Brought 2 servers into your toolbox: Figma, Memory");
    const many = event("connect.import", {
      scope: "cursor-user",
      imported: ["a", "b", "c", "d", "e"].map((n) => ({ name: n, source: "config", upstream: n }))
    });
    expect(eventOf(many)?.title).toBe("Brought 5 servers into your toolbox: A, B, C and 2 more");
    const dupes = event("connect.import", { scope: "cursor-user", imported: [], taken_out: ["notes"] });
    expect(eventOf(dupes)?.title).toBe("Took 1 server your toolbox already had out of Cursor");
    // Nothing a person reads is the generic words any more.
    for (const r of [one, two, many, dupes]) expect(eventOf(r)?.title).not.toBe("AI app connection changed");
  });
});

describe("what decided a call, on its row", () => {
  it("says the toolbox's carefulness decided it, rather than naming the setting alone", async () => {
    const { decidedByLine, decidedByRecord } = await import("../ui/src/pages/activity/model");
    const byDefault = rec({ rule_id: "defaults.mode" });
    expect(decidedByLine(byDefault)).toBe("decided by how careful the toolbox is");
    // The entry's own page keeps the label under "Decided by".
    expect(decidedByRecord(byDefault)).toBe("How careful the toolbox is");
    expect(decidedByLine(rec({ rule_id: "exposure.disabled" }))).toBe("Tool is turned off");
    expect(decidedByLine(rec({ decision: "approve", outcome: "denied", rule_id: "defaults.mode" }))).toBe("You said no");
  });
});
