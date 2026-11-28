import { readFileSync } from "node:fs";
import { isMap, isScalar, isSeq, parseDocument, YAMLSeq, type Document, type Node } from "yaml";
import { canonicalJson } from "./canonical.js";
import { globMatch } from "./glob.js";
import { expandPath, parsePolicy, type EgressConfig, type Policy, type Rule } from "./policy.js";
import {
  assessPolicyChange,
  parsePolicySetting,
  parseRuleInput,
  POLICY_SETTINGS,
  PolicyWriteError,
  ruleToYaml,
  settingLoosens,
  writeAtomically,
  type LoosenAcknowledged,
  type PolicyEditRefusal,
  type PolicyEditStale,
  type PolicyToolRef
} from "./policy-write.js";
import { policyDigest } from "./runtime-state.js";

/**
 * Several policy changes as one edit: what installing a server needs.
 *
 * Adding a server from the console touches the policy in three places at
 * once -- its hosts go into `egress.allow`, `egress.methods` gains POST (an MCP
 * call over HTTP is a POST), and a rule pack classifies the tools the test
 * actually saw. Written as three separate edits, a failure between them leaves
 * a policy that lets the gateway reach a server whose tools nothing
 * classified, or classifies tools it cannot reach; and a gateway reloading in
 * between adopts the half-way state. So they are one text edit, validated
 * whole, graded whole and written once.
 *
 * The edit goes through the YAML document rather than a re-serialisation, so
 * the comments people wrote in policy.yaml survive it. Grading reuses
 * `policy-write.ts` (`settingLoosens`, `assessPolicyChange`) so this path can
 * never call something tightening that the settings page calls loosening.
 */

/** The egress settings a batch may set directly. `allow` and `methods` only grow, through the `*Add` lists. */
export type PolicyBatchEgress = Partial<Omit<EgressConfig, "allow" | "methods">>;

export interface PolicyBatchChanges {
  /** Hosts to add to `egress.allow` (`api.example.com`, `*.example.com`, optionally `:port`). Present ones are skipped. */
  readonly egressAllowAdd?: readonly string[] | undefined;
  /** Methods to add to `egress.methods`, e.g. `["POST"]`. Present ones are skipped. */
  readonly egressMethodsAdd?: readonly string[] | undefined;
  /**
   * Egress settings to set, for a server on this computer or the local
   * network: `{ block_private_ips: false, allow_http: true, allow_ip_literals: true }`.
   */
  readonly egress?: PolicyBatchEgress | undefined;
  /**
   * Rules to write, typically a pack's (`applyPack(...).rules`). A rule whose
   * id is already in the policy replaces it in place; a new one is placed just
   * above the first existing rule whose glob matches its tool, so it actually
   * takes effect (rules are first-match-wins), or at the end when none does.
   * A rule for a tool a person already wrote a literal rule for is skipped and
   * reported -- their choice wins over a pack's.
   */
  readonly rules?: readonly unknown[] | undefined;
  /** One line put above each newly added rule, e.g. "added with GitHub from the catalog". */
  readonly comment?: string | undefined;
  /** The tools a gateway serves (or "Test it" saw), so verdict changes are graded too. */
  readonly tools?: readonly PolicyToolRef[] | undefined;
}

export interface PolicyBatchResult {
  /** The new policy.yaml text. Identical to the input when nothing changed. */
  readonly text: string;
  readonly changed: boolean;
  /** Plain sentences, one per thing that lets more through. Empty when nothing loosens. */
  readonly loosens: string[];
  readonly policy: Policy;
  readonly digest: string;
  readonly previousDigest: string;
  readonly egressAdded: string[];
  readonly methodsAdded: string[];
  readonly rulesAdded: string[];
  readonly rulesReplaced: string[];
  /** Rule ids not written, with why. */
  readonly rulesSkipped: { id: string; why: string }[];
}

const TO_STRING = { lineWidth: 0 } as const;

/** How each egress switch reads to someone who is not a network engineer. */
const EGRESS_WORDS: Record<string, string> = {
  block_private_ips: "Your toolbox may connect to addresses on this computer and your local network",
  allow_http: "Your toolbox may use unencrypted http:// connections",
  allow_ip_literals: "Your toolbox may connect to bare IP addresses, not just names"
};

/**
 * Applies `changes` to a policy file's text. Pure: reads and writes nothing.
 * Throws `PolicyWriteError` when the text is not a valid policy, a change is
 * invalid, or the edited text would not say exactly what was asked.
 */
