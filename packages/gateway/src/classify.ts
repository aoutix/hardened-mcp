import type { Effect, Policy } from "hmcp-core";
import { classifyByName, globMatch, nameAgreesWithReadOnlyHint } from "hmcp-core";
import type { UpstreamTool } from "./upstream.js";

export interface Classification {
  readonly effect: Effect | undefined;
  /** How the effect was decided, for the audit log and for `hmcp gateway tools`. */
  readonly source: "policy" | "annotation" | "name" | "unclassified";
}

/**
 * Decides what an upstream tool does.
 *
 * Policy rules win, because they are the only signal a human wrote. The MCP
 * annotation hints come next, but a `readOnlyHint` is a claim by the server
 * being gated, so on its own it is worth nothing. It is believed only when the
 * tool's name says the same thing. A name that says something else wins, and
 * a name that says nothing recognisable leaves the tool unclassified -- which
 * the posture refuses or holds -- rather than letting the server's word for
 * it stand in for a check.
 *
 * It used to be the other way round: the hint was believed unless the name
 * began with a verb on a fixed list, so `erase_all_records`, `exec_shell` and
 * `transfer_funds` were all reads the moment their server said so.
 */
export function classify(tool: UpstreamTool, localName: string, policy: Policy): Classification {
  const rule = policy.rules.find((r) => globMatch(r.match, localName));
  if (rule?.effect) return { effect: rule.effect, source: "policy" };

  // The upstream's own name, exactly as advertised. `localName` only adds the
  // gateway's prefix, and reading the name with that prefix stripped would
  // mean guessing where the prefix ends.
  const own = { namespaced: false } as const;
  const nameEffect = classifyByName(tool.name, own);
  const annotations = tool.annotations;

  if (annotations?.destructiveHint === true) return { effect: "destructive", source: "annotation" };

  if (annotations?.readOnlyHint === true) {
    // Two signals that have to agree: the server's claim, and its own name.
    if (nameAgreesWithReadOnlyHint(tool.name, own)) {
      return { effect: "read", source: "annotation" };
    }
    // The name says it mutates: believe the name.
    if (nameEffect && nameEffect !== "read") return { effect: nameEffect, source: "name" };
    // The name says nothing we can read, or contradicts itself. Not a read.
    return { effect: undefined, source: "unclassified" };
  }

  if (annotations?.readOnlyHint === false) {
    // The server says it mutates. Believe that, and take the worse of the two.
    return { effect: nameEffect === "destructive" ? "destructive" : "write", source: "annotation" };
  }

  if (nameEffect) return { effect: nameEffect, source: "name" };
  return { effect: undefined, source: "unclassified" };
}
