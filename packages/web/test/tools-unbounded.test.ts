import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ToolProtection } from "../ui/src/api";

/*
 * Inputs a tool's limits don't mention, in the console. The limits editor
 * asks what happens to them ("Anything else the tool is sent"), only once
 * there are limits, and starts on the answer given for a call outside the
 * limits. The drawer names the inputs a rule leaves unlimited, by name only,
 * and says the choice in words.
 */

vi.mock("../ui/src/kit", async (original) => ({
  ...(await original<typeof import("../ui/src/kit")>()),
  useResource: () => ({ data: null, error: null, loading: false, reload: () => undefined }),
  // The drawer renders through a portal, which needs a page; here it renders in place.
  Drawer: ({ open, title, children }: { open: boolean; title: unknown; children?: unknown }) =>
    open ? h("div", { role: "dialog" }, title as never, children as never) : null,
  Dialog: () => null
}));

const { ToolDrawer } = await import("../ui/src/pages/tools/ToolDrawer");
const { LimitsEditor, unknownArgsFor, draftFrom, toArgs } = await import("../ui/src/pages/tools/LimitsEditor");
const { afterSentence, keptSentence, limitsBody } = await import("../ui/src/pages/tools/RuleDialog");
const { describeLimit, verdictSentence } = await import("../ui/src/pages/tools/model");
const { ToastProvider } = await import("../ui/src/kit");

const arg = (name: string, type: string, required = false) => ({
  name,
  type,
  required,
  description: undefined,
  constrainedByRule: null,
  enumValues: null,
  defaultValue: null,
  defaultIsUrl: false
});

const tool = (over: Partial<ToolProtection>): ToolProtection =>
  ({
    name: "bank__pay",
    description: "Pay someone.",
    rawDescription: "Pay someone.",
    upstream: "bank",
    effect: "write",
    effectSource: "policy",
    hiddenByPolicy: false,
    injection: null,
    verdict: { kind: "allow", ruleId: "pay-rule", reason: "" },
    verdictStage: "",
    bounds: null,
    reclassifiedTo: null,
    consoleRule: null,
    boundsDrift: null,
    unreachable: false,
    requiresApproval: false,
    exposure: { disabled: false, setBy: null, setAt: null, reason: null, policyWouldExpose: true },
    args: [arg("to", "string"), arg("amount_cents", "integer"), arg("force", "boolean")],
    schemaClosed: null,
    unboundedInputs: [],
    unboundedOpen: false,
    standingGrants: [],
    ...over
  }) as ToolProtection;

/** Rendered text, tags removed, so a sentence split across elements still reads as one. */
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

function drawer(t: ToolProtection): string {
  const exposure = { blocked: null, busy: () => false, set: () => undefined, dialog: null };
  return text(
    renderToString(
      h(
        ToastProvider,
        null,
        h(ToolDrawer, {
          name: t.name,
          serverId: "main",
          tenant: null,
          protection: null,
          listTool: t,
          version: 0,
          nav: { path: "/tools", query: new URLSearchParams() },
          exposure: exposure as never,
          ruleBlocked: null,
          onClose: () => undefined,
          onEditRule: () => undefined,
          onPosture: () => undefined,
          onChanged: () => undefined
        })
      )
    )
  );
}

function editor(
  draft: Record<string, unknown>,
  onViolation: "deny" | "approve",
  unknownArgs: "allow" | "deny" | "approve" | null,
  over: { t?: ToolProtection; approvalsOff?: boolean; hadLimits?: boolean } = {}
) {
  return renderToString(
    h(LimitsEditor, {
      tool: over.t ?? tool({}),
      approvalsOff: over.approvalsOff ?? false,
      hadLimits: over.hadLimits ?? false,
      draft: draft as never,
      setDraft: () => undefined,
      onViolation,
      setOnViolation: () => undefined,
      unknownArgs,
      setUnknownArgs: () => undefined
    })
  );
}

const limitedDraft = { to: { values: { maxLength: 40 }, optional: false, carried: {} } };
const checked = (html: string, label: string) => new RegExp(`aria-checked="true"[^>]*>(?:<[^>]+>)*${label}`).test(html);

