import { describe, expect, it } from "vitest";
import { HONEST_NOTE, ORG_NOTE, READONLY_LINE, SWITCH_ON, changesLine, doorPill } from "../ui/src/pages/connections/github-words";

describe("the GitHub card's words", () => {
  it("says what each door's state means, never by colour alone", () => {
    expect(doorPill({ state: "open" })).toEqual({ label: "Open", tone: "bad" });
    expect(doorPill({ state: "unknown" })).toEqual({ label: "Can't check", tone: "warn" });
    expect(doorPill({ state: "closed" })).toEqual({ label: "Closed (checked)", tone: "ok" });
    expect(doorPill({ state: "closed", confirmed: true })).toEqual({ label: "Closed (you confirmed)", tone: "ok" });
  });

  it("is honest that a prefix rule is not a guarantee", () => {
    expect(HONEST_NOTE).toMatch(/much harder, not impossible/);
    expect(HONEST_NOTE).toMatch(/log gh out and remove saved GitHub git credentials/);
    expect(READONLY_LINE).toMatch(/^Your GitHub server can only look\./);
    expect(ORG_NOTE).toMatch(/Third-party access/);
  });
});

describe("review 3: no promise the toolbox doesn't keep", () => {
  it("never promises that each change asks first, in the switch or the read-only line", () => {
    expect(SWITCH_ON).toBe("Let Claude change GitHub through hmcp");
    expect(SWITCH_ON).not.toMatch(/asks you/);
    expect(READONLY_LINE).not.toMatch(/asks you first/);
  });

  it("shows Claude Code's block as 'Made harder', not closed", () => {
    expect(doorPill({ state: "harder" })).toEqual({ label: "Made harder", tone: "neutral" });
  });

  it("says what a change will actually meet", () => {
    expect(changesLine({ kind: "waits", posture: "approve-writes", preApproved: false })).toBe("Each change waits for you to say yes.");
    expect(changesLine({ kind: "refused", posture: "read-only", preApproved: false })).toBe(
      "Changes will be refused while the toolbox is set to “Only let it look”; switch to “Ask before changes” to allow them with approval."
    );
    expect(changesLine({ kind: "refused", posture: "locked", preApproved: false })).toMatch(/“Lock everything”/);
    expect(changesLine({ kind: "observe", posture: "approve-writes", preApproved: false })).toBe(
      "Changes run without asking while the toolbox only watches."
    );
    expect(changesLine({ kind: "runs", posture: "approve-writes", preApproved: false, tools: ["push_files"] })).toMatch(
      /^Some changes run without asking you: push_files\./
    );
    expect(changesLine({ kind: "waits", posture: "approve-writes", preApproved: true })).toBe(
      "Each change waits for you to say yes, but a pre-approval lets some changes run without asking."
    );
    expect(changesLine(null)).toMatch(/couldn't be worked out/);
  });

  it("never presents a guess: with no tool list yet, it says so", () => {
    expect(changesLine({ kind: "unchecked", posture: "approve-writes", preApproved: false })).toBe(
      "Not checked yet — press Check it works to see what each change will meet."
    );
    expect(changesLine({ kind: "no-changes", posture: "approve-writes", preApproved: false })).toBe(
      "It doesn't offer any tools that make changes."
    );
  });
});
