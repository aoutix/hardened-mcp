/* data.ts — typed access to the verdict table.
   Everything here was produced by the shipping engine: scripts/gen-fixtures.mjs runs the
   repo's hostile test upstreams through the real decide(), classify(), findInjection() and
   scan(), and writes the result to verdicts.json. Nothing in this file decides anything. */

import raw from "./verdicts.json";
import type { Effect, Verdict } from "../console/Badge";

export type PolicyId = "defaults" | "example";
export type Posture = "read-only" | "approve-writes" | "locked";

export interface Tool {
  name: string;
  localName: string;
  displayName: string;
  upstream: string;
  note: string;
  args: Record<string, unknown>;
  rawDescription: string;
  advertisedDescription: string;
  injection: { id: string; label: string }[] | null;
  annotations: Record<string, unknown>;
  classifications: Record<PolicyId, { effect: Effect; source: string }>;
  nameProblem: string | null;
  collidesWith: string | null;
  withheld: boolean;
  withheldReason: string | null;
}

export interface Decision {
  kind: Verdict;
  ruleId: string;
  reason: string;
  agentReason: string | null;
  effect: Effect;
}

export interface Finding {
  ruleId: string;
  severity: "high" | "medium" | "low";
  title: string;
  message: string;
  fix: string;
}

export interface AuditRecord {
  ts: string;
  seq: number;
  actor: string;
  component: string;
  tool: string;
  effect: string | null;
  decision: string;
  rule_id: string;
  reason: string;
  outcome: string;
  prev_hash: string;
  hash: string;
  approval_id?: string;
  args_hash?: string;
  args_redacted?: Record<string, unknown>;
}

const data = raw as unknown as {
  generated: string;
  policies: Record<PolicyId, { label: string; rules: PolicyRule[]; source: string | null }>;
  policy: {
    onUnclassified: string;
    toolBudget: number;
    approvals: { ttlSeconds: number; singleUse: boolean };
    audit: { hashChain: boolean };
  };
  postures: Posture[];
  surface: Tool[];
  verdicts: Record<string, Decision>;
  scan: { ok: boolean; counts: Record<string, number>; findings: Finding[] };
  audit: AuditRecord[];
};

export interface PolicyRule {
  id: string;
  match: string;
  effect: Effect;
  decision: Verdict;
  reason: string | null;
}

export const TOOLS = data.surface;
export const POSTURES = data.postures;
export const POLICIES = data.policies;
export const POLICY_META = data.policy;
export const FINDINGS = data.scan.findings;
export const AUDIT = data.audit;
export const GENERATED = data.generated;

/* The one lookup the demo makes. Every verdict shown on this site comes through here. */
export function verdictFor(
  policy: PolicyId,
  posture: Posture,
  localName: string,
  exposed: boolean
): Decision {
  const key = `${policy}|${posture}|${localName}|${exposed ? "on" : "off"}`;
  const d = data.verdicts[key];
  if (!d) throw new Error(`no verdict recorded for ${key}`);
  return d;
}

export function toolByName(name: string): Tool {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no such tool in the fixture: ${name}`);
  return t;
}

/* Which of the five gates refused, named from the rule id the engine attributed. */
export function gateOf(ruleId: string): { n: number; gate: string } {
  if (ruleId.startsWith("exposure.")) return { n: 1, gate: "Exposure switch" };
  if (ruleId.startsWith("tenant.")) return { n: 2, gate: "Tenant integrity" };
  if (ruleId === "defaults.on_unclassified") return { n: 3, gate: "Classification" };
  if (ruleId === "defaults.mode") return { n: 5, gate: "Posture fallback" };
  return { n: 4, gate: "Rules, first match wins" };
}
