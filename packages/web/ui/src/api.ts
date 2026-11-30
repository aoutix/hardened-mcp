/**
 * The typed client.
 *
 * These types mirror the DTOs the backend serialises. They are kept honest by
 * `packages/web/test/api.test.ts`, which asserts on the literal response
 * shapes rather than on the server's own types.
 */

/**
 * The three states the console reports a server's surface in. Deliberately the
 * same three words policy.yaml uses for `defaults.mode`, because a reader who
 * has seen one should recognise the other — but this one is measured, not
 * declared, and the two can legitimately disagree.
 */
export type Reach = "read-only" | "approve-writes" | "locked";

/**
 * A gateway's tool surface is published by a running process, so every number
 * derived from it needs its provenance alongside. "No tools" and "we have not
 * been told" are different claims and the console must not merge them.
 */
export interface Surface {
  live: boolean;
  stale: boolean;
  neverPublished: boolean;
  publishedAt: number | null;
  toolCount: number;
  injectionCount: number;
  hiddenCount: number;
  unclassifiedCount: number;
  /**
   * What the servers offered when they were tested on the way in, shown
   * until the toolbox runs. Read-only: nothing can be switched or ruled on
   * from it. Empty once the toolbox is live.
   */
  provisional?: ProvisionalTool[];
}

/** One tool a server offered when it was tested on the way into a toolbox. */
export interface ProvisionalTool {
  /** As the AI app will see it: <server>__<tool>. */
  name: string;
  upstream: string;
  effect: "read" | "write" | "destructive" | "unknown";
  verdict: "run" | "ask" | "blocked";
  withheld?: string;
}

export interface ServerSummary {
  id: string;
  kind: "gateway";
  label: string;
  ok: boolean;
  error?: string;
  component?: string;
  /** The upstream MCP servers this gateway is configured to front. */
  upstreams?: string[];
  /** The catalog's name for each server it recognises, by id; see ui/src/lib/server-name.ts. */
  displayNames?: Record<string, string>;
  /** `null` when nothing has been published — not zero, which would be a claim. */
  toolCount?: number | null;
  /** Tools its servers offered when tested on the way in, before the toolbox has run. */
  provisionalToolCount?: number;
  /** Which tenant `reach` describes, or null when a request must name one. */
  tenantScope?: string | null;
  tenantRequired?: boolean;
  tenantHint?: string | null;
  surfaceLive?: boolean;
  surfaceStale?: boolean;
  /** `defaults.mode` from the policy: the fallback for an unmatched call. */
  posture?: string;
  /** `observe` means the policy is recorded against calls and not applied. */
  enforcement?: "enforce" | "observe";
  /** What the model can reach, or `null` when the surface is unknown. */
  reach?: Reach | null;
  /** Whether a gateway process is announcing itself for this component. */
  running?: boolean;
  /** Its gateway.yaml: a detail under the name, never the name itself. */
  configPath?: string;
  auditPath?: string;
  /** Served since the route was written; the UI had no type for it. */
  storePath?: string;
  tenantError?: string | null;
}

export interface Finding {
  ruleId: string;
  severity: "high" | "medium" | "low";
  title: string;
  message: string;
  fix: string;
  location: { file: string; path?: string };
}

export interface ToolProtection {
  name: string;
  /** What the model is told, after any rewriting of the upstream's own text. */
  description: string;
  /** What the upstream said. Differs from `description` when it was rewritten. */
  rawDescription: string;
  upstream: string;
  /** `null` when the gateway could not classify it, in which case it is refused. */
  effect: string | null;
  effectSource: string;
  /** Hidden from every tenant by gateway policy, not by one tenant's switch. */
  hiddenByPolicy: boolean;
  injection: string[] | null;
  verdict: { kind: "allow" | "approve" | "deny"; ruleId: string; reason: string };
  verdictStage: string;
  /**
   * The argument bounds between that verdict and a real call. The verdict is
   * computed with no call in mind, so for a bounded tool it is only half the
   * answer: "allowed" means allowed *within these*.
   */
  bounds: {
    ruleId: string;
    paths: string[];
    constraints: Record<string, ArgBound>;
    onViolation: "deny" | "approve";
    unknownArgs: "allow" | "deny" | "approve";
  } | null;
  reclassifiedTo: string | null;
  /** Set when the rule deciding this tool was written from the console. */
  consoleRule: { ruleId: string } | null;
  /** The copied bounds no longer match the rule they were copied from. */
  boundsDrift: { ruleId: string; differences: string[] } | null;
  unreachable: boolean;
  requiresApproval: boolean;
  exposure: {
    disabled: boolean;
    setBy: string | null;
    setAt: number | null;
    reason: string | null;
    /** False when policy refuses the tool anyway, so the switch has nothing to turn on. */
    policyWouldExpose: boolean;
  };
  args: {
    name: string;
    type?: string;
    required: boolean;
    description?: string;
    constrainedByRule: string | null;
    /** The values the upstream said it accepts, or null where it named none. */
    enumValues: string[] | null;
    /** `format`, verbatim. `uri` is the one that says this argument is dialled. */
    format?: string;
    /** What the upstream substitutes when the model supplies nothing. */
    defaultValue: string | null;
    /** That default is an absolute http(s) URL — a destination `policy.egress` does not bound. */
    defaultIsUrl: boolean;
  }[];
  /** `true` closed, `false` explicitly open, `null` the upstream did not say. */
  schemaClosed: boolean | null;
  /**
   * Top-level inputs the rule's limits leave unlimited, when it has limits and
   * lets every other input through. Names only. Empty otherwise.
   */
  unboundedInputs: string[];
  /** The tool accepts inputs its schema doesn't name, so `unboundedInputs` is not the whole list. */
  unboundedOpen: boolean;
  standingGrants: {
    grantId: string;
    reason: string;
    /** Whether it reaches this function at all: its tool and effect. */
    covers: boolean;
    why: string;
    /**
     * The rule's bounds this grant does not bound. A call held over one of
     * them still waits for a person, however well the grant matches.
     */
    heldBounds: string[];
    uses: number;
    maxUses: number | null;
    expiresAt: number;
  }[];
  inputSchema?: unknown;
  activity?: AuditRecord[];
}

