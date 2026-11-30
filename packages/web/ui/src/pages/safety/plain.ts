import type { Finding, ScanGap } from "../../api";
import type { Nav } from "../../router";
import { pageHref } from "../../router";

/**
 * The scanner writes for someone editing YAML. These helpers turn its fix
 * text and locations into words for someone using the console, and point
 * each finding at the screen where it is fixed.
 */

/* Whole sentences the scanner uses verbatim, rewritten. Checked first. */
const SENTENCES: [RegExp, string][] = [
  [/^Set audit\.enabled to true\.?$/, "Turn the activity log on in Protection settings."],
  [/^Set audit\.hash_chain to true\.?$/, "Turn on the activity log's tamper check in Protection settings."],
  [/^Set approvals\.mode to "both".*$/, "Let calls that ask first reach a person, or set how careful the toolbox is to “Only let it look”."],
  [/^Disable the tools an agent does not need, or raise tool_budget deliberately\.?$/, "Turn off the tools your AI app does not need, or raise the tool limit on purpose."],
  [/^Deny this tool in policy, or let the gateway strip the description before advertising it\.?$/, "Block this tool, or let the toolbox remove the hidden text before your AI app sees it."],
  [/^Fix the description where it is declared, or deny the tool in policy\.?$/, "Fix the description where the tool is defined, or block the tool."],
  [/^Add a maxLength\.?$/, "Set a maximum length for this input."],
  [/^Add a maxItems\.?$/, "Set a maximum number of items for this input."],
  [/^Give the field an explicit type\.?$/, "Say what kind of value this input takes."],
  [/^Use https\.?$/, "Use a secure (https) address."],
  [/^Set a full https:\/\/ base URL\.?$/, "Use a full, secure (https) address for the server."]
];

/* Policy-file words, in the order they must be replaced (longest first). */
const TERMS: [RegExp, string][] = [
  [/decision: approve \(or deny\)/g, "“Asks you first” (or “Blocked”)"],
  [/decision: approve/g, "“Asks you first”"],
  [/decision: deny/g, "“Blocked”"],
  [/on_violation: approve/g, "“ask you when inputs break the limits”"],
  [/unknown_args: deny/g, "“block inputs no limit mentions”"],
  [/argument bounds/g, "input limits"],
  [/tenantParams/g, "the customer fields the toolbox fills in"],
  [/a tenant block/g, "customer separation"],
  [/paginationCap/g, "a result cap"],
  [/egress\.max_body_bytes/g, "the largest allowed answer size in network limits"],
  [/egress\.allow_http/g, "“Allow plain http” in network limits"],
  [/egress\.allow/g, "the allowed addresses in network limits"],
  [/tool_budget/g, "the tool limit"],
  [/\bin policy\b/g, "in your protection settings"],
  [/\bthe policy\b/g, "your protection settings"],
  [/\bpolicy rule\b/g, "rule"],
  [/\bupstream\b/g, "connected server"],
  [/\bagent\b/g, "AI app"],
  [/ - /g, "; "]
];

/** Removes anything that reads as a terminal command or flag. */
function stripCli(s: string): string {
  return s
    .replace(/`?(?:npx\s+)?hmcp(?:-gateway)?\s[^`.;]*`?/g, "")
    .replace(/\s--[a-z][\w-]*/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function plainFix(fix: string): string {
  const text = stripCli(fix);
  for (const [re, plain] of SENTENCES) if (re.test(text)) return plain;
  let out = text;
  for (const [re, plain] of TERMS) out = out.replace(re, plain);
  return out;
}

/** The scanner's own message, with CLI mentions removed and its jargon swapped for the console's words. */
export function plainMessage(m: string): string {
  return stripCli(m)
    .replace(/\b(?:an |the )?upstream MCP server's advertised text\b/g, "the connected server's own text")
    .replace(/\bthe model's context\b/g, "what the AI reads")
    .replace(/\bupstream\b/g, "connected server")
    .replace(/\bagent\b/g, "AI app");
}

/** Where a finding sits: a tool, or a setting. */
export function whereOf(f: Finding): { tool: string | null; setting: string | null } {
  const path = f.location.path;
  if (!path) return { tool: null, setting: null };
  const parts = path.split(".");
  const head = parts[0]!;
  if (["policy", "api", "audit", "approvals", "egress", "tenant"].includes(head) || parts.length < 2) {
    return { tool: null, setting: path };
  }
  // Tool paths are `<server>.<tool>.<field>`, or `tools.<tool>` for the tool-set check.
  return { tool: parts[1] ?? null, setting: parts.slice(2).join(".") || null };
}

/** The screen that fixes a finding, with a button label naming it. */
export function fixTarget(f: Finding, nav: Nav): { href: string; label: string } | null {
  const { tool, setting } = whereOf(f);
  const toTool = (label: string) => ({ href: pageHref(nav, "/tools", tool ? { tool } : {}), label: tool ? label : "Open tools" });
  const toSettings = (section: string, label: string) => ({ href: pageHref(nav, "/protection", { section }), label });
  switch (f.ruleId) {
    case "HMCP001":
      return setting?.startsWith("policy.rules.") ? toSettings("rules", "Edit this rule") : toTool("Review this tool");
    case "HMCP002":
      return toSettings("customers", "Open customer settings");
    case "HMCP003":
    case "HMCP004":
    case "HMCP005":
    case "HMCP006":
      return toTool("Review this tool");
    case "HMCP007":
      return toSettings("network", "Open network limits");
    case "HMCP009":
      return tool ? toTool("Review this tool") : { href: pageHref(nav, "/tools"), label: "Open tools" };
    case "HMCP010":
      return setting === "approvals.mode"
        ? toSettings("approvals", "Open approval settings")
        : toSettings("activity-log", "Open activity log settings");
    default:
      return null;
  }
}

/* What each blind spot means to a reader, by the scanner's field name. */
const GAP_PLAIN: Record<string, { title: string; explain: string }> = {
  hasPaginationCap: {
    title: "Whether list tools cap their results",
    explain: "Tools connected this way do not say whether they limit how many results they return, so the result-cap check had nothing to look at."
  },
  tenantParams: {
    title: "Which input names the customer",
    explain:
      "Only tools built from an API description say which input carries the customer. Customer separation in your settings was still checked, but not each tool's inputs."
  },
  "method / path": {
    title: "The web address each tool calls",
    explain:
      "Tools connected this way have no web address of their own, so per-call checks on them could not run. The connected servers' addresses were still checked against your network limits."
  }
};

export function plainGap(g: ScanGap): { title: string; explain: string; rules: string[] } {
  const known = GAP_PLAIN[g.field];
  // HMCP008 was retired; listing it would point at a check that no longer exists.
  const rules = g.rules.filter((r) => r !== "HMCP008");
  return known ? { ...known, rules } : { title: g.field, explain: g.why, rules };
}
