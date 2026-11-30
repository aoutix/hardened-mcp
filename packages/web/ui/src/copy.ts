/**
 * The console's plain vocabulary, in one place.
 *
 * Every page takes its words for decisions, effects and modes from here, so a
 * term reads the same everywhere and a rename happens once. Technical names
 * (YAML keys, rule ids) are kept beside the plain words, for the small mono
 * secondary text and the "?" popovers, never as the main label.
 */

export type Decision = "allow" | "approve" | "deny";
export type Effect = "read" | "write" | "destructive";
export type Outcome = "completed" | "denied" | "pending-approval" | "error" | "relayed";
export type Enforcement = "enforce" | "observe";
export type Stance = "read-only" | "approve-writes" | "locked";
export type Tone = "ok" | "warn" | "bad" | "neutral";

/** What a decision means to the person reading it. */
export const DECISION: Record<Decision, { label: string; tone: Tone; short: string }> = {
  allow: { label: "Runs freely", tone: "ok", short: "Ran" },
  approve: { label: "Asks you first", tone: "warn", short: "Asked" },
  deny: { label: "Blocked", tone: "bad", short: "Blocked" }
};

/** What a tool does to the world. `null` means nobody has said yet. */
export const EFFECT: Record<Effect | "unknown", { label: string; explain: string }> = {
  read: { label: "Looks only", explain: "Reads information and changes nothing." },
  write: { label: "Makes changes", explain: "Creates or edits something, such as a file or a record." },
  destructive: { label: "Deletes", explain: "Removes or overwrites something that may not come back." },
  unknown: { label: "Not labelled yet", explain: "Nobody has said what this tool does, so it is treated with care." }
};

/** How a logged call ended. */
export const OUTCOME: Record<Outcome, { label: string; tone: Tone }> = {
  completed: { label: "Done", tone: "ok" },
  denied: { label: "Blocked", tone: "bad" },
  "pending-approval": { label: "Waiting for you", tone: "warn" },
  error: { label: "Failed", tone: "bad" },
  // Checked by the Claude Code guard and handed back to Claude Code to run.
  relayed: { label: "Let through", tone: "ok" }
};

/** What a verdict was decided by, in the order the gateway checks. */
export const VERDICT_KIND: Record<string, string> = {
  "exposure.disabled": "Tool is turned off",
  "tenant.on_mismatch": "Wrong customer",
  "tenant.required": "No customer named",
  "defaults.on_unclassified": "Tool not labelled yet",
  "defaults.mode": "How careful the toolbox is",
  "gateway.unknown-tool": "Unknown tool",
  rule: "A rule you set"
};

export const MODE: Record<Enforcement, { label: string; explain: string; tone: Tone }> = {
  enforce: { label: "Protecting", explain: "Rules are applied: blocked calls stop, and some calls wait for you.", tone: "ok" },
  observe: {
    label: "Watch-only",
    explain: "Every call runs. The log records what would have been blocked or held.",
    tone: "bad"
  }
};

export const STANCE: Record<Stance, { label: string; explain: string }> = {
  // The same names the Protection page uses (UT5).
  "read-only": { label: "Only let it look", explain: "Tools that look run. Anything that changes or deletes is blocked." },
  "approve-writes": {
    label: "Ask before changes",
    explain: "Tools that look run. Changes and deletes wait for you to approve."
  },
  locked: { label: "Lock everything", explain: "Every call is blocked unless a rule lets it through." }
};

/** Plain label for a decision string from the API; unknown values pass through. */
export function decisionLabel(d: string): string {
  return (DECISION as Record<string, { label: string }>)[d]?.label ?? d;
}

/** Plain label for an effect; null means unlabelled. */
export function effectLabel(e: string | null | undefined): string {
  return (EFFECT as Record<string, { label: string }>)[e ?? "unknown"]?.label ?? e ?? EFFECT.unknown.label;
}

/** Plain label for an audit outcome. */
export function outcomeLabel(o: string): string {
  return (OUTCOME as Record<string, { label: string }>)[o]?.label ?? o;
}

/* --------------------------------------------------------------- glossary */

export interface GlossaryEntry {
  /** The word the console uses. */
  plain: string;
  /** The name in the policy file, the CLI or the docs. Shown small, in mono. */
  technical: string;
  /** One or two sentences a non-technical reader understands. */
  explain: string;
}

/**
 * Every concept the console names, explained once.
 *
 * Keys are stable identifiers for `<Help term="…">`; add, never rename.
 */
