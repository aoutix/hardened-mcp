import { createInterface } from "node:readline/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  ApprovalStore,
  AuditLog,
  TOOL_RULE_CLEAR,
  TOOL_RULE_SET,
  TOOL_RULE_UPDATE,
  clearToolRule,
  parseToolRuleDraft,
  policyDigest,
  previewClearToolRule,
  previewToolRule,
  requiredInputsCaught,
  ruleToYaml,
  writeToolRule,
  type ArgConstraint,
  type DecisionKind,
  type Effect,
  type ToolInventoryRow
} from "hmcp-core";
import { loadGatewayConfig } from "./config.js";

/**
 * Setting a tool's rule from a terminal: what it is, what happens when it is
 * called, and the bounds that qualify it.
 *
 * The console's dialog asks the same questions behind a form. This exists for
 * the same reason `hmcp-gateway exposure` does: the person who owns the machine
 * should not need a browser, and in an incident the console may be the thing
 * that is down.
 *
 * Unlike `exposure`, this never connects an upstream. The tool names come from
 * what a *running* gateway published into the approvals database -- the same
 * source the console reads. Spawning an upstream to find out what it offers,
 * only to write a line into a policy file, would start child processes for a
 * text edit; and a name taken from a gateway that is not running is a rule
 * about a tool nobody serves.
 */

export interface RuleCommandOptions {
  readonly config: string;
  /** Omitted with `list`. */
  readonly tool?: string | undefined;
  readonly effect?: string | undefined;
  readonly decision?: string | undefined;
  readonly reason?: string | undefined;
  /** `body.maxLength=120`, repeatable. */
  readonly bound?: readonly string[] | undefined;
  readonly onViolation?: string | undefined;
  readonly unknownArgs?: string | undefined;
  /** Keep or drop the bounds the governing rule sets. */
  readonly keepBounds?: boolean | undefined;
  readonly dropBounds?: boolean | undefined;
  /** Names the rule whose decision is being reversed. */
  readonly overrideDeny?: string | undefined;
  /** Remove the console's rule and hand the tool back to policy. */
  readonly clear?: boolean | undefined;
  /** List what is unclassified and what the console has set, then stop. */
  readonly list?: boolean | undefined;
  /** Print the rule and the outcome, write nothing. */
  readonly dryRun?: boolean | undefined;
  /** Required for `--effect destructive --decision allow`. */
  readonly yesReally?: boolean | undefined;
  readonly json?: boolean | undefined;
  /** Injected by the CLI; the tests capture it. */
  readonly write?: ((line: string) => void) | undefined;
  /** Injected by the tests in place of a terminal. */
  readonly ask?: ((question: string) => Promise<string>) | undefined;
}

export class RuleCommandError extends Error {}

/**
 * `--bound body.maxLength=120` into a constraint.
 *
 * Only the handful of keys the console's editor offers. `pattern` and `coerce`
 * are refused by the writer itself, with a reason; naming them here would just
 * produce a worse error message than the one it gives.
 */
const BOUND_KEYS = ["max", "min", "maxLength", "maxItems", "sum_max", "count_max", "enum", "optional"] as const;

export function parseBound(
  spec: string,
  into: Record<string, ArgConstraint>
): void {
  const eq = spec.indexOf("=");
  if (eq === -1) throw new RuleCommandError(`--bound wants path.key=value, got ${JSON.stringify(spec)}`);
  const lhs = spec.slice(0, eq);
  const raw = spec.slice(eq + 1);
  const dot = lhs.lastIndexOf(".");
  if (dot === -1) throw new RuleCommandError(`--bound wants path.key=value, got ${JSON.stringify(spec)}`);
  const path = lhs.slice(0, dot);
  const key = lhs.slice(dot + 1);
  if (!(BOUND_KEYS as readonly string[]).includes(key)) {
    throw new RuleCommandError(
      `"${key}" is not a bound this writes. Try one of: ${BOUND_KEYS.join(", ")}.`
    );
  }
  const value =
    key === "enum"
      ? raw.split(",").map((v) => v.trim())
      : key === "optional"
        ? raw !== "false"
        : Number(raw);
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new RuleCommandError(`"${raw}" is not a number, and ${key} wants one`);
  }
  into[path] = { ...(into[path] ?? {}), [key]: value } as ArgConstraint;
}

