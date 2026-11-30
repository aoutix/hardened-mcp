import { describe, expect, it } from "vitest";
import type { ToolProtection } from "../ui/src/api";
import {
  countWords,
  groupFlags,
  groupStatus,
  groupTools,
  simpleView,
  toolStatus,
  whySentence,
  type WhyContext
} from "../ui/src/pages/tools/simple-words";
import { flagsOf } from "../ui/src/pages/tools/model";

/*
 * The Tools page's simple view, in words. The founders' case was a GitHub
 * server under "Lock everything": twenty-seven identical red pills that were
 * really one fact, and one tool nobody had labelled. These check that the one
 * fact is said once, in words a non-technical reader follows, and that no
 * status is ever more reassuring than what the toolbox really does.
 */

type Kind = "allow" | "approve" | "deny";

const tool = (name: string, effect: string | null, kind: Kind, over: Partial<ToolProtection> = {}): ToolProtection =>
  ({
    name,
    description: "",
    rawDescription: "",
    upstream: "github",
    effect,
    effectSource: effect ? "annotation" : "unclassified",
    hiddenByPolicy: false,
    injection: null,
    verdict: { kind, ruleId: effect ? "defaults.mode" : "defaults.on_unclassified", reason: "" },
    verdictStage: "",
    bounds: null,
    reclassifiedTo: null,
    consoleRule: null,
    boundsDrift: null,
    unreachable: false,
    requiresApproval: kind === "approve",
    exposure: { disabled: false, setBy: null, setAt: null, reason: null, policyWouldExpose: true },
    args: [],
    schemaClosed: null,
    unboundedInputs: [],
    unboundedOpen: false,
    standingGrants: [],
    ...over
  }) as ToolProtection;

const off = (name: string, effect: string | null = "write") =>
  tool(name, effect, "deny", {
    verdict: { kind: "deny", ruleId: "exposure.disabled", reason: "" },
    exposure: { disabled: true, setBy: "you", setAt: 1, reason: null, policyWouldExpose: true }
  });

const bounds = (onViolation: "deny" | "approve") =>
  ({ ruleId: "r", paths: ["path"], constraints: {}, onViolation, unknownArgs: "deny" }) as ToolProtection["bounds"];

const limited = (name: string, effect: string, onViolation: "deny" | "approve") =>
  tool(name, effect, "allow", { verdict: { kind: "allow", ruleId: "r", reason: "" }, bounds: bounds(onViolation) });

const unreachable = (name: string, effect: string | null = "write") => tool(name, effect, "approve", { unreachable: true });

const grant = { grantId: "g", reason: "", covers: true, why: "", heldBounds: [], uses: 0, maxUses: 5, expiresAt: 9e12 };
const granted = (name: string, effect = "write") => tool(name, effect, "approve", { standingGrants: [grant] });

const hidden = (name: string, effect = "read", kind: Kind = "allow") =>
  tool(name, effect, kind, { hiddenByPolicy: true, injection: ["HMCP005"] });

const many = (n: number, prefix: string, effect: string | null, kind: Kind) =>
  Array.from({ length: n }, (_, i) => tool(`github__${prefix}_${i}`, effect, kind));

const locked: WhyContext = { stance: "locked", observe: false };
const watching: WhyContext = { stance: "locked", observe: true };
const approveWrites: WhyContext = { stance: "approve-writes", observe: false };
const enforcing = { observe: false };
const watchOnly = { observe: true };
const approvalsOff = { observe: false, approvalsOff: true };