export const GLOSSARY = {
  gateway: {
    plain: "Toolbox",
    technical: "gateway",
    explain:
      "The technical name for your toolbox: the checkpoint between your AI app and the tools it uses. Every tool call passes through it, and it decides whether the call runs, waits for you, or is blocked."
  },
  connectedServer: {
    plain: "Connected server",
    technical: "upstream",
    explain: "A server in your toolbox, such as the Files or GitHub server. Your AI app reaches it through the toolbox."
  },
  customer: {
    plain: "Customer",
    technical: "tenant",
    explain:
      "When one toolbox serves several customers, each one's approvals, pre-approvals and switches are kept apart. You choose which customer you are looking at."
  },
  policyFile: {
    plain: "Protection settings file",
    technical: "policy.yaml",
    explain: "The file that holds every rule and setting on the Protection settings page. Your toolbox reads it when it starts and whenever it changes."
  },
  activityLog: {
    plain: "Activity log",
    technical: "audit log",
    explain: "A record of every tool call and every change made here: who asked, what was decided, and how it ended."
  },
  hashChain: {
    plain: "Tamper check",
    technical: "hash chain",
    explain:
      "Each log entry carries a fingerprint of the one before it. If anyone edits or removes an entry, the chain breaks and the integrity check says so."
  },
  fingerprint: {
    plain: "Saved fingerprint",
    technical: "expect-head",
    explain:
      "A copy of the log's latest fingerprint, kept somewhere else. Comparing against it shows whether entries were cut from the end of the log."
  },
  redaction: {
    plain: "Hidden values",
    technical: "redaction",
    explain: "Passwords, keys and similar secrets are replaced with a marker before a call is written to the log, so the log never holds them."
  },
  preApproval: {
    plain: "Pre-approval",
    technical: "standing grant",
    explain:
      "Permission given in advance for a tool to run without asking you, for a limited time or number of uses. It can be revoked at any time."
  },
  watchOnly: {
    plain: "Watch-only",
    technical: "enforcement: observe",
    explain:
      "Nothing is blocked and nothing waits for you; the log notes what would have happened. Use it to see what your rules would do before turning them on."
  },
  protecting: {
    plain: "Protecting",
    technical: "enforcement: enforce",
    explain: "Rules are applied: blocked calls stop and some calls wait for your approval."
  },
  changedTools: {
    plain: "Changed tools",
    technical: "pins / contract change",
    explain:
      "A tool whose name, description or inputs changed since you last reviewed it. A changed tool can mean an update, or someone slipping in new behaviour, so it is held until you accept it."
  },
  killSwitch: {
    plain: "Turn off tool",
    technical: "exposure.disabled",
    explain: "Hides a tool from your AI app and blocks every call to it, even in watch-only mode. Turn it back on at any time."
  },
  defaultStance: {
    plain: "How careful the toolbox is",
    technical: "defaults.mode",
    explain:
      "What happens to a call that no rule mentions: “Only let it look” lets reading tools run, “Ask before changes” holds changes for you, and “Lock everything” blocks it all."
  },
  unknownTools: {
    plain: "Tools not labelled yet",
    technical: "defaults.on_unclassified",
    explain:
      "A tool nobody has marked as looking, changing or deleting. You choose whether such tools are blocked or wait for you."
  },
  limits: {
    plain: "Input limits",
    technical: "bounds / arg constraints",
    explain:
      "Allowed values for a tool's inputs, such as which folders a file tool may touch. A call outside its limits is blocked or waits for you."
  },
  networkLimits: {
    plain: "Network limits",
    technical: "egress",
    explain:
      "Which internet addresses your toolbox may reach for servers on the web (the allowed addresses), and how big or slow those requests may be. A server that runs on your computer is an ordinary program and reaches the internet itself, so these limits don't cover it."
  },
  toolBudget: {
    plain: "Tool limit",
    technical: "tool_budget",
    explain: "The most tools your AI app is shown at once. Fewer tools are easier to review and harder to confuse."
  },
  rule: {
    plain: "Rule",
    technical: "policy rule",
    explain: "A line in your protection settings that says what happens when a matching tool is called."
  },
  approval: {
    plain: "Waiting for you",
    technical: "approval request",
    explain: "A call that your toolbox paused until you approve it or say no. It expires if nobody answers."
  },
  suggestion: {
    plain: "Suggestion",
    technical: "suggestions",
    explain: "A rule proposed from what watch-only mode saw, so you can turn protection on without blocking work you rely on."
  },
  safetyCheck: {
    plain: "Safety check",
    technical: "scan / findings",
    explain: "A review of your toolbox's tools and settings that lists weak spots, how serious each is, and how to fix it."
  },

  /* The order in which the gateway decides a call. The first that answers wins. */
  step1KillSwitch: {
    plain: "1. Is the tool turned off?",
    technical: "exposure.disabled",
    explain: "A tool you turned off is blocked before anything else is checked."
  },
  step2Customer: {
    plain: "2. Is it the right customer?",
    technical: "tenant.on_mismatch / tenant.required",
    explain: "A call for the wrong customer, or for no customer when one is required, is blocked."
  },
  step3Limits: {
    plain: "3. Are the inputs within limits?",
    technical: "arg constraints / on_violation",
    explain: "If a rule sets input limits and the call breaks them, it is blocked or waits for you."
  },
  step4Unlabelled: {
    plain: "4. Has anyone labelled the tool?",
    technical: "defaults.on_unclassified",
    explain: "A tool nobody has labelled is blocked or waits for you, as you choose."
  },
  step5Rule: {
    plain: "5. Does a rule match?",
    technical: "rules[]",
    explain: "The first rule that matches the tool decides: runs freely, asks you first, or blocked."
  },
  step6Stance: {
    plain: "6. How careful is the toolbox?",
    technical: "defaults.mode",
    explain: "If nothing else answered, it comes down to how careful the toolbox is set to be."
  },

  /* Safety check rules. */
  HMCP001: {
    plain: "A change can happen without asking",
    technical: "HMCP001",
    explain:
      "A tool that makes changes or deletes can run without anyone approving it, or its input limits leave gaps. Make it ask first, or tighten its limits."
  },
  HMCP002: {
    plain: "Customers are not kept apart",
    technical: "HMCP002",
    explain: "One customer's calls could reach another customer's data. Turn on customer separation."
  },
  HMCP003: {
    plain: "A list has no size cap",
    technical: "HMCP003",
    explain: "A tool that lists things can return unlimited results, which can leak data or swamp the AI app. Set a maximum."
  },
  HMCP004: {
    plain: "A secret is visible",
    technical: "HMCP004",
    explain: "A password, key or token appears in a tool's name, description or settings, where your AI app can read it."
  },
  HMCP005: {
    plain: "Hidden instructions in a tool description",
    technical: "HMCP005",
    explain:
      "A tool's description contains text aimed at the AI, such as 'ignore your rules'. Your toolbox removes it, but the server sending it deserves a look."
  },
  HMCP006: {
    plain: "A tool accepts any input",
    technical: "HMCP006",
    explain: "A tool's inputs are loosely defined, so the AI can send fields nobody checked. Close the input list or add limits."
  },
  HMCP007: {
    plain: "A server address is outside network limits",
    technical: "HMCP007",
    explain: "A connected server points at an address your network limits do not allow, so its calls will fail or the limits are wrong."
  },
  HMCP008: {
    plain: "Retired check",
    technical: "HMCP008",
    explain: "This check was removed in an earlier version. Old log entries may still mention it."
  },
  HMCP009: {
    plain: "Too many tools, or look-alikes",
    technical: "HMCP009",
    explain: "There are more tools than you can review, or two have names close enough for the AI to mix them up."
  },
  HMCP010: {
    plain: "Activity log is off or weakened",
    technical: "HMCP010",
    explain: "The activity log is turned off, or its tamper check is off, so you could not prove what happened."
  },
  HMCP011: {
    plain: "A tool changed after review",
    technical: "HMCP011",
    explain: "A tool's description or inputs changed since you reviewed it. It is held under Changed tools until you accept it."
  },
  HMCP012: {
    plain: "A result was withheld",
    technical: "HMCP012",
    explain: "A tool's answer contained hidden instructions or a secret, so your toolbox kept it from the AI app."
  },
  mcp: {
    plain: "MCP server",
    technical: "Model Context Protocol (MCP)",
    explain:
      "A small add-on that gives your AI app a set of tools, such as reading your files or opening GitHub issues. MCP is a shared standard, so any AI app can use any of them."
  },
  toolbox: {
    plain: "Toolbox",
    technical: "gateway (~/.hmcp/gateways/<name>)",
    explain:
      "Your AI app connects to one toolbox instead of to each server. The toolbox holds your servers and checks every action before it happens. Technical pages sometimes call it a gateway."
  },
  lockedKey: {
    plain: "Locked key",
    technical: "~/.hmcp/secrets.json",
    explain:
      "A password or key a server needs, kept in a file only your user account can open. Your settings refer to it by name, so the key itself is never shown here or written anywhere else."
  },
  signIn: {
    plain: "Sign in",
    technical: "OAuth 2.1 with PKCE",
    explain:
      "Some services let you sign in on their own website instead of making a key. You approve access there, and the service hands your toolbox a pass that is kept in your locked keys and renewed by itself."
  },
  publicList: {
    plain: "Public server list",
    technical: "MCP Registry (registry.modelcontextprotocol.io)",
    explain:
      "A public directory of MCP servers that anyone can publish to. When you search it, only the words you type are sent. Nobody has checked the servers on it, including us."
  },
  machineCheck: {
    plain: "Computer check",
    technical: "Asks each program which version it is",
    explain:
      "Looks for the free programs servers use to run, such as Node.js and uv, and says which are missing. It only looks; it never installs or changes anything."
  },
  allowedAddresses: {
    plain: "Allowed addresses",
    technical: "egress.allow",
    explain:
      "The web addresses your toolbox may reach when it talks to servers on the web. Anything not on the list is stopped. A server that runs on your computer is an ordinary program with your permissions: it can use the internet directly, and this list doesn't limit it. Only add servers like that if you trust them."
  }
} as const satisfies Record<string, GlossaryEntry>;

export type GlossaryKey = keyof typeof GLOSSARY;

/** The six decision steps, in order, for the "how the checks work" views. */
export const DECISION_STEPS: readonly GlossaryKey[] = [
  "step1KillSwitch",
  "step2Customer",
  "step3Limits",
  "step4Unlabelled",
  "step5Rule",
  "step6Stance"
];

/** Plain title for a scanner rule id; unknown ids pass through. */
export function ruleTitle(ruleId: string): string {
  return (GLOSSARY as Record<string, GlossaryEntry>)[ruleId]?.plain ?? ruleId;
}