function operator(): string {
  return process.env["HMCP_ACTOR"] ?? process.env["USER"] ?? "operator";
}

const EFFECTS: { key: string; value: Effect; label: string }[] = [
  { key: "1", value: "read", label: "Only reads or looks things up — nothing it does changes anything." },
  { key: "2", value: "write", label: "Changes or creates something — it writes, sends, updates or adds." },
  { key: "3", value: "destructive", label: "Deletes or removes something, or cannot be undone." }
];

const DECISIONS: { key: string; value: DecisionKind; label: string }[] = [
  { key: "1", value: "allow", label: "Run it — nobody is asked." },
  { key: "2", value: "approve", label: "Ask a human first — every call waits in the approval queue." },
  { key: "3", value: "deny", label: "Never allow it — refused, under a rule you named." }
];

/**
 * What the gateway is serving right now, by the same test the console applies:
 * rows are trusted only when the process that wrote them is one of the running
 * processes of this component (`liveProcesses`), whichever announced last.
 */
function liveSurface(store: ApprovalStore, component: string): ToolInventoryRow[] {
  const rows = store.inventory(component);
  if (rows.length === 0) {
    throw new RuleCommandError(
      `no gateway has published a tool surface for "${component}" yet. Start it once, so it can report ` +
        `what its upstreams offer, and a rule written here can name a tool that exists.`
    );
  }
  const publisher = rows[0]!.pid;
  const live = store.liveProcesses(component).some((p) => p.pid === publisher);
  if (!live) {
    throw new RuleCommandError(
      `no running gateway is announcing itself for "${component}", so the last published tool list cannot ` +
        `be confirmed as current. A rule naming a tool nobody serves reads as a decision and governs nothing.`
    );
  }
  return rows;
}

async function choose<T extends { key: string; label: string }>(
  ask: (q: string) => Promise<string>,
  write: (line: string) => void,
  heading: string,
  options: readonly T[]
): Promise<T> {
  write("");
  write(heading);
  for (const o of options) write(`  ${o.key}) ${o.label}`);
  for (;;) {
    const answer = (await ask("> ")).trim();
    const found = options.find((o) => o.key === answer);
    if (found) return found;
    write(`  ${JSON.stringify(answer)} is not one of ${options.map((o) => o.key).join(", ")}.`);
  }
}

