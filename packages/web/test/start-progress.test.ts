import { describe, expect, it } from "vitest";
import type { CatalogEntry, InstallResponse } from "../ui/src/api/onboarding";
import {
  ADD_IDLE,
  GENERIC_PROMPT,
  addFlowAfter,
  continueReady,
  leavingNeedsAsk,
  settleAdd,
  withPending,
  STEPS,
  afterUndo,
  broughtServers,
  dismiss,
  entryForServer,
  markDone,
  moveTo,
  neededBy,
  nextFrom,
  nextStep,
  normalise,
  prevStep,
  restart,
  resumeStep,
  tryPrompt,
  unmarkDone
} from "../ui/src/pages/start/progress";

const entry = (id: string, extra: Partial<CatalogEntry> = {}): CatalogEntry => ({
  id,
  name: id[0]!.toUpperCase() + id.slice(1),
  category: "files",
  summary: "",
  publisher: { name: "x", official: true },
  homepage: "https://example.com",
  variants: [],
  fields: [],
  guide: [],
  ...extra
});

describe("start guide progress", () => {
  it("fills missing or unknown settings with defaults", () => {
    expect(normalise(null).onboarding).toEqual({ step: "welcome", done: [], dismissed: false });
    expect(normalise({ onboarding: { step: "nope" as never, done: ["app", "bad" as never], dismissed: true } } as never).onboarding).toEqual({
      step: "welcome",
      done: ["app"],
      dismissed: true
    });
    expect(normalise({}).registry.enabled).toBe(true);
  });

  it("marks a step done only when it was completed, not skipped", () => {
    const o = { step: "welcome" as const, done: [], dismissed: false };
    expect(moveTo(o, "computer", "welcome")).toEqual({ step: "computer", done: ["welcome"], dismissed: false });
    expect(moveTo(o, "computer")).toEqual({ step: "computer", done: [], dismissed: false });
  });

  it("treats reaching the end as finishing, and reopens a finished guide at the top", () => {
    const end = moveTo({ step: "try", done: ["welcome"], dismissed: false }, "done", "try");
    expect(end).toEqual({ step: "done", done: ["welcome", "try", "done"], dismissed: true });
    expect(resumeStep(end)).toBe("welcome");
    expect(resumeStep({ step: "app", done: [], dismissed: true })).toBe("app");
  });

  it("dismisses and restarts", () => {
    expect(dismiss({ step: "app", done: [], dismissed: false }).dismissed).toBe(true);
    expect(restart({ step: "done", done: ["welcome", "done"], dismissed: true })).toEqual({ step: "welcome", done: ["welcome"], dismissed: false });
  });

  it("stays inside the seven steps", () => {
    expect(prevStep("welcome")).toBe("welcome");
    expect(nextStep("done")).toBe("done");
    expect(nextStep("app")).toBe("server");
    expect(nextStep("server")).toBe("try");
  });

  it("finds the catalog entry a server came from, and its first prompt", () => {
    const entries = [entry("github", { try_prompt: "List my repos" }), entry("brave-search"), entry("git", { try_prompt: "Show history" })];
    expect(entryForServer(entries, "github_2")?.id).toBe("github");
    expect(entryForServer(entries, "brave_search")?.id).toBe("brave-search");
    expect(entryForServer(entries, "gitlab")).toBeNull();
    expect(tryPrompt(entries, ["git", "github"]).prompt).toBe("List my repos");
    expect(tryPrompt(entries, ["brave_search"]).prompt).toBe(GENERIC_PROMPT);
    expect(tryPrompt(entries, []).entry).toBeNull();
  });

  it("lists which servers need each runtime", () => {
    const entries = [
      entry("fetch", { requires: ["uv"] }),
      entry("github", { variants: [{ id: "local", label: "", launch: { transport: "stdio", command: "docker" }, requires: ["docker"] }] })
    ];
    const n = neededBy(entries);
    expect(n.uv).toEqual(["Fetch"]);
    expect(n.docker).toEqual(["Github"]);
    expect(n.node).toEqual([]);
  });
});