describe("the simple view's groups", () => {
  it("sorts tools into looks, changes, deletes, not sure and turned off, in that order", () => {
    const tools = [
      tool("github__delete_branch", "destructive", "deny"),
      off("github__old"),
      tool("github__mystery", null, "approve"),
      tool("github__create_issue", "write", "deny"),
      tool("github__get_commit", "read", "deny"),
      // A rule that says what an unlabelled tool does moves it out of "not sure".
      tool("github__relabelled", null, "approve", { reclassifiedTo: "write" })
    ];
    const groups = groupTools(tools);
    expect(groups.map((g) => g.key)).toEqual(["read", "write", "destructive", "unsure", "off"]);
    expect(groups.find((g) => g.key === "write")!.tools.map((t) => t.name)).toEqual(["github__create_issue", "github__relabelled"]);
    expect(groupTools([tool("a", "read", "allow")]).map((g) => g.key)).toEqual(["read"]);
  });

  it("counts in words", () => {
    expect(countWords(1)).toBe("1 tool");
    expect(countWords(26)).toBe("26 tools");
  });

  it("says one word when every tool agrees, and the counts when they don't", () => {
    expect(groupStatus("read", many(26, "r", "read", "deny"), enforcing)).toBe("Blocked");
    expect(groupStatus("read", many(3, "r", "read", "allow"), enforcing)).toBe("Runs freely");
    expect(groupStatus("write", many(2, "w", "write", "approve"), enforcing)).toBe("Asks you first");
    const mixed = [...many(20, "a", "read", "allow"), ...many(2, "b", "read", "approve"), ...many(4, "c", "read", "deny")];
    expect(groupStatus("read", mixed, enforcing)).toBe("Mixed: 20 run freely, 2 ask you first, 4 blocked");
    const ones = [tool("a", "read", "allow"), tool("b", "read", "approve"), tool("c", "read", "deny")];
    expect(groupStatus("read", ones, enforcing)).toBe("Mixed: 1 runs freely, 1 asks you first, 1 blocked");
  });

  it("says why the tools it isn't sure about ask or are blocked", () => {
    expect(groupStatus("unsure", [tool("a", null, "approve")], enforcing)).toBe("We're not sure what this does, so it asks you first");
    expect(groupStatus("unsure", many(2, "u", null, "approve"), enforcing)).toBe("We're not sure what these do, so they ask you first");
    expect(groupStatus("unsure", many(2, "u", null, "deny"), enforcing)).toBe("We're not sure what these do, so they're blocked");
    expect(groupStatus("unsure", [tool("a", null, "approve"), tool("b", null, "deny")], enforcing)).toBe(
      "We're not sure what these do. Mixed: 1 asks you first, 1 blocked"
    );
  });

  it("says a turned-off tool is turned off, whatever its rules say", () => {
    expect(toolStatus(off("x"), enforcing)).toBe("Turned off");
    expect(toolStatus(off("x"), watchOnly)).toBe("Turned off");
    expect(toolStatus(tool("y", "read", "deny"), enforcing)).toBe("Blocked");
    expect(groupStatus("off", [off("x")], enforcing)).toBe("Your AI can't see it or use it");
    expect(groupStatus("off", [off("x"), off("y")], watchOnly)).toBe("Your AI can't see or use these");
  });
});