export async function runRuleCommand(options: RuleCommandOptions): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const { config, policy } = loadGatewayConfig(options.config);
  const cwd = dirname(options.config);
  const component = `gateway:${config.name}`;

  if (typeof config.policy !== "string") {
    throw new RuleCommandError(
      `this gateway's policy is written inline in ${options.config}, which is deliberately not reloadable — ` +
        `the rest of that file configures child processes and transports an edit cannot touch. Move the policy ` +
        `into its own file (policy: ./policy.yaml) to set rules from here.`
    );
  }
  /*
   * `policy: ./policy.yaml` is relative to gateway.yaml's own folder, as the
   * gateway reads it, wherever this command is run from -- not to the folder
   * the person happens to be in (`-c .hmcp/gateway.yaml` from the project).
   */
  const policyPath = resolve(cwd, config.policy);
  const store = new ApprovalStore(policy.approvals.store_path, cwd);

  try {
    const rows = liveSurface(store, component);
    const liveTools = rows.map((r) => r.tool);

    if (options.list || !options.tool) {
      listTools(write, component, rows, policy, options);
      return;
    }

    const row = rows.find((r) => r.tool === options.tool);
    if (!row) {
      throw new RuleCommandError(
        `this gateway serves no tool named "${options.tool}". Run "hmcp-gateway tools" to see what it does.`
      );
    }

    const audit = () =>
      new AuditLog({
        config: policy.audit,
        session: `cli:${randomUUID()}`,
        component,
        actor: operator(),
        cwd
      });

    /* ---------------------------------------------------------- reverting */
    if (options.clear) {
      const before = previewClearToolRule({ policy, tool: row.tool });
      if (!before) throw new RuleCommandError(`nothing was set from the console for "${row.tool}"`);
      write(`  removing ${before.removed.id}:`);
      write("");
      for (const line of ruleToYaml(before.removed).split("\n")) write(`  ${line}`);
      write("");
      write(`  after this: ${verdict(before.verdict.kind)}, under "${before.verdict.ruleId}"`);
      if (before.becomesUnclassified) {
        write(`  note: this was the only thing classifying ${row.tool}, so it goes back to being refused.`);
      }
      if (options.dryRun) {
        write("  --dry-run: nothing was written.");
        return;
      }
      const cleared = clearToolRule({
        policyPath,
        tool: row.tool,
        expectedDigest: policyDigest(policy),
        liveTools,
        writesAllowed: config.policy_writes
      });
      if (cleared.kind !== "written") throw new RuleCommandError(cleared.why);
      try {
        audit().appendStrict({
          tool: row.tool,
          effect: cleared.previous?.effect ?? null,
          decision: before.verdict.kind,
          rule_id: TOOL_RULE_CLEAR,
          reason:
            `${row.tool} handed back to policy by ${operator()} via the gateway CLI; rule ` +
            `"${cleared.previous?.id}" removed from ${config.policy}`,
          outcome: "completed",
          args_redacted: {
            op: "cleared",
            tool: row.tool,
            previous: cleared.previous,
            becomes_unclassified: before.becomesUnclassified,
            scope: "all tenants",
            origin: "cli",
            policy_digest_before: cleared.previousDigest,
            policy_digest_after: cleared.digest
          }
        });
      } catch (err) {
        write(`warning: the rule was removed but the audit record failed: ${(err as Error).message}`);
        write(`         it was: ${JSON.stringify(cleared.previous)}`);
      }
      write("");
      write(reloadNote(config.policy_reload, `${row.tool} is back to whatever policy says`));
      return;
    }

    /* ------------------------------------------------------- the two asks */
    const rl =
      options.ask || (options.effect && options.decision) || !process.stdin.isTTY
        ? null
        : createInterface({ input: process.stdin, output: process.stdout });
    const ask = options.ask ?? (rl ? (q: string) => rl.question(q) : null);

    let effect = options.effect as Effect | undefined;
    let decision = options.decision as DecisionKind | undefined;

    try {
      if (!effect || !decision) {
        if (!ask) {
          throw new RuleCommandError(
            `nothing says what "${options.tool}" should do, and this is not an interactive terminal. ` +
              `Pass --effect read|write|destructive and --decision allow|approve|deny.`
          );
        }
        describeTool(write, row);
        if (!effect) effect = (await choose(ask, write, `What does ${row.tool} do?`, EFFECTS)).value;
        if (!decision) {
          decision = (await choose(ask, write, "What should happen when it is called?", DECISIONS)).value;
        }
      }

      /* Bounds: carried unless told otherwise. */
      const explicitBounds: Record<string, ArgConstraint> = {};
      for (const spec of options.bound ?? []) parseBound(spec, explicitBounds);
      const hasExplicit = Object.keys(explicitBounds).length > 0;

      let drop = options.dropBounds === true;
      if (!hasExplicit && !options.keepBounds && !drop) {
        /*
         * The one extra question, and only when there is something to lose.
         * `decide()` takes the bounds from the same rule it takes the decision
         * from, so a rule written above a bounding one unbounds the tool
         * unless its bounds come along. Guessing here is the one thing this
         * must not do.
         */
        const probe = previewToolRule({
          policy,
          draft: { tool: row.tool, effect, decision, actor: operator() },
          liveTools
        });
        if (probe.carriedFrom) {
          if (ask) {
            const keep = (
              await ask(
                `\n"${probe.carriedFrom}" bounds this tool's arguments ` +
                  `(${describeBounds(probe.bounds)}).\nKeep those bounds? [Y/n] `
              )
            )
              .trim()
              .toLowerCase();
            drop = keep === "n" || keep === "no";
          } else if (options.keepBounds === undefined) {
            throw new RuleCommandError(
              `"${probe.carriedFrom}" bounds this tool's arguments (${describeBounds(probe.bounds)}), and ` +
                `this is not an interactive terminal. Pass --keep-bounds to carry them, or --drop-bounds ` +
                `to write a rule without them.`
            );
          }
        }
      }

      const draft = parseToolRuleDraft({
        tool: row.tool,
        effect,
        decision,
        ...(hasExplicit ? { args: explicitBounds } : drop ? { args: {} } : {}),
        ...(options.onViolation ? { on_violation: options.onViolation } : {}),
        ...(options.unknownArgs ? { unknown_args: options.unknownArgs } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
        actor: operator(),
        acknowledged: {
          ...(drop ? { dropBounds: true } : {}),
          ...(options.overrideDeny ? { overrideDeny: options.overrideDeny } : {}),
          ...(options.yesReally ? { destructiveAllow: true } : {})
        }
      });

      const preview = previewToolRule({ policy, draft, liveTools });
      write("");
      write(`  now:        ${describeNow(preview)}`);
      write(`  after this: ${row.tool} is a ${draft.effect} tool and ${verdict(preview.verdict.kind)}`);
      if (preview.bounds) write(`              within bounds: ${describeBounds(preview.bounds)}`);
      if (preview.carriedFrom) write(`  bounds carried from "${preview.carriedFrom}"`);
      if (preview.strandedRule) {
        write(`  note: no tool this gateway serves reaches "${preview.strandedRule}" any more.`);
      }
      if (preview.nameContradiction) write(`  warning: ${preview.nameContradiction}`);
      /*
       * Bounds with no --unknown-args catch every input they don't mention
       * (deny, unless --on-violation approve). A required one is in every
       * call, so the rule would refuse or hold all of them while the line
       * above says the tool runs.
       */
      for (const name of requiredInputsCaught(parseSchema(row.input_schema), preview.rule)) {
        const outcome = preview.rule.unknown_args === "approve" ? "wait for a human" : "be refused";
        write(
          `  warning: ${JSON.stringify(name)} is required and no --bound mentions it, so every call would ` +
            `${outcome} (unknown_args: ${preview.rule.unknown_args}). Bound it too, or pass --unknown-args allow.`
        );
      }
      /*
       * No bounds, yet every argument is caught: a rule written that way is
       * kept, as the console keeps it, and --drop-bounds does not change it
       * (there are no bounds to drop). Said here, not left to the YAML.
       */
      if (Object.keys(preview.rule.args ?? {}).length === 0 && preview.rule.unknown_args !== "allow") {
        const verb = preview.rule.unknown_args === "approve" ? "holds for a human" : "refuses";
        write(
          `  note: this rule has no bounds, and still ${verb} any argument it is sent ` +
            `(unknown_args: ${preview.rule.unknown_args}), as the console keeps it. Pass --unknown-args allow to let them through.`
        );
      }
      write("");
      for (const line of ruleToYaml(preview.rule).split("\n")) write(`  ${line}`);
      write("");
      write(`  to be written to ${policyPath}`);

      if (options.dryRun) {
        write("  --dry-run: nothing was written.");
        return;
      }

      const result = writeToolRule({
        policyPath,
        draft,
        expectedDigest: policyDigest(policy),
        knownToLiveSurface: true,
        liveTools,
        writesAllowed: config.policy_writes,
        overridesAllowed: config.policy_overrides
      });
      if (result.kind !== "written") {
        throw new RuleCommandError(
          result.kind === "stale"
            ? result.why
            : result.why +
              (result.needs === "overrideDeny"
                ? ` Pass --override-deny ${preview.overriddenReason?.ruleId ?? "<rule-id>"} if you meant it.`
                : result.needs === "dropBounds"
                  ? " Pass --drop-bounds if you meant it."
                  : result.needs === "destructiveAllow"
                    ? " Pass --yes-really if you meant it."
                    : "")
        );
      }

      try {
        audit().appendStrict({
          tool: draft.tool,
          effect: draft.effect,
          decision: preview.verdict.kind,
          rule_id: result.action === "update" ? TOOL_RULE_UPDATE : TOOL_RULE_SET,
          reason:
            `${draft.tool} set to ${draft.effect}/${draft.decision} via the gateway CLI by ${operator()}` +
            (draft.reason ? `: ${draft.reason}` : "") +
            `; rule "${result.rule!.id}" written to ${config.policy}` +
            (preview.carriedFrom ? `, carrying the bounds from "${preview.carriedFrom}"` : ""),
          outcome: "completed",
          args_redacted: {
            op: result.action,
            tool: draft.tool,
            effect: draft.effect,
            decision: draft.decision,
            rule_id: result.rule!.id,
            args: result.rule!.args ?? null,
            on_violation: result.rule!.on_violation,
            unknown_args: result.rule!.unknown_args,
            bounds_carried_from: preview.carriedFrom,
            previous: result.previous,
            overrode: preview.overriddenReason,
            acknowledged: draft.acknowledged ?? null,
            stranded: preview.strandedRule,
            loosens: preview.loosens,
            scope: "all tenants",
            origin: "cli",
            policy_digest_before: result.previousDigest,
            policy_digest_after: result.digest
          }
        });
      } catch (err) {
        write(`warning: the rule was written but the audit record failed: ${(err as Error).message}`);
      }

      write(`  written to ${policyPath}`);
      write("");
      write(reloadNote(config.policy_reload, `${draft.tool} is set`));
    } finally {
      rl?.close();
    }
  } finally {
    store.close();
  }
}

