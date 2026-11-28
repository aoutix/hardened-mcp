import { useEffect, useState } from "react";
import type { Approval } from "../../api";
import { fmt } from "../../kit";

/**
 * Plain wording for what the approvals and pre-approvals API says.
 *
 * The backend speaks in rule ids, YAML keys and, in a few refusals, CLI
 * commands. These helpers turn the known shapes into sentences a
 * non-technical reader can act on, and fall back to the server's own text
 * (with the CLI parts stripped) for anything they do not recognise, so a new
 * message is shown rather than swallowed.
 */

const UNLABELLED_RULE = "defaults.on_unclassified";

export const isUnlabelledHold = (a: Approval) => a.ruleId === UNLABELLED_RULE;

/** "notes__create_note" → { label: "Create note", server: "notes" }. */
export function toolWords(name: string): { label: string; server: string | null } {
  const cut = name.indexOf("__");
  const server = cut > 0 ? name.slice(0, cut) : null;
  const rest = (cut > 0 ? name.slice(cut + 2) : name).replace(/[_\-.]+/g, " ").trim();
  if (!rest) return { label: name, server };
  return { label: rest[0]!.toUpperCase() + rest.slice(1), server };
}

/** Why a call is waiting, in one sentence, without rule ids or limits nobody set by hand. */
export function whyHeld(a: Approval): string {
  if (isUnlabelledHold(a)) return "Nobody has said what this tool does yet, so its calls wait for you.";
  if (a.violations.length > 0) return "It reaches past what this tool may do on its own, so it waits for your OK.";
  if (a.ruleId?.startsWith("tenant.")) return "The account on this call needs checking.";
  if (a.effect === "destructive") return "This deletes or overwrites something, so it asks you first.";
  if (a.effect === "write" && (a.ruleId === "defaults.mode" || a.ruleId?.startsWith("pack-"))) {
    return "This changes something, and while protection is on every change asks you first.";
  }
  if (a.ruleId) return "Your protection settings say this tool asks you first.";
  return stripCli(a.reason);
}

const TARGET_KEYS = ["path", "file", "filename", "file_path", "url", "uri", "repo", "repository", "name", "title", "query"];

/** "/Users/ann/Documents/Desserts" → "“Desserts” in /Users/ann/Documents"; anything else quoted. */
function place(v: string): string {
  const short = v.length > 120 ? `${v.slice(0, 117)}…` : v;
  const m = /^(.*)[/\\]([^/\\]+)[/\\]?$/.exec(v);
  if (m && /^([/~]|[a-zA-Z]:[/\\])/.test(v) && m[1]) return `“${m[2]}” in ${m[1]}`;
  return `“${short}”`;
}

/**
 * What the AI wants to do, and to which file or thing, in one sentence:
 * "Your AI wants to create directory: “Desserts” in /Users/ann/Documents."
 */
export function askSentence(a: Pick<Approval, "tool" | "args">): string {
  const what = toolWords(a.tool).label.toLowerCase();
  const args = a.args && typeof a.args === "object" && !Array.isArray(a.args) ? (a.args as Record<string, unknown>) : {};
  const str = (k: string) => (typeof args[k] === "string" && args[k] !== "" ? (args[k] as string) : null);
  const from = str("source");
  const to = str("destination");
  if (from && to) return `Your AI wants to ${what}: from ${place(from)} to ${place(to)}.`;
  for (const k of TARGET_KEYS) {
    const v = str(k);
    if (v) return `Your AI wants to ${what}: ${place(v)}.`;
  }
  // A list of named things, such as notes to remember.
  for (const v of Object.values(args)) {
    if (!Array.isArray(v)) continue;
    const names = v
      .map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>)["name"] : undefined))
      .filter((n): n is string => typeof n === "string");
    if (names.length > 0) {
      const shown = names.slice(0, 3).map((n) => `“${n}”`).join(", ");
      return `Your AI wants to ${what}: ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ""}.`;
    }
  }
  return `Your AI wants to ${what}.`;
}

