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
    expect(added.verb).toBe("Added memory");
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
    expect(eventOf(old)?.title).toBe("Added filesystem");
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