function reloadNote(reloads: boolean, what: string): string {
  return reloads
    ? `${what}. A running gateway adopts it within about a second — no restart.`
    : `${what}. This gateway has policy_reload off, so it applies at its next restart.`;
}

/**
 * The upstream's description, shown but never as advice.
 *
 * It is written by the server being gated, it is the text the gateway refused
 * to read as a classification, and on a tool whose description was flagged it
 * is the last thing to put in front of the one reader it could still reach.
 */
function describeTool(write: (line: string) => void, row: ToolInventoryRow): void {
  write(`${row.tool}  (${row.upstream})`);
  if (row.injection) {
    write(`  its description matched ${row.injection}, so it is not printed here.`);
    write(`  Judge it by its name, its schema and its upstream. "hmcp-gateway tools" shows the rest.`);
  } else if (row.raw_description) {
    write(`  its upstream says: ${JSON.stringify(row.raw_description)}`);
    write(`  (a description is not a classification — the server being gated wrote it)`);
  }
}

function describeNow(preview: { current: { kind: string; ruleId: string } }): string {
  if (preview.current.ruleId === "defaults.on_unclassified") {
    return "refused, because nothing classified it";
  }
  if (preview.current.ruleId.startsWith("defaults.")) {
    return `${verdict(preview.current.kind)}, by the posture (no rule matches)`;
  }
  return `${verdict(preview.current.kind)}, under "${preview.current.ruleId}"`;
}

