import { STANCE, type Stance, type Tone } from "../../copy";

/*
 * The words on the "Make hmcp the only way to change GitHub" card. Kept apart
 * from the card so a test can read them without a browser.
 *
 * Nothing here promises what the toolbox doesn't do: what a change will meet
 * is worked out by the console from the toolbox's own settings (changesLine),
 * never assumed.
 */

export const GITHUB_CARD_TITLE = "Make hmcp the only way to change GitHub";

export const GITHUB_CARD_INTRO =
  "hmcp can ask you before each GitHub change only when the change goes through it. These are the other ways a change could reach GitHub from this computer.";

export const HONEST_NOTE =
  "Claude Code enforces these rules, but a prefix rule makes a way around them much harder, not impossible. " +
  "For a guarantee, also log gh out and remove saved GitHub git credentials.";

export const READONLY_LINE =
  "Your GitHub server can only look. To let Claude make changes through hmcp, switch it below, or edit it and choose 'Look and make changes'.";

export const NOT_CHECKED_LINE = "Not checked yet — press Check it works to see what each change will meet.";
export const ONCE_SWITCHED_LINE = "Once it's switched, press Check it works to see what each change will meet.";

export const SWITCH_ON = "Let Claude change GitHub through hmcp";
export const SWITCH_OFF = "Back to only looking";
export const CHANGES_ON_LINE = "Your GitHub server can make changes.";

export const ORG_NOTE =
  "For a company: a Claude Team/Enterprise admin can block connector tools for everyone, and a GitHub organisation owner can restrict which apps may reach the organisation's repositories (Organisation settings → Third-party access).";

/** What a change to GitHub would meet in this toolbox, as the console works it out. */
export interface ChangeState {
  /** Worked out from the tools the server really lists; "unchecked" until a list is known. */
  kind: "waits" | "refused" | "partly-refused" | "runs" | "observe" | "unchecked" | "no-changes";
  posture: string;
  preApproved: boolean;
  tools?: readonly string[];
}

const stance = (posture: string) => STANCE[posture as Stance]?.label ?? posture;

/** One sentence: what happens to a change, from the toolbox's real settings. */
export function changesLine(state: ChangeState | null): string {
  if (state === null) return "What happens to a change couldn't be worked out, because this toolbox's protection settings can't be read.";
  // Never a guess from the pack's names: without the server's own list, say so.
  if (state.kind === "unchecked") return NOT_CHECKED_LINE;
  if (state.kind === "no-changes") return "It doesn't offer any tools that make changes.";
  let line: string;
  switch (state.kind) {
    case "waits":
      line = "Each change waits for you to say yes";
      break;
    case "refused":
      line = `Changes will be refused while the toolbox is set to “${stance(state.posture)}”; switch to “Ask before changes” to allow them with approval`;
      break;
    case "partly-refused":
      line = `Some changes are refused under your toolbox's settings (${(state.tools ?? []).join(", ")}); the rest wait for you to say yes`;
      break;
    case "runs":
      line = `Some changes run without asking you: ${(state.tools ?? []).join(", ")}. Change them to “Ask me first” on the Tools page`;
      break;
    case "observe":
      line = "Changes run without asking while the toolbox only watches";
      break;
  }
  return state.preApproved ? `${line}, but a pre-approval lets some changes run without asking.` : `${line}.`;
}

/** The pill for a door. Never colour alone: the word says it. */
export function doorPill(door: { state: "open" | "closed" | "harder" | "unknown"; confirmed?: boolean }): { label: string; tone: Tone } {
  if (door.state === "open") return { label: "Open", tone: "bad" };
  if (door.state === "unknown") return { label: "Can't check", tone: "warn" };
  if (door.state === "harder") return { label: "Made harder", tone: "neutral" };
  return door.confirmed ? { label: "Closed (you confirmed)", tone: "ok" } : { label: "Closed (checked)", tone: "ok" };
}