export function applyPolicyBatch(policyText: string, changes: PolicyBatchChanges): PolicyBatchResult {
  // An empty file is a policy with every default, which is what the loader
  // would make of it given a version; seed one so the edit has a document.
  const source = policyText.trim() === "" ? "version: 1\n" : policyText;
  const doc = parseDocument(source);
  if (doc.errors.length > 0) throw new PolicyWriteError(`the policy is not valid YAML: ${doc.errors[0]!.message}`);
  let before: Policy;
  try {
    before = parsePolicy(doc.toJS(), "policy.yaml");
  } catch (err) {
    throw new PolicyWriteError(`the policy does not validate, so nothing was changed: ${(err as Error).message}`);
  }
  if (!isMap(doc.contents)) throw new PolicyWriteError("the policy file is not a mapping at its top level");

  const egress = planEgress(before, changes);
  const rules = planRules(before, changes);

  const previousDigest = policyDigest(before);
  const unchanged = (): PolicyBatchResult => ({
    text: policyText,
    changed: false,
    loosens: [],
    policy: before,
    digest: previousDigest,
    previousDigest,
    egressAdded: [],
    methodsAdded: [],
    rulesAdded: [],
    rulesReplaced: [],
    rulesSkipped: rules.skipped
  });
  if (!egress.changed && !rules.changed) return unchanged();

  /* ---- edit the document ---- */
  if (egress.changed) editEgress(doc, egress);
  if (rules.changed) editRules(doc, before, rules, changes.comment);

  const text = doc.toString(TO_STRING);
  let after: Policy;
  try {
    after = parsePolicy(parseDocument(text).toJS(), "the edited policy");
  } catch (err) {
    throw new PolicyWriteError(`the change would produce an invalid policy, so nothing was changed: ${(err as Error).message}`);
  }
  // The proof: the file now says exactly what was planned, and nothing else moved.
  const expected: Policy = { ...before, egress: egress.next, rules: rules.next };
  if (canonicalJson(expected) !== canonicalJson(after)) {
    throw new PolicyWriteError("the edit changed something other than what was asked; nothing was changed");
  }

  /* ---- grade ---- */
  const loosens: string[] = [];
  for (const host of egress.allowAdded) loosens.push(`Your toolbox may connect to ${host}`);
  for (const method of egress.methodsAdded) loosens.push(`Your toolbox may send ${method} requests`);
  for (const [key, value] of Object.entries(egress.settings)) {
    const was = (before.egress as Record<string, unknown>)[key];
    if (settingLoosens(`egress.${key}`, was, value)) {
      loosens.push(EGRESS_WORDS[key] ?? `egress.${key} goes from ${JSON.stringify(was)} to ${JSON.stringify(value)}`);
    }
  }
  const tools = changes.tools ?? [];
  loosens.push(...assessPolicyChange(before, { ...before, rules: rules.next }, tools).loosenReasons);
  // A backstop over the whole change, in case the two halves together loosen
  // something neither does alone (or a grade above missed a case).
  const whole = assessPolicyChange(before, after, tools);
  if (whole.loosens && loosens.length === 0) loosens.push(...whole.loosenReasons);

  return {
    text,
    changed: true,
    loosens: [...new Set(loosens)],
    policy: after,
    digest: policyDigest(after),
    previousDigest,
    egressAdded: egress.allowAdded,
    methodsAdded: egress.methodsAdded,
    rulesAdded: rules.added,
    rulesReplaced: rules.replaced,
    rulesSkipped: rules.skipped
  };
}

/* ------------------------------------------------------------------ egress */

interface EgressPlan {
  changed: boolean;
  next: EgressConfig;
  allowAdded: string[];
  methodsAdded: string[];
  settings: Record<string, unknown>;
}

function planEgress(before: Policy, changes: PolicyBatchChanges): EgressPlan {
  const next: EgressConfig = { ...before.egress, allow: [...before.egress.allow], methods: [...before.egress.methods] };
  const allowAdded: string[] = [];
  for (const raw of changes.egressAllowAdd ?? []) {
    const host = raw.trim();
    if (host === "" || /[\s/@]/.test(host)) throw new PolicyWriteError(`"${raw}" is not a host name that egress.allow can hold`);
    if (next.allow.some((h) => h.toLowerCase() === host.toLowerCase())) continue;
    next.allow.push(host);
    allowAdded.push(host);
  }
  const methodsAdded: string[] = [];
  for (const raw of changes.egressMethodsAdd ?? []) {
    const method = raw.trim().toUpperCase();
    if (!/^[A-Z]{1,16}$/.test(method)) throw new PolicyWriteError(`"${raw}" is not an HTTP method`);
    if (next.methods.some((m) => m.toUpperCase() === method)) continue;
    next.methods.push(method);
    methodsAdded.push(method);
  }
  // Checked against the settings page's own schemas, so this path accepts
  // nothing the console could not set one at a time.
  if (allowAdded.length > 0) parsePolicySetting("egress.allow", next.allow);
  if (methodsAdded.length > 0) parsePolicySetting("egress.methods", next.methods);

  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes.egress ?? {})) {
    if (value === undefined) continue;
    const path = `egress.${key}`;
    if (key === "allow" || key === "methods" || !Object.hasOwn(POLICY_SETTINGS, path)) {
      throw new PolicyWriteError(`${path} cannot be set here${key === "allow" || key === "methods" ? `; use ${key === "allow" ? "egressAllowAdd" : "egressMethodsAdd"}` : ""}`);
    }
    const parsed = parsePolicySetting(path, value).value;
    if (canonicalJson((before.egress as Record<string, unknown>)[key]) === canonicalJson(parsed)) continue;
    (next as Record<string, unknown>)[key] = parsed;
    settings[key] = parsed;
  }
  const changed = allowAdded.length > 0 || methodsAdded.length > 0 || Object.keys(settings).length > 0;
  return { changed, next, allowAdded, methodsAdded, settings };
}