/** The published schema, or nothing when it does not parse: then no warning is better than a wrong one. */
function parseSchema(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function describeBounds(bounds: { paths: readonly string[]; unknownArgs: string } | null): string {
  if (!bounds) return "none";
  const parts: string[] = [];
  if (bounds.paths.length > 0) parts.push(bounds.paths.join(", "));
  if (bounds.unknownArgs !== "allow") parts.push(`an unclaimed argument is ${bounds.unknownArgs}`);
  return parts.join("; ") || "none";
}

function listTools(
  write: (line: string) => void,
  component: string,
  rows: readonly ToolInventoryRow[],
  policy: Parameters<typeof previewToolRule>[0]["policy"],
  options: RuleCommandOptions
): void {
  const unclassified = rows.filter((r) => r.effect === null);
  const set = rows.filter((r) => policy.rules.some((rule) => rule.id === `console-${r.tool}`));

  if (options.json) {
    write(
      JSON.stringify(
        { component, unclassified: unclassified.map((r) => r.tool), set: set.map((r) => r.tool) },
        null,
        2
      )
    );
    return;
  }

  write(`${component}`);
  if (unclassified.length > 0) {
    write(`  ${unclassified.length} tool(s) nothing has classified, so every call to them is refused:`);
    for (const row of unclassified) write(`    ${row.tool}  (${row.upstream})`);
  } else {
    write("  every tool this gateway serves is classified.");
  }
  if (set.length > 0) {
    write("");
    write(`  ${set.length} tool(s) set from the console or this command:`);
    for (const row of set) {
      const rule = policy.rules.find((r) => r.id === `console-${row.tool}`)!;
      write(`    ${row.tool}  ${rule.effect} / ${rule.decision}`);
    }
  }
  write("");
  const example = unclassified[0]?.tool ?? rows[0]?.tool;
  if (example) write(`  Set one:  hmcp-gateway rule ${example} -c ${options.config}`);
}

function verdict(kind: string): string {
  return kind === "allow"
    ? "every call runs"
    : kind === "approve"
      ? "every call waits for a person"
      : "every call is refused";
}

