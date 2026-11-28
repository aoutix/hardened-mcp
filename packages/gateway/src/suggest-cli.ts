import { dirname } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  classifyByName,
  expandPath,
  leafPaths,
  queryAuditLog,
  type ArgConstraint,
  type AuditRecord,
  type Rule
} from "hmcp-core";
import { loadGatewayConfig } from "./config.js";

/**
 * `hmcp-gateway suggest`: what enforcing would have done to the calls that
 * were observed, and a policy that fits them.
 *
 * It reads only records an observing gateway marked, so the history it
 * reasons from is one where nothing was refused and the agent behaved as it
 * does when unobstructed. For each tool that would have waited for a human
 * several times it proposes a rule bounded by what was seen: the ordinary
 * case then runs unasked, and anything outside it still stops for a person.
 *
 * It only ever prints. A proposed permission is something a person reads and
 * pastes; a command that wrote "allow" rules into a policy from a log would
 * be the agent's own behaviour granting itself access.
 */

/** Seen fewer times than this, a call says too little about what is ordinary. */
const MIN_CALLS_TO_SUGGEST = 3;

/** A string argument with at most this many distinct values is treated as a choice. */
const MAX_ENUM_VALUES = 5;
const MAX_ENUM_LENGTH = 40;

const MAX_PAGES = 100;

export interface SuggestCommandOptions {
  readonly config: string;
  /** Only records at or after this ISO timestamp. */
  readonly since?: string | undefined;
  readonly json?: boolean | undefined;
  readonly write?: (line: string) => void;
}

/** A proposed rule, in the shape `policy.yaml` takes. */
export type SuggestedRule = Pick<Rule, "id" | "match" | "decision"> &
  Partial<Pick<Rule, "effect" | "on_violation" | "unknown_args" | "args">>;

export interface ToolObservation {
  readonly tool: string;
  readonly calls: number;
  readonly effect: string | null;
  /** The rule that would have decided it, and its reason, from the newest record. */
  readonly ruleId: string;
  readonly reason: string;
}

export interface Suggestion {
  readonly gateway: string;
  readonly policyFile: string;
  /** What the policy gives a tool nothing classified, which decides how that section reads. */
  readonly onUnclassified: "deny" | "approve";
  /** Whether the policy has any rules yet, which decides how to say where the suggestions go. */
  readonly hasRules: boolean;
  readonly calls: number;
  readonly from: string | null;
  readonly to: string | null;
  readonly wouldRun: number;
  readonly wouldAsk: number;
  readonly wouldRefuse: number;
  readonly unclassified: readonly ToolObservation[];
  readonly refused: readonly ToolObservation[];
  readonly asked: readonly (ToolObservation & { readonly suggested: boolean; readonly why: string })[];
  readonly rules: readonly SuggestedRule[];
  /** One line per suggested rule saying what it was derived from. */
  readonly notes: Readonly<Record<string, string>>;
}

const UNCLASSIFIED_RULE = "defaults.on_unclassified";
const POSTURE_RULE = "defaults.mode";

/** A value the log does not actually hold: redacted, or cut short. */
function unknownValue(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith("[redacted") || value.includes("…[truncated"));
}

const nice = (n: number): number => {
  const steps = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 65536];
  return steps.find((s) => s >= n) ?? n;
};

/** `items[3].qty` as the pattern a bound is written against: `items[].qty`. Null if a key cannot be written. */
function pattern(path: readonly (string | number)[]): string | null {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += "[]";
    else {
      if (/[.[\]]/.test(seg) || seg.length === 0) return null;
      out += out.length === 0 ? seg : `.${seg}`;
    }
  }
  return out;
}

/**
 * Bounds that every observed call satisfies, as tight as the evidence
 * supports and no tighter. Returns null when some argument cannot be named
 * in a bound at all, in which case no rule should be proposed.
 */