export interface PipelineStep {
  step: number;
  title: string;
  detail: string;
  source: string;
}

export interface ServerProtection {
  id: string;
  label: string;
  kind: string;
  /** Which tenant every scoped number below describes. */
  tenant_scope: string;
  /** Whether the request named it, or the console read it from the config. */
  explicitTenant: boolean;
  posture: string;
  reach: Reach | null;
  surface: Surface;
  onUnclassified: string;
  /** `observe` records what policy would do and applies none of it. */
  enforcement: "enforce" | "observe";
  /** What a tool whose advertised contract changed gets: served with a warning, or withheld. */
  onToolChange: "warn" | "deny";
  results: { onInjection: "allow" | "label" | "quarantine"; onSecret: "allow" | "warn" | "quarantine" };
  defaults: { mode: Reach; onUnclassified: "deny" | "approve" };
  /**
   * Whether this gateway's policy file may be written, and the digest every
   * write must be given back. `overrides: false` means the console may
   * tighten but never loosen.
   */
  policyWrite: { ok: boolean; why: string | null; path: string | null; digest: string; overrides: boolean };
  toolBudget: { budget: number; enabled: number; ok: boolean };
  rules: {
    id: string;
    match: string;
    decision: string;
    effect: string | null;
    reason: string | null;
    argConstraints: string[];
    /** What an out-of-bounds call gets: "deny" or "approve". */
    onViolation: string;
    /** What an argument no bound claims gets: "allow", "deny" or "approve". */
    unknownArgs: string;
    matchedTools: string[];
    shadowedBy: string | null;
  }[];
  tenant: {
    field: string;
    aliases: string[];
    sourceKind: string;
    sourceName: string | null;
    sourceProse: string;
    inject: string[];
    onMismatch: string;
    required: boolean;
    resolved: boolean;
    error: string | null;
  } | null;
  egress: {
    allow: string[];
    methods: string[];
    maxBodyBytes: number;
    maxRequestBodyBytes: number;
    timeoutMs: number;
    maxRedirects: number;
    blockPrivateIps: boolean;
    allowHttp: boolean;
    allowIpLiterals: boolean;
  };
  approvals: {
    mode: string;
    ttlSeconds: number;
    singleUse: boolean;
    storePath: string;
    pendingCount: number;
    activeGrantCount: number;
    pendingElsewhere: number;
  };
  audit: {
    enabled: boolean;
    path: string;
    hashChain: boolean;
    recordArgs: boolean;
    redact: string[];
    onFailure: "refuse" | "continue";
    verify: { ok: boolean; written: boolean; count: number; problemCount: number };
  };
  /** Whether a running server is enforcing the configuration shown here. */
  runtime: {
    running: boolean;
    startedAt: number | null;
    /** `null` when nothing is running, so "unknown" stays distinct from "no". */
    policyApplied: boolean | null;
    policyPath: string | null;
  };
  pipeline: PipelineStep[];
  tools: ToolProtection[];
}

export interface Approval {
  id: string;
  createdAt: number;
  expiresAt: number;
  tool: string;
  effect: string | null;
  reason: string;
  actor: string;
  session: string;
  state: string;
  decidedAt: number | null;
  decidedBy: string | null;
  decisionNote: string | null;
  bindingHash: string;
  /** Which argument bounds this call failed, when a bound is why it is held. */
  violations: string[];
  ruleId: string | null;
  policyDigest: string | null;
  args: unknown;
  argsError: string | null;
  /** False for a destructive or unclassified tool: "approve and remember" is not offered. */
  rememberAllowed: boolean;
}