describe("statuses that must not reassure more than the toolbox does", () => {
  it("while only watching, says what would happen, because the call runs (item 1)", () => {
    expect(toolStatus(tool("a", "read", "deny"), watchOnly)).toBe("Would be blocked");
    expect(toolStatus(tool("a", "write", "approve"), watchOnly)).toBe("Would ask you first");
    expect(toolStatus(unreachable("a"), watchOnly)).toBe("Would never run");
    expect(toolStatus(tool("a", "read", "allow"), watchOnly)).toBe("Runs freely");
    expect(groupStatus("read", many(3, "r", "read", "deny"), watchOnly)).toBe("Runs for now; would be blocked");
    expect(groupStatus("read", [tool("a", "read", "approve"), tool("b", "read", "deny")], watchOnly)).toBe(
      "Runs for now. Mixed: 1 would ask you first, 1 would be blocked"
    );
    expect(groupStatus("unsure", [tool("u", null, "approve")], watchOnly)).toBe(
      "We're not sure what this does. It runs for now, and would ask you first"
    );
    expect(whySentence("github", [...many(3, "r", "read", "deny"), tool("u", null, "approve")], watching)).toBe(
      "Everything from github runs for now, because your toolbox is only watching."
    );
  });

  it("says a tool with limits runs within them, and what happens outside (item 3)", () => {
    expect(toolStatus(limited("a", "read", "approve"), enforcing)).toBe("Runs within limits");
    expect(groupStatus("read", [limited("a", "read", "approve"), limited("b", "read", "deny")], enforcing)).toBe("Runs within limits");
    expect(whySentence("github", [limited("a", "read", "approve"), limited("b", "read", "approve")], locked)).toBe(
      "github can look at things within limits you set (a call outside them asks you first)."
    );
    expect(whySentence("github", [limited("a", "read", "deny"), limited("b", "write", "deny")], locked)).toBe(
      "Everything from github runs freely within limits you set; a call outside them is blocked."
    );
    // Some with limits, some without: counts, never "runs freely, without asking you".
    const mix = whySentence("github", [tool("a", "write", "allow", { verdict: { kind: "allow", ruleId: "r", reason: "" } }), limited("b", "write", "deny")], locked);
    expect(mix).toBe("github's tools are mixed: 1 runs freely, 1 runs within limits.");
  });

  it("says a tool that asks while approvals are off can never run (item 4)", () => {
    expect(toolStatus(unreachable("a"), enforcing)).toBe("Can never run");
    expect(groupStatus("write", [unreachable("a"), unreachable("b")], enforcing)).toBe("Can never run");
    const sentence = whySentence("github", [tool("r", "read", "allow"), unreachable("w")], approveWrites);
    expect(sentence).toBe("github can look at things freely; anything that changes something can never run, because approvals are switched off.");
    expect(whySentence("github", [unreachable("a"), unreachable("b", "read")], locked)).toBe(
      "Everything from github would ask you first, but approvals are switched off, so none of it can run."
    );
    expect(groupStatus("unsure", [unreachable("u", null)], enforcing)).toBe("We're not sure what this does, so it can never run");
  });

  it("says a tool hidden for hidden instructions is hidden, and never counts it as running (item 5)", () => {
    expect(toolStatus(hidden("h"), enforcing)).toBe("Hidden: had hidden instructions");
    expect(toolStatus(hidden("h"), watchOnly)).toBe("Hidden: had hidden instructions");
    expect(groupStatus("read", [tool("a", "read", "allow"), hidden("h")], enforcing)).toBe("Mixed: 1 runs freely, 1 hidden");
    expect(whySentence("github", [tool("a", "read", "allow"), tool("b", "read", "allow"), hidden("h")], locked)).toBe(
      "Apart from the one tool hidden for carrying hidden instructions, github can look at things freely."
    );
    expect(whySentence("github", [tool("a", "read", "deny"), hidden("h")], watching)).toBe(
      "Apart from the one tool hidden for carrying hidden instructions, everything from github runs for now, because your toolbox is only watching."
    );
    expect(whySentence("github", [hidden("h"), hidden("i")], locked)).toBe(
      "Every tool from github is hidden, because their descriptions carried hidden instructions."
    );
  });

  it("says pre-approved calls run without asking, never a plain “Asks you first” (item 5)", () => {
    expect(toolStatus(granted("g"), enforcing)).toBe("Pre-approved within limits");
    expect(groupStatus("write", [granted("g"), tool("w", "write", "approve")], enforcing)).toBe("Mixed: 1 pre-approved, 1 asks you first");
    expect(groupStatus("write", [granted("g"), granted("h")], enforcing)).toBe("Pre-approved within limits");
    expect(whySentence("github", [tool("r", "read", "allow"), granted("g")], approveWrites)).toBe(
      "github can look at things freely; anything that changes something asks you first, apart from calls you pre-approved."
    );
  });

  it("says a customer check, not a rule, when the toolbox doesn't know the customer (item 6)", () => {
    const tenant = [tool("a", "read", "deny"), tool("b", "write", "deny"), tool("u", null, "deny")].map((t) => ({
      ...t,
      verdict: { kind: "deny" as const, ruleId: "tenant.required", reason: "" }
    }));
    expect(whySentence("github", tenant, locked)).toBe(
      "Everything from github is blocked, because the toolbox needs to know which customer each call is for."
    );
  });
});