function boundsFor(samples: readonly Record<string, unknown>[]): { args: Record<string, ArgConstraint>; note: string } | null {
  const seen = new Map<string, { values: unknown[]; calls: Set<number> }>();
  for (const [i, args] of samples.entries()) {
    for (const leaf of leafPaths(args)) {
      const spec = pattern(leaf.path);
      if (spec === null) return null;
      const entry = seen.get(spec) ?? { values: [], calls: new Set<number>() };
      entry.values.push(leaf.value);
      entry.calls.add(i);
      seen.set(spec, entry);
    }
  }

  const args: Record<string, ArgConstraint> = {};
  const said: string[] = [];
  for (const [spec, { values, calls }] of [...seen].sort(([a], [b]) => a.localeCompare(b))) {
    // An argument some calls left out must be allowed to be left out, or the
    // rule would refuse the very calls it was written from. A fanned-out path
    // is already exempt from the presence check.
    const optional = calls.size < samples.length && !spec.includes("[]") ? { optional: true } : {};

    if (values.some(unknownValue)) {
      args[spec] = { ...optional };
      said.push(`${spec} is not in the log (redacted), so it is named but not bounded`);
    } else if (values.every((v) => typeof v === "number")) {
      const max = Math.max(...(values as number[]));
      args[spec] = { max, ...optional };
      said.push(`${spec} was at most ${max}`);
    } else if (values.every((v) => typeof v === "boolean")) {
      const distinct = [...new Set(values as boolean[])].sort();
      args[spec] = { enum: distinct, ...optional };
      said.push(`${spec} was ${distinct.join(" or ")}`);
    } else if (values.every((v) => typeof v === "string")) {
      const strings = values as string[];
      const distinct = [...new Set(strings)].sort();
      const repeats = distinct.length < strings.length;
      if (repeats && distinct.length <= MAX_ENUM_VALUES && distinct.every((v) => v.length <= MAX_ENUM_LENGTH)) {
        args[spec] = { enum: distinct, ...optional };
        said.push(`${spec} was always one of ${distinct.length} value${distinct.length === 1 ? "" : "s"}`);
      } else {
        const longest = Math.max(...strings.map((v) => v.length));
        const maxLength = nice(Math.max(1, longest * 2));
        args[spec] = { maxLength, ...optional };
        said.push(`${spec} was at most ${longest} characters (allowing ${maxLength})`);
      }
    } else {
      // Mixed types, nulls, empty containers: say the argument exists and
      // leave the judgement to whoever reads the rule.
      args[spec] = { ...optional };
      said.push(`${spec} varied in type, so it is named but not bounded`);
    }
  }
  return { args, note: said.join("; ") };
}

function observedRecords(auditPath: string, component: string, since: string | undefined): AuditRecord[] {
  const out: AuditRecord[] = [];
  let cursor: number | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = queryAuditLog(auditPath, {
      component: [component],
      limit: 1000,
      ...(since ? { since } : {}),
      ...(cursor !== undefined ? { beforeSeq: cursor } : {})
    });
    out.push(...result.records.filter((r) => r.observe === true && r.tool !== ""));
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
  }
  return out.reverse();
}

export function buildSuggestion(configPath: string, since?: string): Suggestion {
  const full = expandPath(configPath);
  const base = dirname(full);
  const { config, policy } = loadGatewayConfig(full);
  const records = observedRecords(expandPath(policy.audit.path, base), `gateway:${config.name}`, since);
  const policyFile = typeof config.policy === "string" ? expandPath(config.policy, base) : `${full} (inline policy)`;

  const byTool = new Map<string, AuditRecord[]>();
  for (const r of records) byTool.set(r.tool, [...(byTool.get(r.tool) ?? []), r]);

  const unclassified: ToolObservation[] = [];
  const refused: ToolObservation[] = [];
  const asked: (ToolObservation & { suggested: boolean; why: string })[] = [];
  const rules: SuggestedRule[] = [];
  const notes: Record<string, string> = {};
  const taken = new Set(policy.rules.map((r) => r.id));

  for (const [tool, all] of [...byTool].sort(([a], [b]) => a.localeCompare(b))) {
    for (const kind of ["deny", "approve"] as const) {
      const group = all.filter((r) => r.decision === kind);
      if (group.length === 0) continue;
      const newest = group[group.length - 1]!;
      const seen: ToolObservation = {
        tool,
        calls: group.length,
        effect: newest.effect,
        ruleId: newest.rule_id,
        reason: newest.reason
      };

      if (newest.rule_id === UNCLASSIFIED_RULE) {
        unclassified.push(seen);
        continue;
      }
      if (kind === "deny") {
        refused.push(seen);
        continue;
      }

      let why = "";
      if (newest.rule_id !== POSTURE_RULE) why = `held by rule "${newest.rule_id}", which already says what you want here`;
      else if (newest.effect === "destructive") why = "destructive, so it is left to a person every time";
      else if (group.length < MIN_CALLS_TO_SUGGEST) why = "seen too few times to say what is ordinary";
      else if (/[*?{},]/.test(tool)) why = "its name contains pattern characters, so write the rule by hand";

      const bounds = why ? null : boundsFor(group.map((r) => r.args_redacted ?? {}));
      if (!why && bounds === null) why = "an argument name cannot be written as a bound";

      if (bounds) {
        let id = `suggested-${tool}`;
        while (taken.has(id)) id += "-2";
        taken.add(id);
        rules.push({
          id,
          match: tool,
          ...(newest.effect ? { effect: newest.effect } : {}),
          decision: "allow",
          on_violation: "approve",
          unknown_args: "deny",
          args: bounds.args
        });
        notes[id] = `${group.length} calls. ${bounds.note || "It was called with no arguments"}.`;
      }
      asked.push({ ...seen, suggested: bounds !== null, why: bounds ? "a bounded rule is suggested below" : why });
    }
  }

  return {
    gateway: config.name,
    policyFile,
    onUnclassified: policy.defaults.on_unclassified,
    hasRules: policy.rules.length > 0,
    calls: records.length,
    from: records[0]?.ts ?? null,
    to: records[records.length - 1]?.ts ?? null,
    wouldRun: records.filter((r) => r.decision === "allow").length,
    wouldAsk: records.filter((r) => r.decision === "approve").length,
    wouldRefuse: records.filter((r) => r.decision === "deny").length,
    unclassified,
    refused,
    asked,
    rules,
    notes
  };
}

