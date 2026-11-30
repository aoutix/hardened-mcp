import type { ConnectAppConnected } from "../../api/connect";
import type { AddServerActivity, CatalogEntry, ConsoleSettings, InstallResponse, Runtime, StartStep } from "../../api/onboarding";

/*
 * The guide's bookkeeping, kept free of React so a node test can check it:
 * which step comes next, what a step change saves, and which catalog entry a
 * just-added server came from.
 */

/*
 * The app comes before the server: connecting it brings in the servers it
 * already has, so most people never need the server step. It stays for
 * someone whose app has none yet, or who wants more.
 */
export const STEPS: readonly StartStep[] = ["welcome", "computer", "app", "server", "try", "protect", "done"];

export const STEP_LABEL: Record<StartStep, string> = {
  welcome: "Welcome",
  computer: "Check your computer",
  server: "Add your first server",
  app: "Connect your AI app",
  try: "Try it",
  // Not "Turn on protection": that is the name of the button on this step,
  // and a step and a button with one name read as two of the same thing.
  protect: "Choose how careful to be",
  done: "You're all set"
};

/**
 * The step's heading. The same words as its name in the step list, so a
 * person checking where they are reads one name, not two; only the welcome
 * step has a heading of its own.
 */
export const STEP_TITLE: Record<StartStep, string> = {
  ...STEP_LABEL,
  welcome: "Let your AI use tools, safely"
};

export type Onboarding = ConsoleSettings["onboarding"];

export const DEFAULT_SETTINGS: ConsoleSettings = {
  version: 1,
  onboarding: { step: "welcome", done: [], dismissed: false },
  registry: { enabled: true }
};

/** Settings as read, with anything missing or unknown filled from the defaults. */
export function normalise(s: Partial<ConsoleSettings> | null | undefined): ConsoleSettings {
  const o: Partial<Onboarding> = s?.onboarding ?? {};
  return {
    version: 1,
    onboarding: {
      step: o.step && STEPS.includes(o.step) ? o.step : "welcome",
      done: (o.done ?? []).filter((d): d is StartStep => STEPS.includes(d)),
      dismissed: !!o.dismissed
    },
    registry: { enabled: s?.registry?.enabled ?? true }
  };
}

/**
 * Where to open the guide. Someone who finished it and comes back from
 * Settings starts at the top rather than on "You're set".
 */
export function resumeStep(o: Onboarding): StartStep {
  return o.step === "done" && o.done.includes("done") ? "welcome" : o.step;
}

/**
 * Whether someone started the guide and has not finished it: Home sends them
 * back to it (unless they chose "Go to the console"), and offers "Continue the
 * guide" either way.
 */
export function guideUnfinished(o: Onboarding): boolean {
  if (o.done.includes("done")) return false;
  return o.step !== "welcome" || o.done.length > 0;
}

/** Where opening the console should go: the guide, when it is unfinished and was not put aside. */
export function shouldOpenGuide(o: Onboarding, serverCount: number): boolean {
  if (o.dismissed) return false;
  return serverCount === 0 || guideUnfinished(o);
}

export function nextStep(step: StartStep): StartStep {
  return STEPS[Math.min(STEPS.indexOf(step) + 1, STEPS.length - 1)]!;
}

export function prevStep(step: StartStep): StartStep {
  return STEPS[Math.max(STEPS.indexOf(step) - 1, 0)]!;
}

/**
 * Where Continue or Skip goes. Two turns on the plain next step:
 *
 * - Connecting the app brought its servers in, so the server step is done
 *   already and is passed over (Back still reaches it).
 * - The app had no servers to bring in, so the person was sent to add one:
 *   once that is done, the guide goes back to the app step to connect it.
 */
export function nextFrom(step: StartStep, done: readonly StartStep[], backToApp = false): StartStep {
  if (step === "server" && backToApp) return "app";
  const next = nextStep(step);
  if (step === "app" && next === "server" && done.includes("server")) return nextStep("server");
  return next;
}

/** Whether a one-click connect brought servers into the toolbox, so the server step counts as done. */
export function broughtServers(r: Pick<ConnectAppConnected, "imported" | "takenOut">): boolean {
  return r.imported.length + r.takenOut.length > 0;
}

/** Mark a step done without moving (the server step, once connecting brought servers in). */
export function markDone(o: Onboarding, step: StartStep): Onboarding {
  return o.done.includes(step) ? o : { ...o, done: [...o.done, step] };
}

/** Undo that mark: Undo took the servers back out. */
export function unmarkDone(o: Onboarding, step: StartStep): Onboarding {
  return o.done.includes(step) ? { ...o, done: o.done.filter((d) => d !== step) } : o;
}

/**
 * After an Undo, the server step stays done only while the toolbox still has
 * servers, as the console reports them: worked out from what is there, not
 * from a note of who marked it, so it holds across a reload of the guide.
 */
export function afterUndo(o: Onboarding, serversLeft: number): Onboarding {
  return serversLeft > 0 ? o : unmarkDone(o, "server");
}