describe("pre-approvals while approvals are switched off (re-review)", () => {
  // The toolbox checks pre-approvals before it checks whether it may ask, so covered calls still run.
  it("says only pre-approved calls run, and keeps it out of “can never run”", () => {
    expect(toolStatus(granted("g"), approvalsOff)).toBe("Pre-approved calls only; others can never run");
    expect(toolStatus(tool("w", "write", "approve", { unreachable: true }), approvalsOff)).toBe("Can never run");
    expect(groupStatus("write", [granted("g"), granted("h")], approvalsOff)).toBe("Pre-approved calls only; others can never run");
    expect(groupStatus("write", [granted("g"), unreachable("u")], approvalsOff)).toBe(
      "Mixed: 1 runs only pre-approved calls, 1 can never run"
    );
  });

  it("never says none of it can run when a pre-approval covers a tool", () => {
    const off = { stance: "locked" as const, observe: false, approvalsOff: true };
    const one = whySentence("github", [granted("g"), unreachable("u")], off);
    expect(one).toBe("github's tools are mixed: 1 runs only pre-approved calls, 1 can never run.");
    expect(one).not.toContain("none of it can run");
    expect(whySentence("github", [granted("g"), granted("h")], off)).toBe(
      "Everything from github runs only calls you pre-approved, because approvals are switched off."
    );
    expect(whySentence("github", [tool("r", "read", "allow"), granted("g")], off)).toBe(
      "github can look at things freely; anything that changes something runs only if you pre-approved it, because approvals are switched off."
    );
  });
});

describe("a changed tool held back from the AI (re-review, minor)", () => {
  const held = { observe: false, withheld: new Set(["c"]) };
  it("says it is held back, not that it runs", () => {
    expect(toolStatus(tool("c", "read", "allow"), held)).toBe("Held back: it changed since you approved it");
    expect(toolStatus(tool("c", "read", "allow"), { observe: true, withheld: new Set(["c"]) })).toBe(
      "Held back: it changed since you approved it"
    );
    expect(groupStatus("read", [tool("c", "read", "allow"), tool("d", "read", "allow")], held)).toBe("Mixed: 1 runs freely, 1 held back");
    expect(whySentence("github", [tool("c", "read", "allow"), tool("d", "read", "allow")], { stance: "read-only", ...held })).toBe(
      "Apart from the one tool held back because it changed, github can look at things freely."
    );
  });
});

describe("warning flags on a group line (item 2)", () => {
  it("counts each flag, with its tone, so a closed group still shows it", () => {
    const tools = [
      tool("a", "read", "allow", { injection: ["HMCP005"] }),
      unreachable("b", "read"),
      tool("c", "read", "allow"),
      granted("d", "read"),
      granted("e", "read"),
      limited("f", "read", "deny"),
      limited("g", "read", "deny")
    ];
    expect(groupFlags(tools, new Set(["c", "a"]))).toEqual([
      { key: "inj", text: "1 with hidden instructions", tone: "bad" },
      { key: "unreach", text: "1 can never run", tone: "bad" },
      { key: "changed", text: "2 changed", tone: "warn" },
      { key: "bounds", text: "2 have limits", tone: "neutral" },
      { key: "grant", text: "2 pre-approved", tone: "ok" }
    ]);
    expect(groupFlags([limited("f", "read", "deny")], new Set())).toEqual([{ key: "bounds", text: "1 has limits", tone: "neutral" }]);
    expect(groupFlags([tool("c", "read", "allow")], new Set())).toEqual([]);
  });

  /*
   * A tool whose limits let every other input through. The flag is neutral,
   * like "Has limits", and the group line counts the inputs, not the tools:
   * "3 inputs unlimited" across two tools.
   */
  it("says when a tool's limits leave some inputs unlimited, counting the inputs", () => {
    const open = (name: string, inputs: string[]) => ({ ...limited(name, "write", "deny"), unboundedInputs: inputs });
    expect(flagsOf(open("a", ["force"]), false)).toContainEqual({ key: "unbounded", text: "Some inputs unlimited", tone: "neutral" });
    expect(flagsOf(limited("b", "write", "deny"), false).map((f) => f.key)).not.toContain("unbounded");
    expect(groupFlags([open("a", ["force", "amount_cents"]), open("b", ["force"])], new Set())).toEqual([
      { key: "bounds", text: "2 have limits", tone: "neutral" },
      { key: "unbounded", text: "3 inputs unlimited", tone: "neutral" }
    ]);
    expect(groupFlags([open("a", ["force"])], new Set())).toContainEqual({ key: "unbounded", text: "1 input unlimited", tone: "neutral" });
  });
});