const times = (n: number): string => `${n} time${n === 1 ? "" : "s"}`;

export async function runSuggestCommand(options: SuggestCommandOptions): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const s = buildSuggestion(options.config, options.since);

  if (options.json) {
    write(JSON.stringify(s, null, 2));
    return;
  }

  if (s.calls === 0) {
    write(`No observed calls yet for gateway "${s.gateway}".`);
    write("");
    write(`A gateway records them while its policy says "enforcement: observe" (${s.policyFile}).`);
    write("Run it that way for a while, use your agent as you normally would, then run this again.");
    return;
  }

  write(`Observed ${s.calls} calls through gateway "${s.gateway}", ${s.from} to ${s.to}.`);
  write("All of them ran. Had the policy been enforced:");
  write(`  ${String(s.wouldRun).padStart(5)}  would have run`);
  write(`  ${String(s.wouldAsk).padStart(5)}  would have waited for a human`);
  write(`  ${String(s.wouldRefuse).padStart(5)}  would have been refused`);

  if (s.unclassified.length > 0) {
    write("");
    write(
      s.onUnclassified === "deny"
        ? "NOT CLASSIFIED -- nothing says what these do, so enforcement would refuse every call to them."
        : "NOT CLASSIFIED -- nothing says what these do, so enforcement would ask you about every call to them."
    );
    write("Say what each one is, once:");
    for (const t of s.unclassified) {
      const guess = classifyByName(t.tool);
      write(`  ${t.tool.padEnd(40)} called ${times(t.calls)}`);
      write(`      hmcp-gateway rule ${t.tool}${guess ? `      # its name reads as ${guess}` : ""}`);
    }
  }

  if (s.refused.length > 0) {
    write("");
    write("REFUSED BY POLICY -- change the rule named if these should run:");
    for (const t of s.refused) {
      write(`  ${t.tool.padEnd(40)} called ${times(t.calls)}   ${t.ruleId}: ${t.reason}`);
    }
  }

  if (s.asked.length > 0) {
    write("");
    write("WOULD HAVE ASKED YOU:");
    for (const t of s.asked) write(`  ${t.tool.padEnd(40)} ${times(t.calls).padEnd(10)} ${t.why}`);
  }

  if (s.rules.length > 0) {
    write("");
    write(
      s.hasRules
        ? `SUGGESTED RULES -- add these above the existing rules in ${s.policyFile}`
        : `SUGGESTED RULES -- replace the "rules: []" line in ${s.policyFile} with this`
    );
    write("# Each lets calls like the ones observed run without asking, and still sends");
    write("# anything outside them to a human. They are drawn from what your agent did,");
    write("# not from what it should do: read every bound before adopting it.");
    write("rules:");
    for (const rule of s.rules) {
      write(`  # ${rule.match}: ${s.notes[rule.id]}`);
      for (const line of stringifyYaml([rule]).trimEnd().split("\n")) write(`  ${line}`);
      write("");
    }
    write("# end of suggested rules");
  }

  write("");
  write(`When the policy says what you want, set "enforcement: enforce" in ${s.policyFile}.`);
  write("A running gateway picks that up without a restart.");
}