describe("what happens to anything else the tool is sent", () => {
  it("starts on the answer for a call outside the limits, and lets through when there are no limits", () => {
    expect(unknownArgsFor(null, true, "deny")).toBe("deny");
    expect(unknownArgsFor(null, true, "approve")).toBe("approve");
    expect(unknownArgsFor(null, false, "deny")).toBe("allow");
    expect(unknownArgsFor("allow", true, "deny")).toBe("allow");
    // This edit removed every limit: back to "let it through", whatever was picked, so no hidden block is sent.
    expect(unknownArgsFor("deny", false, "deny", true)).toBe("allow");
    // A rule that never had limits keeps what it says.
    expect(unknownArgsFor("deny", false, "deny", false)).toBe("deny");
    expect(unknownArgsFor(null, false, "deny", false)).toBe("allow");
  });

  it("is asked once the tool has limits, in plain words, with one line on why it matters", () => {
    const html = editor(limitedDraft, "approve", null);
    const t = text(html);
    expect(t).toContain("Anything else the tool is sent");
    expect(t).toContain("Block it");
    expect(t).toContain("Ask me first");
    expect(t).toContain("Let it through");
    expect(t).toContain("Inputs your limits don't mention. Letting them through means an extra input like force: true isn't checked.");
    expect(checked(html, "Ask me first")).toBe(true);
    expect(checked(editor(limitedDraft, "deny", null), "Block it")).toBe(true);
    expect(checked(editor(limitedDraft, "deny", "allow"), "Let it through")).toBe(true);
  });

  it("is not asked while the tool has no limits, nor once this edit removes the last one", () => {
    expect(text(editor({}, "deny", null))).not.toContain("Anything else the tool is sent");
    expect(text(editor({}, "deny", "deny", { hadLimits: true }))).not.toContain("Anything else the tool is sent");
  });

  /*
   * The trap: bound `amount_cents` on pay(to*, …) and every call sends `to`,
   * which nothing mentions, so every call is caught. The editor lists what the
   * setting will catch, required inputs first, each with a way to let any
   * value through.
   */
  const pay = tool({
    args: [arg("to", "string", true), arg("amount_cents", "integer"), arg("force", "boolean"), arg("items", "array")]
  });
  const payDraft = {
    amount_cents: { values: { max: 10 }, optional: false, carried: {} },
    "items[].qty": { values: { max: 5 }, optional: false, carried: {} }
  };

  it("lists what it will catch, required inputs first, each with Allow any value", () => {
    const t = text(editor(payDraft, "deny", null, { t: pay }));
    const to = t.indexOf("to — required: every call sends it, so every call would be blocked");
    const force = t.indexOf("force — a call that sends it is blocked");
    const items = t.indexOf("items — only items[].qty has a limit, so anything else inside it, or an empty list, is caught too");
    expect(to).toBeGreaterThan(-1);
    expect(force).toBeGreaterThan(to);
    expect(items).toBeGreaterThan(force);
    expect(t).toContain("Allow any value");
    expect(text(editor(payDraft, "approve", null, { t: pay }))).toContain(
      "to — required: every call sends it, so every call would ask you first"
    );
    // Let through, nothing is caught, so there is nothing to list.
    expect(text(editor(payDraft, "deny", "allow", { t: pay }))).not.toContain("every call sends it");
  });

  /* A rule written before this, with no limits and Block it: kept, and shown with what it catches. */
  it("keeps and shows Block it on a rule with no limits, with everything it catches", () => {
    const t = text(editor({}, "deny", "deny", { t: pay }));
    expect(t).toContain("Anything else the tool is sent");
    expect(t).toContain("There are no limits, so every call that sends any input is caught.");
    expect(t).toContain("to — required: every call sends it, so every call would be blocked");
  });

  it("writes Allow any value as an empty limit, which claims the input with no limit on it", () => {
    const d = draftFrom({ to: {}, amount_cents: { max: 10 } });
    expect(toArgs(d, pay)).toEqual({ to: {}, amount_cents: { max: 10 } });
    const t = text(editor(d, "deny", null, { t: pay }));
    expect(t).toContain("Any value is let through.");
    expect(t).not.toContain("to — required");
    expect(describeLimit({})).toBe("may be any value");
  });

  it("says Ask me first means refused while approvals are off", () => {
    const note = "Approvals are switched off on this toolbox, so “Ask me first” means refused for now.";
    expect(text(editor(limitedDraft, "approve", null, { approvalsOff: true }))).toContain(note);
    expect(text(editor(limitedDraft, "deny", null, { approvalsOff: true }))).not.toContain(note);
  });
});

describe("what the dialog sends about anything else the tool is sent", () => {
  const amount = { amount_cents: { values: { max: 10 }, optional: false, carried: {} } };
  const boundsOf = (paths: string[], unknownArgs: "allow" | "deny" | "approve") =>
    ({ ruleId: "console-bank__pay", paths, constraints: {}, onViolation: "deny", unknownArgs }) as ToolProtection["bounds"];

  it("always sends it, keeping what the rule says today", () => {
    const noLimits = tool({ bounds: boundsOf([], "deny") });
    expect(limitsBody(noLimits, {}, "deny", "deny")["unknown_args"]).toBe("deny");
    const limited = tool({ bounds: boundsOf(["amount_cents"], "deny") });
    expect(limitsBody(limited, amount, "approve", "deny")["unknown_args"]).toBe("deny");
    expect(limitsBody(tool({}), amount, "approve", null)["unknown_args"]).toBe("approve");
  });

  it("lets the rest through when this edit removes the last limit", () => {
    const limited = tool({ bounds: boundsOf(["amount_cents"], "deny") });
    expect(limitsBody(limited, {}, "deny", "deny")).toEqual({ args: {}, on_violation: "deny", unknown_args: "allow" });
  });
});