describe("choosing how careful to be", () => {
  it("comes after trying it and before the end, and survives a save", () => {
    expect(STEPS.indexOf("protect")).toBe(STEPS.indexOf("try") + 1);
    expect(STEPS.indexOf("done")).toBe(STEPS.indexOf("protect") + 1);
    expect(nextStep("try")).toBe("protect");
    expect(normalise({ onboarding: { step: "protect", done: ["try", "protect"], dismissed: false } }).onboarding).toEqual({
      step: "protect",
      done: ["try", "protect"],
      dismissed: false
    });
  });
});

describe("the guide's step names and coming back to it", () => {
  it("names each step the same in the list and in its heading", async () => {
    const { STEP_LABEL, STEP_TITLE, STEPS } = await import("../ui/src/pages/start/progress");
    for (const s of STEPS) if (s !== "welcome") expect(STEP_TITLE[s]).toBe(STEP_LABEL[s]);
    // The step's name is not the name of the button on it.
    expect(STEP_LABEL.protect).not.toBe("Turn on protection");
  });

  it("sends someone back to an unfinished guide, unless they put it aside", async () => {
    const { shouldOpenGuide, guideUnfinished } = await import("../ui/src/pages/start/progress");
    const mid = { step: "try" as const, done: ["welcome" as const, "computer" as const, "server" as const], dismissed: false };
    expect(shouldOpenGuide(mid, 1)).toBe(true);
    expect(shouldOpenGuide({ ...mid, dismissed: true }, 1)).toBe(false);
    expect(guideUnfinished({ ...mid, dismissed: true })).toBe(true); // Home still offers "Continue the guide"
    // Someone who never opened the guide but already has servers is left on Home.
    expect(shouldOpenGuide({ step: "welcome", done: [], dismissed: false }, 2)).toBe(false);
    expect(shouldOpenGuide({ step: "welcome", done: [], dismissed: false }, 0)).toBe(true);
    // A finished guide is not unfinished.
    expect(guideUnfinished({ step: "done", done: ["done"], dismissed: true })).toBe(false);
  });
});

/*
 * UT3/UT1/UT4: the guide while a server is being added. Past the picker the
 * guide's own Back is hidden and leaving asks first, so a test in progress
 * isn't thrown away; Continue works as soon as the save comes back, without
 * a separate Done.
 */
describe("the guide around adding a server", () => {
  const saved = (upstreamName: string, gatewayId = "main"): InstallResponse => ({
    gatewayId,
    upstreamName,
    apply: "not-running",
    digests: { gateway: "g", policy: "p" },
    created: false,
    summary: []
  });

  it("is idle until a server is opened, working while it is set up or tested, saved once the save comes back", () => {
    let f = ADD_IDLE;
    expect(leavingNeedsAsk("server", f)).toBe(false);
    f = addFlowAfter(f, { kind: "opened" });
    expect(f.state).toBe("working");
    expect(leavingNeedsAsk("server", f)).toBe(true);
    f = addFlowAfter(f, { kind: "testing" });
    expect(leavingNeedsAsk("server", f)).toBe(true);
    f = addFlowAfter(f, { kind: "installed", result: saved("filesystem") });
    expect(f.state).toBe("saved");
    expect(f.pending?.upstreamName).toBe("filesystem");
    expect(leavingNeedsAsk("server", f)).toBe(false);
    expect(addFlowAfter(f, { kind: "closed" })).toEqual(ADD_IDLE);
  });

  it("asks only on the server step", () => {
    const f = addFlowAfter(ADD_IDLE, { kind: "testing" });
    expect(leavingNeedsAsk("app", f)).toBe(false);
  });

  it("setting a saved server up again keeps what was saved, and asks again until it is saved", () => {
    let f = addFlowAfter(ADD_IDLE, { kind: "installed", result: saved("filesystem") });
    f = addFlowAfter(f, { kind: "testing" });
    expect(f.state).toBe("working");
    expect(f.pending?.upstreamName).toBe("filesystem");
  });

  it("enables Continue as soon as the save comes back, before Done", () => {
    expect(continueReady("server", 0, false, ADD_IDLE)).toBe(false);
    expect(continueReady("server", 0, false, addFlowAfter(ADD_IDLE, { kind: "testing" }))).toBe(false);
    expect(continueReady("server", 0, false, addFlowAfter(ADD_IDLE, { kind: "installed", result: saved("memory") }))).toBe(true);
    expect(continueReady("server", 1, false, ADD_IDLE)).toBe(true);
    expect(continueReady("app", 1, false, ADD_IDLE)).toBe(false);
    expect(continueReady("app", 0, true, ADD_IDLE)).toBe(true);
    expect(continueReady("try", 0, false, ADD_IDLE)).toBe(true);
  });

  it("counts a server saved but not yet Done'd once, however it is finished", () => {
    const a = saved("filesystem");
    expect(withPending([], null)).toEqual([]);
    expect(withPending([], a).map((r) => r.upstreamName)).toEqual(["filesystem"]);
    expect(withPending([a], { ...a }).map((r) => r.upstreamName)).toEqual(["filesystem"]);
    expect(withPending([a], saved("filesystem", "other")).length).toBe(2);
  });

  it("leaving the server step without Done keeps the saved server's toolbox, so the app and protect steps can use it (UT1 N1)", () => {
    const a = saved("filesystem");
    // Continue or Skip straight after "Save and turn on": the flow's pending save is settled.
    const after = settleAdd({ added: [], gatewayId: null }, a);
    expect(after.gatewayId).toBe(a.gatewayId);
    expect(after.added.map((r) => r.upstreamName)).toEqual(["filesystem"]);
    // Nothing saved: nothing changes, and a toolbox already known is kept.
    expect(settleAdd({ added: [], gatewayId: "main" }, null)).toEqual({ added: [], gatewayId: "main" });
  });

  it("going back to the server list ends the setup, so the guide's own buttons come back (UT3)", () => {
    const working = addFlowAfter(ADD_IDLE, { kind: "opened" });
    expect(leavingNeedsAsk("server", working)).toBe(true);
    const back = addFlowAfter(working, { kind: "picker" });
    expect(back.state).toBe("idle");
    expect(leavingNeedsAsk("server", back)).toBe(false);
    // A save made earlier is still counted.
    const reopened = addFlowAfter(addFlowAfter(ADD_IDLE, { kind: "installed", result: saved("memory") }), { kind: "opened" });
    expect(addFlowAfter(reopened, { kind: "picker" })).toMatchObject({ state: "saved", pending: { upstreamName: "memory" } });
  });
});