export interface Grant {
  id: string;
  createdAt: number;
  expiresAt: number;
  toolMatch: string;
  effect: string | null;
  constraints: Record<string, unknown>;
  maxUses: number | null;
  uses: number;
  reason: string;
  createdBy: string;
  state: string;
  revokedAt: number | null;
  revokedBy: string | null;
  /** Made by "don't ask again" in an older version: it releases only what it names, so approve a call again to remember it. */
  olderVersion?: boolean;
  warning?: string | null;
}

export interface AuditRecord {
  ts: string;
  seq: number;
  id: string;
  actor: string;
  session: string;
  component: string;
  /** The app that made the call, as it reports itself. Unchecked; absent on older records. */
  client?: { name: string; version?: string };
  tool: string;
  effect: string | null;
  decision: "allow" | "approve" | "deny";
  rule_id: string;
  reason: string;
  tenant: string | null;
  args_hash: string;
  args_redacted: Record<string, unknown> | null;
  upstream: { host: string | null; method: string | null; path: string | null; status: number | null; bytes: number | null} | null;
  outcome: string;
  error: string | null;
  duration_ms: number | null;
  approval_id: string | null;
  grant_id: string | null;
  prev_hash: string;
  hash: string;
  serverId?: string | null;
  attribution?: string;
  /** The call ran in observe mode; `decision` is what policy would have done. */
  observe?: boolean;
}

export interface AuditPage {
  records: AuditRecord[];
  nextCursor: number | null;
  scanned: number;
  malformed: number;
  auditPath?: string;
}

export interface RedactionMeta {
  markers: { marker: string; meaning: string }[];
  note: string;
  grantTtlMaxSeconds: number;
  /** Core's decision and outcome vocabularies, so the filters are not a copy. */
  decisions: { value: string; label: string }[];
  outcomes: { value: string; label: string }[];
  /** What "approve and remember" offers unless the reviewer changes it. */
  rememberDefaults: { ttlSeconds: number; maxUses: number };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra structure some refusals carry, e.g. `{needs: "loosens"}`. */
    readonly detail?: unknown
  ) {
    super(message);
  }

  /** The refusal would be lifted by confirming that the change loosens policy. */
  get needsLoosenAck(): boolean {
    return this.status === 422 && (this.detail as { needs?: string } | undefined)?.needs === "loosens";
  }
}

function csrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)hmcp_csrf=([^;]+)/);
  return match?.[1] ?? "";
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...((init.headers as Record<string, string>) ?? {}) };
  if (init.method && init.method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-HMCP-CSRF"] = csrfToken();
  }
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const error = body?.error ?? { code: "unknown", message: res.statusText };
    throw new ApiError(res.status, error.code, error.message, error.detail);
  }
  return body as T;
}

/**
 * Appends the tenant, when one is being named.
 *
 * Omitted rather than sent empty when it is not, because the two mean
 * different things to the backend: absent lets a single-tenant gateway resolve
 * its own, while a value names one explicitly. A hosted gateway, which resolves
 * per request from the caller's token, refuses the absent case outright rather
 * than guessing — so a page that forgets this gets an error it can show, not a
 * silently wrong scope.
 */