/** Move to `to`; `completed` marks the step being left as done (Skip doesn't). */
export function moveTo(o: Onboarding, to: StartStep, completed?: StartStep): Onboarding {
  const done = completed && !o.done.includes(completed) ? [...o.done, completed] : o.done;
  // Reaching the end counts as finishing: Home stops sending people here.
  if (to === "done") return { step: to, done: done.includes("done") ? done : [...done, "done"], dismissed: true };
  return { ...o, step: to, done };
}

/** Leaving with "Go to the console": the guide stays reachable from Settings. */
export function dismiss(o: Onboarding): Onboarding {
  return { ...o, dismissed: true };
}

/** Settings > "Show the guide again": from the top, and Home sends people here again. */
export function restart(o: Onboarding): Onboarding {
  return { step: "welcome", done: o.done.filter((d) => d !== "done"), dismissed: false };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The catalog entry a server came from, by name. Servers added from the
 * catalog are named after the entry (`github`, `brave_search`); a name with a
 * suffix (`github_2`) still matches its entry.
 */
export function entryForServer(entries: CatalogEntry[], name: string): CatalogEntry | null {
  const n = norm(name);
  if (!n) return null;
  return (
    entries.find((e) => norm(e.id) === n) ??
    entries.find((e) => n.startsWith(norm(e.id)) && /^\d*$/.test(n.slice(norm(e.id).length))) ??
    null
  );
}

export const GENERIC_PROMPT = "Which tools can you use from hardened-mcp? Pick one that only looks at something, and show me what it finds.";

/** A first thing to ask the AI: the newest server's suggestion, else any known one, else a general one. */
export function tryPrompt(entries: CatalogEntry[], servers: string[]): { prompt: string; entry: CatalogEntry | null } {
  for (const name of [...servers].reverse()) {
    const e = entryForServer(entries, name);
    if (e?.try_prompt) return { prompt: e.try_prompt, entry: e };
  }
  return { prompt: GENERIC_PROMPT, entry: null };
}

/** For each runtime, the catalog servers that need it (by any variant), by name. */
export function neededBy(entries: CatalogEntry[]): Record<Runtime, string[]> {
  const out: Record<Runtime, string[]> = { node: [], uv: [], docker: [], python: [], git: [] };
  for (const e of entries) {
    const needs = new Set<Runtime>([...(e.requires ?? []), ...e.variants.flatMap((v) => v.requires ?? [])]);
    for (const r of needs) if (out[r] && !out[r].includes(e.name)) out[r].push(e.name);
  }
  return out;
}

/* ------------------------------------------------- adding a server, from the guide */

/**
 * Where the embedded add-server flow is, as the guide needs to know it:
 * idle (nothing opened, or the picker), working (a server is being set up or
 * tested: leaving would throw that away), saved (the save came back; Done not
 * pressed yet). `pending` is the last save not yet counted by Done.
 */
export interface AddFlow {
  state: "idle" | "working" | "saved";
  pending: InstallResponse | null;
}
export const ADD_IDLE: AddFlow = { state: "idle", pending: null };

export function addFlowAfter(f: AddFlow, a: AddServerActivity | { kind: "closed" }): AddFlow {
  switch (a.kind) {
    case "opened":
    case "testing":
      return { ...f, state: "working" };
    case "installed":
      return { state: "saved", pending: a.result };
    case "picker":
      return { ...f, state: f.pending ? "saved" : "idle" };
    case "closed":
      return ADD_IDLE;
  }
}

/** Whether leaving the step (Skip, the step list, Go to the console) should ask first. */
export function leavingNeedsAsk(step: StartStep, f: AddFlow): boolean {
  return step === "server" && f.state === "working";
}

/** Whether the footer's main button is enabled: once the step's work is done, or where there is none. */
export function continueReady(step: StartStep, servers: number, attached: boolean, f: AddFlow): boolean {
  if (step === "server") return servers > 0 || f.pending !== null;
  if (step === "app") return attached;
  return true;
}

/** The servers added in this visit, with a save not yet Done'd counted once. */
export function withPending(added: InstallResponse[], pending: InstallResponse | null): InstallResponse[] {
  if (!pending) return added;
  const same = (r: InstallResponse) => r.gatewayId === pending.gatewayId && r.upstreamName === pending.upstreamName;
  return added.some(same) ? added : [...added, pending];
}

/**
 * What the guide knows once a save is settled, by Done or by leaving the step
 * without it (Continue, Skip, the step list). The save's toolbox becomes the
 * one later steps use: the app step connects to it and the protect step turns
 * protection on for it. Leaving without Done used to count the server but keep
 * no toolbox, so the app step said "Add a server first" in a loop (UT1 N1).
 */
export function settleAdd(
  known: { added: InstallResponse[]; gatewayId: string | null },
  pending: InstallResponse | null
): { added: InstallResponse[]; gatewayId: string | null } {
  if (!pending) return known;
  return { added: withPending(known.added, pending), gatewayId: pending.gatewayId };
}