/** Grows a list in place where it is already written, so its items' comments stay put. */
function growList(doc: Document, path: string[], full: readonly string[], added: readonly string[]): void {
  if (added.length === 0) return;
  const node = doc.getIn(path, true);
  if (isSeq(node)) {
    for (const item of added) node.add(doc.createNode(item));
    return;
  }
  // Absent: write the whole effective list, defaults included. Writing only
  // the additions would *replace* the defaults (GET, HEAD) with them.
  const created = doc.createNode([...full]) as YAMLSeq;
  created.flow = true;
  doc.setIn(path, created);
}

function editEgress(doc: Document, plan: EgressPlan): void {
  if (!doc.has("egress") || !isMap(doc.get("egress", true))) {
    if (doc.has("egress")) throw new PolicyWriteError("egress in the policy file is not a mapping");
    doc.set("egress", doc.createNode({}));
  }
  growList(doc, ["egress", "allow"], plan.next.allow, plan.allowAdded);
  growList(doc, ["egress", "methods"], plan.next.methods, plan.methodsAdded);
  for (const [key, value] of Object.entries(plan.settings)) {
    const node = doc.getIn(["egress", key], true);
    // An existing scalar keeps its node, and with it any comment beside it.
    if (isScalar(node)) node.value = value;
    else doc.setIn(["egress", key], value);
  }
}

/* ------------------------------------------------------------------- rules */

type RuleStep = { kind: "replace"; index: number; rule: Rule } | { kind: "insert"; index: number; rule: Rule };

interface RulesPlan {
  changed: boolean;
  next: Rule[];
  steps: RuleStep[];
  added: string[];
  replaced: string[];
  skipped: { id: string; why: string }[];
}

/** A rule this module may overwrite: one a pack or the console wrote, judged by its id. */
const machineWritten = (rule: Rule): boolean => rule.id.startsWith("pack-") || rule.id.startsWith("console-");
const isLiteral = (match: string): boolean => !/[*?{},[\]]/.test(match);

function planRules(before: Policy, changes: PolicyBatchChanges): RulesPlan {
  const next = [...before.rules];
  const steps: RuleStep[] = [];
  const added: string[] = [];
  const replaced: string[] = [];
  const skipped: { id: string; why: string }[] = [];
  const seen = new Set<string>();

  for (const input of changes.rules ?? []) {
    const id = typeof (input as { id?: unknown })?.id === "string" ? (input as { id: string }).id : undefined;
    const existingIndex = id === undefined ? -1 : next.findIndex((r) => r.id === id);
    const existing = existingIndex === -1 ? undefined : next[existingIndex];
    let rule: Rule;
    try {
      rule = parseRuleInput(input, existing);
    } catch (err) {
      throw new PolicyWriteError(`${id ? `rule "${id}": ` : ""}${(err as Error).message}`);
    }
    if (seen.has(rule.id)) throw new PolicyWriteError(`rule "${rule.id}" is given twice`);
    seen.add(rule.id);
    if (!isLiteral(rule.match)) {
      throw new PolicyWriteError(`rule "${rule.id}" matches "${rule.match}", a pattern; a batch writes rules for exact tool names only`);
    }

    if (existing) {
      if (!machineWritten(existing)) {
        skipped.push({ id: rule.id, why: `a rule with this id was written by hand, so it is left as it is` });
        continue;
      }
      if (canonicalJson(existing) === canonicalJson(rule)) continue;
      next[existingIndex] = rule;
      steps.push({ kind: "replace", index: existingIndex, rule });
      replaced.push(rule.id);
      continue;
    }
    const handWritten = next.find((r) => r.match === rule.match && !machineWritten(r));
    if (handWritten) {
      skipped.push({ id: rule.id, why: `rule "${handWritten.id}" already decides ${rule.match}, and a person's rule wins` });
      continue;
    }
    // Above the first rule that would otherwise decide this tool, so the new
    // one is the one consulted. No existing rule moves relative to another.
    const at = next.findIndex((r) => globMatch(r.match, rule.match));
    const index = at === -1 ? next.length : at;
    next.splice(index, 0, rule);
    steps.push({ kind: "insert", index, rule });
    added.push(rule.id);
  }
  return { changed: steps.length > 0, next, steps, added, replaced, skipped };
}