function scoped(path: string, tenant?: string | null): string {
  if (!tenant) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}tenant=${encodeURIComponent(tenant)}`;
}

export interface TenantInfo {
  tenants: string[];
  configured: boolean;
  sourceKind: string | null;
  required: boolean;
  /** Null when a request has to name one. */
  assumed: string | null;
  whyNotAssumed: string | null;
}

/* ------------------------------------------------ overview, findings, policy */

export interface MetricsBucket {
  at: number;
  allow: number;
  approve: number;
  deny: number;
}

export interface ToolCount {
  tool: string;
  count: number;
}

/**
 * How much of the log the aggregate was read from.
 *
 * The audit log is append-only and a bounded read is all the console takes, so
 * every number beside this is a count over a *suffix* of history unless
 * `complete` is true. The overview renders that rather than implying totality.
 */
export interface MetricsCoverage {
  records: number;
  scanned: number;
  malformed: number;
  complete: boolean;
  budget: number;
  oldest: number | null;
  newest: number | null;
}

export interface Metrics {
  window: MetricsWindow;
  bucketMs: number;
  buckets: MetricsBucket[];
  decisions: Record<"allow" | "approve" | "deny", number>;
  /** Calls asking for a tool the toolbox doesn't have; not counted as blocked. */
  unknownTool?: number;
  outcomes: Record<string, number>;
  effects: Record<string, number>;
  refusedTools: ToolCount[];
  busiestTools: ToolCount[];
  /** Null below five samples: fewer than that is not a percentile. */
  duration: { p50: number; p95: number; samples: number } | null;
  queue: { id: string; tool: string; ageMs: number; expiresAt: number }[];
  coverage: MetricsCoverage;
  auditPath: string;
  /** False when `audit.enabled` is off — every count above is then a meaningless zero. */
  auditing: boolean;
}

export type MetricsWindow = "1h" | "24h" | "7d" | "30d" | "all";

/** A `ScanTool` field the published inventory cannot fill, and what it costs. */
export interface ScanGap {
  field: string;
  rules: string[];
  why: string;
}

export interface ScanReport {
  findings: Finding[];
  counts: Record<string, number>;
  ok: boolean;
  scanned: number;
  surface: { live: boolean; stale: boolean; neverPublished: boolean; publishedAt: number | null };
  policyPath: string;
  gaps: ScanGap[];
}

export interface PolicyView {
  path: string;
  /** Null when the file could not be read; `readError` says why. */
  text: string | null;
  readError: string | null;
  policy: Record<string, unknown>;
  /** The digest the running gateway announced, or null if nothing is running. */
  runningDigest: string | null;
  runningPolicyPath: string | null;
}

/** A bound as policy writes it. Only the keys the console's editor offers. */
export interface ArgBound {
  max?: number;
  min?: number;
  maxLength?: number;
  maxItems?: number;
  sum_max?: number;
  count_max?: number;
  enum?: (string | number | boolean)[];
  optional?: boolean;
  /** Present on a hand-written rule; carried over and shown read-only. */
  pattern?: string;
  coerce?: boolean;
  required?: boolean;
}

export interface BoundsView {
  paths: string[];
  constraints: Record<string, ArgBound>;
  onViolation: "deny" | "approve";
  unknownArgs: "allow" | "deny" | "approve";
}

export interface ToolRule {
  id: string;
  match: string;
  effect: string;
  decision: string;
  args?: Record<string, ArgBound>;
  on_violation?: string;
  unknown_args?: string;
  reason?: string;
}

/**
 * What setting a tool's rule would do, before anything is written.
 *
 * Computed by the same function that performs the write, so the outcome shown
 * and the outcome produced cannot differ.
 */
export interface ToolRulePreview {
  rule: ToolRule;
  /** The rule as it will read in the file. Also the fallback: the lines to paste. */
  yaml: string;
  /**
   * The tool's posture afterwards. Deliberately *not* the whole answer: it is
   * computed without arguments, so it ignores bounds. Read it with `bounds`.
   */
  verdict: { kind: string; ruleId: string; reason: string };
  current: { kind: string; ruleId: string; reason: string };
  bounds: BoundsView | null;
  currentBounds: BoundsView | null;
  replaces: ToolRule | null;
  /** The rule that decides the tool today, which this one is placed above. */
  governedBy: string | null;
  governedByConsole: boolean;
  /** The rule the bounds were copied from, when carried rather than chosen. */
  carriedFrom: string | null;
  /** Bounds that exist today and would be gone. Needs an acknowledgement. */
  dropsBounds: string | null;
  /** A rule no served tool reaches any more once this lands. */
  strandedRule: string | null;
  nameContradiction: string | null;
  overridden: string | null;
  /** A written-down refusal this reverses, in the words somebody wrote. */
  overriddenReason: { ruleId: string; decision: string; reason: string } | null;
  loosens: boolean;
  expectedDigest: string;
  policyPath: string | null;
  writable: { ok: boolean; why: string | null };
  overridesAllowed: boolean;
  reloads: boolean;
  approvalsReachable: boolean;
  onUnclassified: "deny" | "approve";
}

export interface ToolRuleResult {
  rule: ToolRule;
  action: "set" | "update";
  digest: string;
  previousDigest: string;
  tenant: string;
  explicitTenant: boolean;
  policyPath: string;
  yaml: string;
  carriedFrom: string | null;
  strandedRule: string | null;
  tool: ToolProtection | null;
  warning: string | null;
}

export interface ClearPreview {
  removed: ToolRule;
  yaml: string;
  verdict: { kind: string; ruleId: string; reason: string };
  current: { kind: string; ruleId: string };
  bounds: BoundsView | null;
  becomesUnclassified: boolean;
  expectedDigest: string;
}

/* ----------------------------------------------- policy settings, rules, file */

/** Every path `PUT policy/setting` accepts. Anything else is refused. */
export type PolicySettingPath =
  | "enforcement"
  | "on_tool_change"
  | "defaults.mode"
  | "defaults.on_unclassified"
  | "results.on_injection"
  | "results.on_secret"
  | "approvals.mode"
  | "approvals.ttl_seconds"
  | "approvals.single_use"
  | "tool_budget"
  | "egress.allow"
  | "egress.methods"
  | "egress.max_body_bytes"
  | "egress.max_request_body_bytes"
  | "egress.timeout_ms"
  | "egress.max_redirects"
  | "egress.block_private_ips"
  | "egress.allow_http"
  | "egress.allow_ip_literals"
  | "audit.enabled"
  | "audit.hash_chain"
  | "audit.record_args"
  | "audit.redact"
  | "audit.on_failure"
  | "tenant.on_mismatch"
  | "tenant.required";

/** Sent only after the person confirmed a change that lets more through. */
export interface LoosenAck {
  loosens?: boolean;
}

export interface PolicySettingResult {
  path: PolicySettingPath;
  before: unknown;
  after: unknown;
  loosens: boolean;
  digest: string;
  previousDigest: string;
  policyPath: string;
  warning: string | null;
}

/** A policy rule in full, as the policy schema has it. */
export interface PolicyRule {
  id: string;
  match: string;
  effect?: "read" | "write" | "destructive";
  decision: "allow" | "approve" | "deny";
  args?: Record<string, ArgBound>;
  on_violation?: "deny" | "approve";
  unknown_args?: "allow" | "deny" | "approve";
  reason?: string;
}

/** One served tool whose verdict an edit moves. */
export interface VerdictChange {
  tool: string;
  before: "allow" | "approve" | "deny";
  after: "allow" | "approve" | "deny";
  beforeRule: string;
  afterRule: string;
  loosens: boolean;
}

export type RulesPreviewBody =
  | { op: "set"; ruleId: string; rule: PolicyRule }
  | { op: "add"; rule: PolicyRule; index?: number }
  | { op: "delete"; ruleId: string }
  | { op: "order"; order: string[] };

export interface RulesPreview {
  op: "set" | "add" | "delete" | "order";
  rule: PolicyRule | null;
  yaml: string | null;
  previous: PolicyRule | null;
  rules: PolicyRule[];
  changes: VerdictChange[];
  loosens: boolean;
  loosenReasons: string[];
  expectedDigest: string;
  writable: { ok: boolean; why: string | null };
  overridesAllowed: boolean;
}

export interface RulesWriteResult {
  op: "set" | "add" | "delete" | "order";
  ruleId: string | null;
  rule: PolicyRule | null;
  yaml: string | null;
  previous: PolicyRule | null;
  rules: PolicyRule[];
  changes: VerdictChange[];
  loosens: boolean;
  loosenReasons: string[];
  digest: string;
  previousDigest: string;
  policyPath: string;
  warning: string | null;
  tenant: string;
  explicitTenant: boolean;
}

/** One unified-diff hunk; each line starts with " ", "-" or "+". */
export interface DiffHunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

export interface PolicyFileView {
  /** Null for a policy written inline in gateway.yaml. */
  path: string | null;
  text: string | null;
  readError: string | null;
  digest: string;
  writable: { ok: boolean; why: string | null };
  overridesAllowed: boolean;
}

export interface PolicyFilePreview {
  valid: boolean;
  error: string | null;
  diff: DiffHunk[];
  changes: VerdictChange[];
  loosens: boolean;
  loosenReasons: string[];
  expectedDigest: string;
  writable: { ok: boolean; why: string | null };
  overridesAllowed: boolean;
}

export interface PolicyFileWriteResult {
  digest: string;
  previousDigest: string;
  diff: DiffHunk[];
  changes: VerdictChange[];
  loosens: boolean;
  loosenReasons: string[];
  policyPath: string;
  warning: string | null;
}

/* ------------------------------------------------- suggestions and status */

export interface ToolObservation {
  tool: string;
  calls: number;
  effect: string | null;
  ruleId: string;
  reason: string;
}

/** What watch-only mode saw, and bounded rules that fit it. Only proposals. */
export interface Suggestions {
  gateway: string;
  policyFile: string;
  onUnclassified: "deny" | "approve";
  hasRules: boolean;
  calls: number;
  from: string | null;
  to: string | null;
  wouldRun: number;
  wouldAsk: number;
  wouldRefuse: number;
  unclassified: ToolObservation[];
  refused: ToolObservation[];
  asked: (ToolObservation & { suggested: boolean; why: string })[];
  rules: PolicyRule[];
  /** Per suggested rule id: what it was derived from. */
  notes: Record<string, string>;
}

export interface GatewayStatus {
  name: string;
  config: string;
  enforcement: "enforce" | "observe";
  posture: string;
  onUnclassified: string;
  upstreams: string[];
  running: boolean;
  pid: number | null;
  startedAt: number | null;
  lastSeen: number | null;
  /** Null when nothing is running. */
  policyCurrent: boolean | null;
  tools: { served: number; unclassified: number; withheld: number; switchedOff: number } | null;
  waiting: number;
  activeGrants: number;
  lastCall: { ts: string; tool: string; decision: string; outcome: string; observe?: boolean } | null;
  last24h: { calls: number; allow: number; approve: number; deny: number };
  contractChanges: { tool: string; ts: string; denied: boolean }[];
  auditPath: string;
  storePath: string;
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  problems: { line: number; message: string }[];
  /** The newest record's hash: the fingerprint to keep somewhere else. */
  head?: string;
  /** Where a saved fingerprint was found, when one was given. */
  headPosition?: number;
}

/** `?limit=` (and `?state=`) for the list routes. */
function listQuery(path: string, params: Record<string, string | number | undefined>): string {
  const entries = Object.entries(params).filter((e): e is [string, string | number] => e[1] !== undefined);
  if (entries.length === 0) return path;
  return `${path}?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)]))}`;
}

const enc = encodeURIComponent;

export const api = {
  /** Exchanges the token in the startup URL for a session cookie. */
  session: (token: string) => call<{ ok: true }>("/api/v1/session", { method: "POST", body: JSON.stringify({ token }) }),
  redaction: () => call<RedactionMeta>("/api/v1/meta/redaction"),
  servers: () => call<ServerSummary[]>("/api/v1/servers"),
  /**
   * `added_at` is accepted for older callers; the server stamps its own.
   * Without a `label`, the server names it after the toolbox.
   */
  addServer: (entry: { id?: string; kind: "gateway"; label?: string; config_path: string; component?: string; added_at?: string }) =>
    call<{ id: string; component: string }>("/api/v1/servers", { method: "POST", body: JSON.stringify(entry) }),
  removeServer: (id: string) => call<{ removed: string }>(`/api/v1/servers/${enc(id)}`, { method: "DELETE" }),
  tenants: (id: string) => call<TenantInfo>(`/api/v1/servers/${enc(id)}/tenants`),
  protection: (id: string, tenant?: string | null) =>
    call<ServerProtection>(scoped(`/api/v1/servers/${enc(id)}/protection`, tenant)),
  tools: (id: string, tenant?: string | null) =>
    call<ToolProtection[]>(scoped(`/api/v1/servers/${enc(id)}/tools`, tenant)),
  tool: (id: string, name: string, tenant?: string | null) =>
    call<ToolProtection>(scoped(`/api/v1/servers/${enc(id)}/tools/${enc(name)}`, tenant)),
  /**
   * Switches one tool off, or hands it back to policy. `disabled: false` only
   * clears the override — it cannot expose a tool that policy refuses.
   */
  setExposure: (id: string, name: string, disabled: boolean, reason = "", tenant?: string | null) =>
    call<{
      tool: ToolProtection;
      changed: boolean;
      warning: string | null;
      /** Which scope the switch landed in, so it can be shown rather than assumed. */
      tenant: string;
      explicitTenant: boolean;
    }>(scoped(`/api/v1/servers/${enc(id)}/tools/${enc(name)}/exposure`, tenant), {
      method: "PUT",
      body: JSON.stringify({ disabled, reason })
    }),
  /**
   * One tool's rule, and its dry run.
   *
   * Narrow by construction: a tool, an effect, a decision, bounds. The rule's
   * id and match are not the caller's to choose, and the server refuses any
   * other key rather than dropping it.
   */
  toolRulePreview: (id: string, body: Record<string, unknown>, tenant?: string | null) =>
    call<ToolRulePreview>(scoped(`/api/v1/servers/${enc(id)}/policy/tool-rule/preview`, tenant), {
      method: "POST",
      body: JSON.stringify(body)
    }),
  setToolRule: (id: string, body: Record<string, unknown>, tenant?: string | null) =>
    call<ToolRuleResult>(scoped(`/api/v1/servers/${enc(id)}/policy/tool-rule`, tenant), {
      method: "POST",
      body: JSON.stringify(body)
    }),
  clearPreview: (id: string, tool: string, tenant?: string | null) =>
    call<ClearPreview>(scoped(`/api/v1/servers/${enc(id)}/policy/tool-rule/${enc(tool)}/preview-clear`, tenant)),
  clearToolRule: (id: string, tool: string, expectedDigest: string, tenant?: string | null) =>
    call<{
      removed: ToolRule;
      digest: string;
      becomesUnclassified: boolean;
      tool: ToolProtection | null;
      warning: string | null;
      tenant: string;
      explicitTenant: boolean;
    }>(
      scoped(`/api/v1/servers/${enc(id)}/policy/tool-rule/${enc(tool)}?expectedDigest=${enc(expectedDigest)}`, tenant),
      { method: "DELETE" }
    ),
  setUnclassifiedPosture: (id: string, value: "deny" | "approve", expectedDigest: string, tenant?: string | null) =>
    call<{ value: string; digest: string; previousDigest: string; warning: string | null }>(
      scoped(`/api/v1/servers/${enc(id)}/policy/unclassified`, tenant),
      { method: "PUT", body: JSON.stringify({ value, expectedDigest }) }
    ),

  /**
   * Any one policy setting. A change that lets more through is refused with
   * a 422 whose `ApiError.needsLoosenAck` is true until it is sent again with
   * `acknowledged: { loosens: true }`.
   */
  setPolicySetting: (
    id: string,
    path: PolicySettingPath,
    value: unknown,
    expectedDigest: string,
    acknowledged?: LoosenAck,
    tenant?: string | null
  ) =>
    call<PolicySettingResult>(scoped(`/api/v1/servers/${enc(id)}/policy/setting`, tenant), {
      method: "PUT",
      body: JSON.stringify({ path, value, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
    }),
  /** What a rule edit would do to every served tool. Writes nothing. */
  previewRules: (id: string, body: RulesPreviewBody, tenant?: string | null) =>
    call<RulesPreview>(scoped(`/api/v1/servers/${enc(id)}/policy/rules/preview`, tenant), {
      method: "POST",
      body: JSON.stringify(body)
    }),
  setRule: (id: string, ruleId: string, rule: PolicyRule, expectedDigest: string, acknowledged?: LoosenAck, tenant?: string | null) =>
    call<RulesWriteResult>(scoped(`/api/v1/servers/${enc(id)}/policy/rules/${enc(ruleId)}`, tenant), {
      method: "PUT",
      body: JSON.stringify({ rule, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
    }),
  /** `index` is the position in the list; omitted, the rule goes last. */
  addRule: (id: string, rule: PolicyRule, expectedDigest: string, index?: number, acknowledged?: LoosenAck, tenant?: string | null) =>
    call<RulesWriteResult>(scoped(`/api/v1/servers/${enc(id)}/policy/rules`, tenant), {
      method: "POST",
      body: JSON.stringify({ rule, expectedDigest, ...(index !== undefined ? { index } : {}), ...(acknowledged ? { acknowledged } : {}) })
    }),
  deleteRule: (id: string, ruleId: string, expectedDigest: string, acknowledged?: LoosenAck, tenant?: string | null) =>
    call<RulesWriteResult>(
      scoped(
        `/api/v1/servers/${enc(id)}/policy/rules/${enc(ruleId)}?expectedDigest=${enc(expectedDigest)}` +
          (acknowledged?.loosens ? "&acknowledged=loosens" : ""),
        tenant
      ),
      { method: "DELETE" }
    ),
  /** `order` must name every rule exactly once. */
  orderRules: (id: string, order: string[], expectedDigest: string, acknowledged?: LoosenAck, tenant?: string | null) =>
    call<RulesWriteResult>(scoped(`/api/v1/servers/${enc(id)}/policy/rules/order`, tenant), {
      method: "POST",
      body: JSON.stringify({ order, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
    }),
  policyFile: (id: string, tenant?: string | null) =>
    call<PolicyFileView>(scoped(`/api/v1/servers/${enc(id)}/policy/file`, tenant)),
  /** Invalid YAML or policy is an answer (`valid: false`), not an error. */
  previewPolicyFile: (id: string, text: string, tenant?: string | null) =>
    call<PolicyFilePreview>(scoped(`/api/v1/servers/${enc(id)}/policy/file/preview`, tenant), {
      method: "POST",
      body: JSON.stringify({ text })
    }),
  writePolicyFile: (id: string, text: string, expectedDigest: string, acknowledged?: LoosenAck, tenant?: string | null) =>
    call<PolicyFileWriteResult>(scoped(`/api/v1/servers/${enc(id)}/policy/file`, tenant), {
      method: "PUT",
      body: JSON.stringify({ text, expectedDigest, ...(acknowledged ? { acknowledged } : {}) })
    }),

  pending: (id: string, tenant?: string | null, options: { limit?: number } = {}) =>
    call<Approval[]>(scoped(listQuery(`/api/v1/servers/${enc(id)}/approvals/pending`, { limit: options.limit }), tenant)),
  approvals: (id: string, tenant?: string | null, options: { limit?: number } = {}) =>
    call<Approval[]>(scoped(listQuery(`/api/v1/servers/${enc(id)}/approvals`, { limit: options.limit }), tenant)),
  decide: (
    id: string,
    aprId: string,
    state: "granted" | "denied",
    note: string,
    tenant?: string | null,
    /**
     * Also classify the tool, so the queue stops asking about it.
     *
     * Only honoured for a call held because nothing classified the tool, and
     * it can only ever write `decision: approve` — approving one call must not
     * become a standing permission from a button beside a queue row.
     */
    classifyEffect?: "read" | "write" | "destructive",
    /**
     * Approve, and pre-approve calls like this one for a while. Only with
     * `granted`, and only where `Approval.rememberAllowed`; the grant is made
     * first, so a refusal (422) leaves the call undecided.
     */
    remember?: { ttlSeconds: number; maxUses: number | null }
  ) =>
    call<Approval & { classified: { ruleId: string } | null; classifyWarning: string | null; remembered: Grant | null }>(
      scoped(`/api/v1/servers/${enc(id)}/approvals/${enc(aprId)}/decide`, tenant),
      {
        method: "POST",
        body: JSON.stringify({
          state,
          note,
          ...(classifyEffect ? { classify: { effect: classifyEffect } } : {}),
          ...(remember ? { remember } : {})
        })
      }
    ),
  grants: (id: string, tenant?: string | null, options: { state?: "active" | "all"; limit?: number } = {}) =>
    call<Grant[]>(
      scoped(
        listQuery(`/api/v1/servers/${enc(id)}/grants`, {
          state: options.state === "active" ? "active" : undefined,
          limit: options.limit
        }),
        tenant
      )
    ),
  createGrant: (id: string, body: Record<string, unknown>, tenant?: string | null) =>
    call<Grant>(scoped(`/api/v1/servers/${enc(id)}/grants`, tenant), { method: "POST", body: JSON.stringify(body) }),
  previewGrant: (id: string, body: Record<string, unknown>, tenant?: string | null) =>
    call<{
      expiresAt: number;
      /** False when no live gateway has published a surface to check against. */
      surfaceKnown: boolean;
      surfaceUnknownWhy: string | null;
      tools: {
        name: string;
        effect: string | null;
        /** Whether the grant reaches the tool at all: its name and effect. */
        covers: boolean;
        why: string;
        /** The rule's bounds this grant does not bound; a call held over one still waits. */
        heldBounds: string[];
        /** Policy holds a call carrying an argument no bound names, which no preview can enumerate. */
        unknownArgsHeld: boolean;
      }[];
    }>(scoped(`/api/v1/servers/${enc(id)}/grants/preview`, tenant), {
      method: "POST",
      body: JSON.stringify(body)
    }),
  revokeGrant: (id: string, grantId: string, tenant?: string | null) =>
    call<Grant>(scoped(`/api/v1/servers/${enc(id)}/grants/${enc(grantId)}`, tenant), { method: "DELETE" }),
  audit: (id: string, params: Record<string, string>) =>
    call<AuditPage>(`/api/v1/servers/${enc(id)}/audit?${new URLSearchParams(params)}`),
  /**
   * Checks the hash chain. With `expectHead` — a fingerprint saved earlier,
   * somewhere else — also checks that it is still in the log, which is the
   * only way to notice the end of the log being cut off.
   */
  verify: (id: string, expectHead?: string) =>
    call<VerifyResult>(
      `/api/v1/servers/${enc(id)}/audit/verify` + (expectHead ? `?expectHead=${enc(expectHead)}` : "")
    ),
  /** Every server's log at once, deduped by path. `sharedPaths` reports two gateways writing one file. */
  combinedAudit: (params: Record<string, string>) =>
    call<{
      records: (AuditRecord & { serverId: string | null; attribution: string })[];
      sharedPaths: { path: string; servers: string[] }[];
      broken: { id: string; error: string }[];
    }>(`/api/v1/audit?${new URLSearchParams(params)}`),
  /**
   * Aggregates for the overview. `tenant: "*"` reads every tenant, which is the
   * only honest answer to "what is this gateway doing" on a multi-tenant
   * deployment; anything else is scoped and may be refused.
   */
  metrics: (id: string, window: MetricsWindow, tenant?: string | null) =>
    call<Metrics>(
      `/api/v1/servers/${enc(id)}/metrics?${new URLSearchParams({
        window,
        ...(tenant !== undefined && tenant !== null ? { tenant } : {})
      })}`
    ),
  scan: (id: string, tenant?: string | null) => call<ScanReport>(scoped(`/api/v1/servers/${enc(id)}/scan`, tenant)),
  /** The SARIF 2.1.0 document `hmcp-gateway scan --sarif` writes, for download. */
  scanSarif: (id: string, tenant?: string | null) =>
    call<Record<string, unknown>>(scoped(`/api/v1/servers/${enc(id)}/scan?format=sarif`, tenant)),
  policy: (id: string, tenant?: string | null) =>
    call<PolicyView>(scoped(`/api/v1/servers/${enc(id)}/policy`, tenant)),
  /** What watch-only mode saw since `since` (an ISO date), with rules that fit it. */
  suggestions: (id: string, since?: string) =>
    call<Suggestions>(`/api/v1/servers/${enc(id)}/suggestions` + (since ? `?since=${enc(since)}` : "")),
  status: (id: string) => call<GatewayStatus>(`/api/v1/servers/${enc(id)}/status`),
  health: () => call<{ ok: true; pipelineSteps: number }>("/api/v1/health")
};