describe("the sentence on what saving does", () => {
  const pay = tool({ args: [arg("to", "string", true), arg("memo", "string", true), arg("amount_cents", "integer")] });
  const preview = (unknownArgs: "allow" | "deny" | "approve", paths = ["amount_cents"]) =>
    ({
      verdict: { kind: "allow", ruleId: "console-bank__pay", reason: "" },
      bounds: { paths, constraints: { amount_cents: { max: 10 } }, onViolation: "deny", unknownArgs }
    }) as never;

  it("does not say it runs freely when a required input would be caught on every call", () => {
    expect(afterSentence(pay, preview("deny"))).toBe(
      "After saving, every call to bank__pay will be blocked, because to and memo are required and your limits don't mention them."
    );
    expect(afterSentence(pay, preview("approve"))).toBe(
      "After saving, every call to bank__pay will ask you first, because to and memo are required and your limits don't mention them."
    );
    expect(afterSentence(pay, preview("allow"))).toContain("runs freely while its inputs stay within limits (amount_cents must be at most 10)");
  });

  it("says so when anything else the tool is sent will now be let through", () => {
    const loosened = (today: "allow" | "deny") =>
      ({
        verdict: { kind: "allow", ruleId: "console-bank__pay", reason: "" },
        bounds: null,
        currentBounds: { paths: ["amount_cents"], constraints: {}, onViolation: "deny", unknownArgs: today }
      }) as never;
    expect(afterSentence(tool({}), loosened("deny"))).toContain("Anything else the tool is sent will now be let through.");
    expect(afterSentence(tool({}), loosened("allow"))).not.toContain("will now be let through");
  });

  it("never says what is kept with nothing listed", () => {
    const none = { paths: [], constraints: {}, onViolation: "deny", unknownArgs: "deny" } as never;
    expect(keptSentence(none, null)).toBe("No limits on its inputs. A call sending anything else is blocked.");
    expect(keptSentence(none, "small-notes")).not.toContain(": .");
    const one = { paths: ["body"], constraints: { body: { maxLength: 120 } }, onViolation: "deny", unknownArgs: "deny" } as never;
    expect(keptSentence(one, null)).toBe("Kept as they are: body must be at most 120 characters.");
  });

  it("never prints empty limits", () => {
    expect(afterSentence(tool({}), preview("deny", []))).not.toContain("()");
  });

  it("says the same in the drawer about a saved rule", () => {
    const bounds = { ruleId: "r", paths: ["amount_cents"], constraints: { amount_cents: { max: 10 } }, onViolation: "deny" as const, unknownArgs: "deny" as const };
    expect(verdictSentence({ ...pay, bounds, args: [arg("to", "string", true), arg("amount_cents", "integer")] })).toBe(
      "Every call is blocked, because to is required and its limits don't mention it."
    );
  });
});

describe("the drawer on inputs a rule leaves unlimited", () => {
  const bounds = {
    ruleId: "pay-rule",
    paths: ["to"],
    constraints: { to: { maxLength: 40 } },
    onViolation: "deny" as const,
    unknownArgs: "allow" as const
  };

  it("names them, and says how to cover them", () => {
    const t = drawer(tool({ bounds, unboundedInputs: ["force", "amount_cents"] }));
    expect(t).toContain(
      "These inputs have no limits: force, amount_cents. Set “Anything else the tool is sent” to block or ask to cover them."
    );
    expect(t).toContain("Anything else the tool is sent is let through without a check.");
  });

  it("says the list may not be complete when the tool accepts inputs it doesn't name", () => {
    const t = drawer(tool({ bounds, unboundedInputs: ["force", "amount_cents"], unboundedOpen: true }));
    expect(t).toContain(
      "Inputs with no limits include: force, amount_cents and any other input the tool accepts. Set “Anything else the tool is sent” to block or ask to cover them."
    );
    expect(t).not.toContain("These inputs have no limits");
  });

  it("says nothing of the kind when every input is covered", () => {
    const t = drawer(tool({ bounds: { ...bounds, unknownArgs: "deny" }, unboundedInputs: [] }));
    expect(t).not.toContain("These inputs have no limits");
    expect(t).toContain("A call sending anything else is blocked.");
  });
});