describe("the sentence on why a server's tools are as they are", () => {
  it("says a locked stance once, and names the tool it isn't sure about as the exception", () => {
    const tools = [...many(20, "get", "read", "deny"), ...many(7, "make", "write", "deny")];
    expect(whySentence("github", tools, locked)).toBe("Everything from github is blocked, because the toolbox is set to “Lock everything”.");
    expect(whySentence("github", [...tools, tool("github__mystery", null, "approve")], locked)).toBe(
      "Apart from the one tool we're not sure about, everything from github is blocked, because the toolbox is set to “Lock everything”."
    );
    // A tool that is blocked anyway, or turned off, doesn't contradict "everything is blocked".
    expect(whySentence("github", [...tools, tool("github__mystery", null, "deny"), off("github__old")], locked)).toBe(
      "Everything from github is blocked, because the toolbox is set to “Lock everything”."
    );
  });

  it("says when rules, not the stance, block everything", () => {
    const tools = many(3, "r", "read", "deny").map((t) => ({ ...t, verdict: { kind: "deny" as const, ruleId: "pack-github", reason: "" } }));
    expect(whySentence("github", tools, locked)).toBe("Everything from github is blocked by rules in your protection settings.");
  });

  it("says reads run and changes are blocked, under “Only let it look”", () => {
    const tools = [...many(3, "r", "read", "allow"), ...many(2, "w", "write", "deny"), tool("d", "destructive", "deny")];
    expect(whySentence("github", tools, { stance: "read-only", observe: false })).toBe(
      "github can look at things freely; anything that changes something is blocked."
    );
  });

  it("says reads run and changes ask, under “Ask before changes”", () => {
    const tools = [...many(3, "r", "read", "allow"), ...many(2, "w", "write", "approve"), tool("d", "destructive", "approve")];
    expect(whySentence("github", tools, approveWrites)).toBe(
      "github can look at things freely; anything that changes something asks you first."
    );
    expect(whySentence("github", [...tools, off("github__old")], approveWrites)).toBe(
      "Apart from the one tool that's turned off, github can look at things freely; anything that changes something asks you first."
    );
  });

  it("says everything runs while the toolbox only watches, except what is turned off", () => {
    const tools = [...many(3, "r", "read", "deny"), tool("github__mystery", null, "approve")];
    expect(whySentence("github", [...tools, off("github__old")], watching)).toBe(
      "Apart from the one tool that's turned off, everything from github runs for now, because your toolbox is only watching."
    );
  });

  it("falls back to counts in words when the tools disagree", () => {
    const tools = [tool("a", "read", "allow"), tool("b", "read", "approve"), tool("c", "write", "deny")];
    expect(whySentence("github", tools, locked)).toBe("github's tools are mixed: 1 runs freely, 1 asks you first, 1 blocked.");
  });

  it("covers a server whose tools are all turned off, or all unknown", () => {
    expect(whySentence("github", [off("a"), off("b")], locked)).toBe("Every tool from github is turned off.");
    expect(whySentence("github", many(2, "u", null, "approve"), locked)).toBe(
      "We're not sure what github's tools do, so they ask you first."
    );
  });
});