/*
 * Connect your AI app comes before adding a server: connecting brings in the
 * servers the app already has, so the server step is often done by then.
 */
describe("the app step comes before the server step", () => {
  it("orders the steps welcome, computer, app, server, ...", () => {
    expect(STEPS).toEqual(["welcome", "computer", "app", "server", "try", "protect", "done"]);
    expect(prevStep("app")).toBe("computer");
    expect(prevStep("server")).toBe("app");
  });

  it("counts the server step done when connecting brought servers in, and passes over it", () => {
    expect(broughtServers({ imported: [{ name: "notes", upstream: "notes", tools: 3 }], takenOut: [] })).toBe(true);
    // Already in the toolbox, so only the app's copy was taken out: still servers through the toolbox.
    expect(broughtServers({ imported: [], takenOut: [{ name: "notes", upstream: "notes" }] })).toBe(true);
    expect(broughtServers({ imported: [], takenOut: [] })).toBe(false);

    const o = { step: "app" as const, done: ["welcome" as const], dismissed: false };
    const marked = markDone(o, "server");
    expect(marked).toEqual({ step: "app", done: ["welcome", "server"], dismissed: false });
    expect(markDone(marked, "server")).toBe(marked);
    expect(nextFrom("app", marked.done)).toBe("try");
    // Nothing came in: the server step is next.
    expect(nextFrom("app", o.done)).toBe("server");
    // Undo took them out again.
    expect(unmarkDone(marked, "server")).toEqual(o);
  });

  it("after an Undo, keeps the server step done only while the toolbox still has servers (L3)", () => {
    const o = { step: "app" as const, done: ["welcome" as const, "server" as const], dismissed: false };
    expect(afterUndo(o, 0)).toEqual({ ...o, done: ["welcome"] });
    // Added by hand, or already in the toolbox: they are still there, so it stays done.
    expect(afterUndo(o, 2)).toBe(o);
  });

  it("sends someone whose app had no servers back to the app step once they've added one", () => {
    expect(nextFrom("server", [], true)).toBe("app");
    expect(nextFrom("server", [], false)).toBe("try");
    // Elsewhere the flag changes nothing.
    expect(nextFrom("try", [], true)).toBe("protect");
  });
});
