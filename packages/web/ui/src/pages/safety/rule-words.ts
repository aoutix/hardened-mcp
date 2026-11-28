/*
 * The scanner's rules in plain words, for the places a person meets them
 * outside the Safety page (Test it, mostly). Test it hands findings over as
 * "<rule title>. <message>" with no rule id, so the rule is recognised by the
 * title the scanner gives it (packages/scanner/src/rules.ts). Plain data only,
 * so vitest can load it under node.
 */

export interface RuleWords {
  /** The scanner's rule id, kept for the Details line. */
  id: string;
  /** What it means, for someone who has never seen a policy file. */
  plain: string;
  /** Findings that describe how inputs are shaped, not something to act on now. */
  quiet?: boolean;
}

const BY_TITLE: Record<string, RuleWords> = {
  "Write reachable without approval": { id: "HMCP001", plain: "This tool can change or delete things without asking you first." },
  "Bounded write with unbounded arguments": {
    id: "HMCP001",
    plain: "A rule limits some of this tool's inputs, but lets the others through unchecked."
  },
  "Argument bound names an argument that does not exist": {
    id: "HMCP001",
    plain: "A rule limits an input this tool doesn't have, so the limit guards nothing."
  },
  "Tenant scoping not enforced": { id: "HMCP002", plain: "This tool lets your AI choose whose data it reads, so it could reach another customer's data." },
  "List operation without a result ceiling": { id: "HMCP003", plain: "This tool can send back an unlimited amount of data in one go." },
  "Secret in the generated tool surface": {
    id: "HMCP004",
    plain: "A key or password appears in this server's own text, which your AI would read. Treat it as leaked and replace it."
  },
  "Prompt injection in tool text": { id: "HMCP005", plain: "This tool's description contains text that tries to give your AI orders." },
  "Overly permissive input schema": { id: "HMCP006", plain: "An input accepts free-form text or lists with no size limit.", quiet: true },
  "Egress target not permitted by policy": {
    id: "HMCP007",
    plain: "This server's address isn't in your allowed addresses, so calls to it would be refused."
  },
  "Tool set is hard to review or to tell apart": {
    id: "HMCP009",
    plain: "This server offers a lot of tools, or tools whose names are easy to mix up."
  },
  "Audit trail is missing or weakened": { id: "HMCP010", plain: "The activity log is off, or could be edited without leaving a trace." }
};

/** A Test it finding ("<title>. <message>") split into the rule, its plain words and the scanner's own text. */
export function ruleOfFinding(message: string): { rule: RuleWords | null; technical: string } {
  for (const [title, rule] of Object.entries(BY_TITLE)) {
    if (message === title || message.startsWith(`${title}.`)) return { rule, technical: message };
  }
  return { rule: null, technical: message };
}