/** One broken limit, from core's violation message, in plain words. */
export function plainViolation(v: string, args: unknown): string {
  let m: RegExpExecArray | null;
  if ((m = /^(\S+) length (\d+) exceeds the policy maximum of (\d+)$/.exec(v))) {
    const unit = Array.isArray(topArg(args, m[1]!)) ? "items" : "characters";
    return `${m[1]} is ${m[2]} ${unit} long. The limit is ${m[3]}.`;
  }
  if ((m = /^(\S+)=(.+) exceeds the policy maximum of (.+)$/.exec(v))) return `${m[1]} is ${m[2]}, above the limit of ${m[3]}.`;
  if ((m = /^(\S+)=(.+) is below the policy minimum of (.+)$/.exec(v))) return `${m[1]} is ${m[2]}, below the minimum of ${m[3]}.`;
  if ((m = /^(\S+)=(.+) is not one of (.+)$/.exec(v))) return `${m[1]} is ${m[2]}, which is not one of the allowed values ${m[3]}.`;
  if ((m = /^(\S+) must equal (.+)$/.exec(v))) return `${m[1]} must be exactly ${m[2]}.`;
  if ((m = /^(\S+) has (\d+) items, exceeding the policy maximum of (\d+)$/.exec(v))) return `${m[1]} has ${m[2]} items. The limit is ${m[3]}.`;
  if ((m = /^(\S+) is required by policy$/.exec(v))) return `${m[1]} is required, and was left out.`;
  if ((m = /^(\S+) is bounded by policy but absent/.exec(v))) return `${m[1]} was left out, so its limit could not be checked.`;
  if ((m = /^(\S+) does not match the required pattern$/.exec(v))) return `${m[1]} is not in the required format.`;
  if ((m = /^(\S+) matched (\d+) values, exceeding the policy maximum of (\d+)$/.exec(v))) return `${m[1]} appears ${m[2]} times. The limit is ${m[3]}.`;
  if ((m = /^(\S+) totals (.+) across \d+ values, exceeding the policy maximum of (.+)$/.exec(v))) return `${m[1]} adds up to ${m[2]}. The limit is ${m[3]}.`;
  if ((m = /unknown_args: \w+, and (.+) (?:is|are) not bounded by it$/.exec(v))) {
    return `It sent inputs your rule does not mention: ${m[1]!.replace(/"/g, "")}.`;
  }
  return sentence(v.replace(/the policy (maximum|minimum)/g, "the $1").replace(/by policy/g, "by your rules"));
}

function topArg(args: unknown, path: string): unknown {
  return args && typeof args === "object" ? (args as Record<string, unknown>)[path] : undefined;
}

/**
 * Removes CLI commands and flags from a backend message.
 *
 * A few core refusals were written for the terminal ("Say what it is first
 * (hmcp approve <id> --classify …)"). The console never shows a command to
 * copy, so a known one is replaced outright and any other `hmcp …`
 * parenthetical is dropped.
 */
export function stripCli(text: string): string {
  if (/--classify/.test(text)) {
    return "Nobody has said what this tool does yet. Approve this call on its own and choose what the tool does, then remember a later call.";
  }
  return sentence(
    text
      .replace(/\s*\((?:[^()]*\bhmcp[\w-]*\s[^()]*)\)/g, "")
      .replace(/`?hmcp(?:-gateway)? [^`.;]*`?/g, "the console")
      .replace(/\s--[a-z][\w-]*/g, "")
      .replace(/standing grant/g, "pre-approval")
      .replace(/policy\.yaml/g, "your protection settings")
      .replace(/\s{2,}/g, " ")
  );
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const first = t[0]!.toUpperCase() + t.slice(1);
  return /[.?]$/.test(first) ? first : `${first}.`;
}

/** "7:59:12" or "3:05" for a countdown; "0:00" once it has run out. */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** "15:04" today, or "23 Nov, 15:04" further out. */
export function untilWords(at: number): string {
  const sameDay = new Date(at).toDateString() === new Date().toDateString();
  return sameDay
    ? fmt.clock(at)
    : new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** The current time, re-read every `ms`, for live countdowns. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/* ------------------------------------------------------------ constraints */

type C = Record<string, unknown>;

const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).join(", ") : String(v));

/** One argument's limits as plain phrases: "at most 500", "inside /srv/notes". */
export function limitPhrases(c: C): string[] {
  const out: string[] = [];
  if (c["const"] !== undefined) out.push(`exactly ${String(c["const"])}`);
  if (c["enum"] !== undefined) out.push(`one of ${list(c["enum"])}`);
  if (c["min"] !== undefined) out.push(`at least ${String(c["min"])}`);
  if (c["max"] !== undefined) out.push(`at most ${String(c["max"])}`);
  if (c["maxLength"] !== undefined) out.push(`up to ${String(c["maxLength"])} characters`);
  if (c["maxItems"] !== undefined) out.push(`up to ${String(c["maxItems"])} items`);
  if (Array.isArray(c["same_items"])) {
    const n = c["same_items"].length;
    out.push(n === 0 ? "an empty list" : `exactly the ${n === 1 ? "item" : `${n} items`} you approved`);
  }
  if (c["within"] !== undefined) out.push(`inside the folder ${String(c["within"])}`);
  if (c["host"] !== undefined) out.push(`only to ${list(c["host"])}`);
  if (c["pattern"] !== undefined) out.push("in a set format");
  if (c["sum_max"] !== undefined) out.push(`adding up to at most ${String(c["sum_max"])}`);
  if (c["count_max"] !== undefined) out.push(`at most ${String(c["count_max"])} times`);
  if (c["required"] === true) out.push("must be sent");
  return out;
}

/** Every argument's limits: [["body", "up to 8 characters"], …]. */
export function limitsInWords(constraints: unknown): [string, string][] {
  if (!constraints || typeof constraints !== "object") return [];
  return Object.entries(constraints as Record<string, C>)
    .map(([arg, c]) => [arg, limitPhrases(c ?? {}).join(", ")] as [string, string])
    .filter(([, words]) => words !== "");
}
