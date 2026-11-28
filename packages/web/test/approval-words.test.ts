import { describe, expect, it } from "vitest";
import type { Approval } from "../ui/src/api";
import { askSentence, whyHeld } from "../ui/src/pages/approvals/plain";

/*
 * The Waiting for you card is read by people who never set a limit by hand
 * and don't know what a rule id is. It says what the AI wants to do, to
 * which file or thing, and why it waits, in plain words.
 */
const held = (over: Partial<Approval>): Approval =>
  ({ tool: "filesystem__create_directory", args: {}, violations: [], ruleId: null, effect: "write", reason: "", ...over }) as Approval;

describe("what the card says the AI wants", () => {
  it("names the file and its folder", () => {
    expect(askSentence(held({ args: { path: "/Users/ann/Documents/Desserts" } }))).toBe(
      "Your AI wants to create directory: “Desserts” in /Users/ann/Documents."
    );
  });
  it("names both ends of a move", () => {
    expect(
      askSentence(held({ tool: "filesystem__move_file", args: { source: "/d/a.txt", destination: "/d/b.txt" } }))
    ).toBe("Your AI wants to move file: from “a.txt” in /d to “b.txt” in /d.");
  });
  it("names the things in a list", () => {
    expect(
      askSentence(held({ tool: "memory__create_entities", args: { entities: [{ name: "Ann" }, { name: "Bob" }] } }))
    ).toBe("Your AI wants to create entities: “Ann”, “Bob”.");
  });
  it("says only the action when there is no target", () => {
    expect(askSentence(held({ tool: "git__git_commit", args: { message: 1 } }))).toBe("Your AI wants to git commit.");
  });
});

describe("why the card says it waits", () => {
  it("never tells someone they set a limit, or shows a rule id", () => {
    const words = [
      whyHeld(held({ violations: ["path resolves to outside"], ruleId: "pack-filesystem-write_file" })),
      whyHeld(held({ ruleId: "pack-filesystem-write_file" })),
      whyHeld(held({ ruleId: "defaults.mode" })),
      whyHeld(held({ ruleId: "my-rule", effect: "read" })),
      whyHeld(held({ ruleId: "pack-memory-delete_entities", effect: "destructive" }))
    ];
    for (const w of words) {
      expect(w).not.toMatch(/limit you set|pack-|defaults\.|rule id/);
    }
    expect(words[1]).toBe("This changes something, and while protection is on every change asks you first.");
  });
});