function ruleNode(rule: Rule): Node {
  const parsed = parseDocument(ruleToYaml(rule, "")).contents;
  if (!isSeq(parsed) || parsed.items.length !== 1) throw new PolicyWriteError(`could not write rule "${rule.id}"`);
  return parsed.items[0] as Node;
}

function editRules(doc: Document, before: Policy, plan: RulesPlan, comment: string | undefined): void {
  let seq = doc.get("rules", true);
  if (seq === undefined || (isScalar(seq) && seq.value === null)) {
    seq = new YAMLSeq();
    doc.set("rules", seq);
  }
  if (!isSeq(seq)) throw new PolicyWriteError("rules in the policy file is not a list");
  // Steps index into the rule list as it grows, which is the YAML list as long
  // as the two started out the same length -- true unless the file uses
  // anchors or merge keys in its rules, which a person would have to edit.
  if (seq.items.length !== before.rules.length) {
    throw new PolicyWriteError("the rules in this file are not one list entry per rule, so they cannot be edited here");
  }
  // A one-line `rules: []` becomes a block list: rules are read by people.
  seq.flow = false;
  const note = comment?.replace(/[\r\n]+/g, " ").trim();
  for (const step of plan.steps) {
    const node = ruleNode(step.rule);
    if (step.kind === "replace") {
      const old = seq.items[step.index] as Node | undefined;
      if (old?.commentBefore) node.commentBefore = old.commentBefore;
      seq.items[step.index] = node;
    } else {
      if (note) node.commentBefore = ` ${note}`;
      /*
       * The parser hangs a comment above the first entry on the list itself,
       * not on that entry. Inserting a new first entry would leave the comment
       * describing the wrong rule, so it moves down with the entry it was
       * written above.
       */
      if (step.index === 0 && seq.items.length > 0 && seq.commentBefore) {
        const first = seq.items[0] as Node;
        first.commentBefore = first.commentBefore ? `${seq.commentBefore}\n${first.commentBefore}` : seq.commentBefore;
        seq.commentBefore = undefined;
      }
      seq.items.splice(step.index, 0, node);
    }
  }
}

/* ------------------------------------------------------------------- write */

export interface PolicyBatchWrite extends PolicyBatchResult {
  readonly kind: "written" | "unchanged";
}

/**
 * Reads policy.yaml, applies the batch, refuses a loosening that was not
 * acknowledged, and writes the result atomically (temp file and rename, so a
 * gateway polling the file never reads half of it).
 *
 * `expectedDigest`, when given, is the digest the person was shown; a policy
 * changed since is `stale` rather than silently edited on top of.
 */
export function writePolicyBatch(options: {
  readonly policyPath: string;
  readonly changes: PolicyBatchChanges;
  readonly expectedDigest?: string | undefined;
  readonly writesAllowed?: boolean | undefined;
  readonly overridesAllowed?: boolean | undefined;
  readonly acknowledged?: LoosenAcknowledged | undefined;
}): PolicyBatchWrite | PolicyEditRefusal | PolicyEditStale {
  if (options.writesAllowed === false) {
    return {
      kind: "refused",
      why: "this gateway has `policy_writes: false` in its config, so policy may only change with a deployment."
    };
  }
  const full = expandPath(options.policyPath);
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch (err) {
    return { kind: "refused", why: `cannot read ${options.policyPath}: ${(err as Error).message}` };
  }
  let result: PolicyBatchResult;
  try {
    result = applyPolicyBatch(text, options.changes);
  } catch (err) {
    return { kind: "refused", why: (err as Error).message };
  }
  if (options.expectedDigest !== undefined && options.expectedDigest !== result.previousDigest) {
    return {
      kind: "stale",
      expected: options.expectedDigest,
      actual: result.previousDigest,
      why: `${options.policyPath} has changed since it was read. Re-read it and choose again.`
    };
  }
  if (!result.changed) return { kind: "unchanged", ...result };
  if (result.loosens.length > 0) {
    const what = `This loosens the policy: ${result.loosens.join("; ")}`;
    if (options.overridesAllowed === false) {
      return {
        kind: "refused",
        why: `${what}. This gateway has \`policy_overrides: false\`, so the console may tighten its policy but not loosen it.`
      };
    }
    if (!options.acknowledged?.loosens) {
      return { kind: "refused", needs: "loosens", why: `${what}. That has to be confirmed first.` };
    }
  }
  writeAtomically(full, result.text);
  return { kind: "written", ...result };
}