describe("the simple view as a whole", () => {
  const tools = [
    tool("github__get_commit", "read", "deny", { description: "Use this when a request is about a commit" }),
    tool("github__create_issue", "write", "deny"),
    tool("github__mystery", null, "approve"),
    tool("notes__read_note", "read", "allow", { upstream: "notes" })
  ];

  it("lists servers in order, each with its sentence and groups", () => {
    const view = simpleView(tools, "", locked);
    expect(view.map((s) => s.name)).toEqual(["github", "notes"]);
    expect(view[0]!.groups.map((g) => [g.label, g.count, g.status])).toEqual([
      ["Looks at things", "1 tool", "Blocked"],
      ["Makes changes", "1 tool", "Blocked"],
      ["We're not sure what it does", "1 tool", "We're not sure what this does, so it asks you first"]
    ]);
    expect(view[1]!.why).toBe("Notes can look at things freely.");
  });

  it("heads each server with the name a person knows it by, keeping the id", () => {
    const view = simpleView(tools, "", locked, [], new Set(), (id) => (id === "github" ? "GitHub" : `${id}!`));
    expect(view.map((s) => [s.name, s.label])).toEqual([
      ["github", "GitHub"],
      ["notes", "notes!"]
    ]);
    expect(view[0]!.why).toContain("everything from GitHub is blocked");
    // Without names from the toolbox, the id is made readable.
    expect(simpleView(tools, "", locked).map((s) => s.label)).toEqual(["GitHub", "Notes"]);
  });

  it("says why in terms of how careful the toolbox is, by its option names", () => {
    const tools2 = [tool("a", "read", "deny"), tool("b", "write", "deny")];
    expect(whySentence("GitHub", tools2, { stance: null, observe: false })).toBe(
      "Everything from GitHub is blocked, because of how careful the toolbox is set to be."
    );
  });

  it("adds a configured server that has listed no tools, but not while searching", () => {
    const view = simpleView(tools, "", locked, ["github", "jira", "notes"]);
    expect(view.map((s) => [s.name, s.groups.length])).toEqual([
      ["github", 3],
      ["jira", 0],
      ["notes", 1]
    ]);
    expect(simpleView(tools, "commit", locked, ["github", "jira"]).map((s) => s.name)).toEqual(["github"]);
  });

  it("searches by plain name, code name and description, hiding servers and groups with no match", () => {
    expect(simpleView(tools, "get commit", locked).map((s) => s.groups.map((g) => g.tools.map((t) => t.name)))).toEqual([
      [["github__get_commit"]]
    ]);
    expect(simpleView(tools, "github__create", locked)[0]!.groups.map((g) => g.key)).toEqual(["write"]);
    expect(simpleView(tools, "REQUEST IS ABOUT", locked)[0]!.groups[0]!.tools[0]!.name).toBe("github__get_commit");
    expect(simpleView(tools, "nothing like this", locked)).toEqual([]);
    // The sentence still describes the whole server, not just what the search found.
    expect(simpleView(tools, "get commit", locked)[0]!.why).toBe(
      "Apart from the one tool we're not sure about, everything from GitHub is blocked, because the toolbox is set to “Lock everything”."
    );
  });

  it("never shows the gateway's own vocabulary", () => {
    const scenarios: [ToolProtection[], WhyContext][] = [
      [[...many(3, "r", "read", "deny"), tool("u", null, "approve"), off("o")], locked],
      [[...many(2, "r", "read", "allow"), ...many(2, "w", "write", "approve"), tool("u", null, "deny")], approveWrites],
      [[...many(2, "r", "read", "allow"), ...many(2, "w", "destructive", "deny")], { stance: "read-only", observe: false }],
      [[tool("a", "read", "allow"), tool("b", "write", "approve"), tool("c", "destructive", "deny"), off("o")], locked],
      [[...many(2, "r", "read", "deny"), off("o"), hidden("h")], watching],
      [[tool("u", null, "approve"), tool("v", null, "deny")], { stance: null, observe: false }],
      [[limited("a", "read", "approve"), unreachable("b"), granted("c"), hidden("d")], locked]
    ];
    const words: string[] = [];
    for (const [ts, ctx] of scenarios) {
      for (const s of simpleView(ts, "", ctx)) {
        words.push(s.why);
        for (const g of s.groups) words.push(g.label, g.count, g.status, ...g.tools.map((t) => toolStatus(t, ctx)));
      }
      words.push(...groupFlags(ts, new Set(["a"])).map((f) => f.text));
    }
    expect(words.length).toBeGreaterThan(30);
    for (const w of words) {
      expect(w).not.toMatch(/posture|unclassified|upstream|verdict|defaults\.|on_unclassified|\bdeny\b|\ballow\b|\bapprove\b|labell?ed|exposure|bounds|tenant/i);
    }
  });
});
