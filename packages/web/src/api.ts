import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AuditLog,
  applyExposureChange,
  TOOL_RULE_CLEAR,
  TOOL_RULE_REFUSED,
  TOOL_RULE_SET,
  TOOL_RULE_UPDATE,
  boundsOf,
  globMatch,
  clearToolRule,
  decide,
  parseToolRuleDraft,
  policyDigest,
  previewClearToolRule,
  previewToolRule,
  ruleToYaml,
  UNCLASSIFIED_POSTURE_RULE,
  UNCLASSIFIED_RULE,
  writeToolRule,
  writeUnclassifiedPosture,
  approvalViolations,
  MAX_GRANT_TTL_SECONDS,
  REMEMBER_DEFAULT_TTL_SECONDS,
  REMEMBER_DEFAULT_USES,
  RememberError,
  rememberOnApprove,
  NO_TENANT,
  grantBoundGaps,
  grantCoversTool,
  grantMatches,
  hasLooseListItems,
  isOlderRemembered,
  parseExposureChange,
  parseGrantDraft,
  queryAuditLog,
  readRegistry,
  verifyAuditLog,
  writeRegistry,
  type ApprovalRow,
  type AuditRecord,
  type ToolRuleDraft,
  type ToolRulePreview,
  type DecisionKind,
  type Registry,
  type Rule,
  type ToolSurfaceEntry,
  type RegistryEntry,
  type StandingGrantRow,
  type ScopedApprovals
} from "hmcp-core";
import { badRequest, conflict, notFound, route, unprocessable, type Route } from "./http.js";
import { buildProtection, effectiveReach, recentActivity, toolProtection } from "./model/protection.js";
import {
  chooseTenant,
  knownTenants,
  loadServer,
  scopeFor,
  scopedFor,
  storeFor,
  type LoadedServer
} from "./model/server.js";
import { surfaceWritable, toolSurfaceFor } from "./model/tools.js";
import { buildMetrics, isWindow, type Window } from "./model/metrics.js";
import { buildScan } from "./model/scan.js";
import { serverDisplayNames } from "./model/server-names.js";
import { toolboxLabel } from "./model/toolbox-label.js";
import { toSarif } from "hmcp-scanner";
import { z } from "zod";
import { ENFORCEMENT_PIPELINE } from "./model/pipeline.js";
import { processes } from "./model/process.js";
import { runtimeRoutes } from "./routes/runtime.js";
import { policyRoutes } from "./routes/policy.js";
import { connectRoutes } from "./routes/connect.js";
import { connectImportRoutes } from "./routes/connect-import.js";
import { connectAppRoutes, pgrepRunning } from "./routes/connect-app.js";
import { dropNotesForToolbox } from "./model/app-connect-note.js";
import type { AppChoice } from "./model/apps.js";
import { doctorPathDirs } from "./model/doctor.js";
import { serversAddRoutes } from "./routes/servers-add.js";
import { catalogRoutes } from "./routes/catalog.js";
import { oauthRoutes } from "./routes/oauth.js";
import { systemRoutes } from "./routes/system.js";
import { githubRoutes } from "./routes/github.js";
import { guardRoutes } from "./routes/guard.js";
import { GUARD_COMPONENT } from "hmcp-gateway";

export interface ApiOptions {
  readonly registryPath: string;
  /**
   * The port the console listens on. Route handlers cannot see the Host
   * header, and sign-in needs the console's own address for its loopback
   * redirect URI (http://127.0.0.1:<port>/oauth/callback).
   */
  readonly consolePort?: number;
  /**
   * The home folder whose Claude Code settings the guard routes edit. Unset,
   * the real one; a test always sets it.
   */
  readonly home?: string;
  /**
   * The gateway `cli.js` the guard's hook runs, for a test running from a
   * folder the installer refuses (a `.claude/worktrees` checkout). Unset: the
   * installer's own choice.
   */
  readonly guardCliPath?: string;
  /**
   * Whether an AI app looks open, for one-click connect's "quit it first"
   * hint. Advice only. Unset: `pgrep`; a test always sets it.
   */
  readonly appRunning?: (app: AppChoice) => Promise<boolean | null>;
  /**
   * What a connected app is told to start, before `serve -c <config>`. Unset:
   * this build's own. A test runs from a checkout, which an app is never
   * moved to, so it sets a published copy here.
   */
  readonly appLaunch?: { readonly command: string; readonly args: readonly string[] };
}

/* ------------------------------------------------------------------ helpers */

function registry(options: ApiOptions): Registry {
  return readRegistry(options.registryPath);
}

function entryById(options: ApiOptions, id: string): RegistryEntry {
  const found = registry(options).servers.find((s) => s.id === id);
  if (!found) throw notFound(`no registered server with id "${id}"`);
  return found;
}

function serverById(options: ApiOptions, id: string): LoadedServer {
  try {
    return loadServer(entryById(options, id));
  } catch (err) {
    if ((err as { status?: number }).status) throw err;
    throw unprocessable(`server "${id}" could not be loaded: ${(err as Error).message}`);
  }
}

/**
 * The components of the other registered toolboxes that write to the same
 * audit log as this one. Every toolbox writes to `~/.hmcp/audit.jsonl`
 * unless told otherwise, so without this one toolbox's Home counted and
 * listed its neighbours' calls as its own (UT5 round 4). The console's own
 * records (`hmcp-web`) stay: they are written to the log of the toolbox
 * they changed.
 */
function otherComponentsSharingLog(options: ApiOptions, server: LoadedServer): string[] {
  const out = new Set<string>();
  for (const entry of registry(options).servers) {
    if (entry.id === server.entry.id) continue;
    let other: LoadedServer;
    try {
      other = loadServer(entry);
    } catch {
      continue;
    }
    if (other.auditPath === server.auditPath && other.component !== server.component) out.add(other.component);
  }
  return [...out];
}

/**
 * One server, and the tenant whose rows this request is about.
 *
 * Every scoped route goes through this rather than resolving a tenant of its
 * own, so no route can be written that forgets to and quietly falls back to the
 * empty tenant. `chooseTenant` refuses where the console cannot legitimately
 * know the answer, and the refusal surfaces as a 422 explaining how to name one.
 */
function scopedRequest(
  options: ApiOptions,
  id: string,
  query: URLSearchParams
): { server: LoadedServer; tenant: string; explicit: boolean } {
  const server = serverById(options, id);
  const choice = chooseTenant(server, query.get("tenant"));
  if (!choice.ok) throw unprocessable(choice.why);
  return { server, tenant: choice.tenant, explicit: choice.explicit };
}

/** An audit log scoped to one server's own configuration. */
function auditFor(server: LoadedServer, actor: string): AuditLog {
  return new AuditLog({
    config: server.policy.audit,
    actor,
    component: "hmcp-web",
    cwd: server.cwd
  });
}

/**
 * The tool a rule is about, checked against what a *live* gateway says it is
 * serving.
 *
 * The same check the exposure route makes, and for the same reason: a rule
 * naming a tool nobody serves reads as a decision and governs nothing. It
 * matters twice over here, because the rule is also written into a file and
 * reviewed in git by someone with no way to tell.
 */
function toolRuleTarget(
  server: LoadedServer,
  tenant: string,
  body: unknown,
  actor: string
): { draft: ToolRuleDraft; entry: ToolSurfaceEntry; liveTools: string[] } {
  const raw = (body ?? {}) as Record<string, unknown>;
  const surface = toolSurfaceFor(server, tenant);
  // From the last list the toolbox published, so a rule can be set while no AI app is running it.
  const writable = surfaceWritable(surface, { allowStale: true });
  if (!writable.ok) throw unprocessable(`cannot set a rule on "${server.entry.id}": ${writable.why}`);

  /*
   * Anything this route does not understand is a 422, not a dropped key.
   *
   * The draft is built field by field, so an unknown key could never reach the
   * policy file — but it would be accepted with a 200, and a client that sent
   * something and got a success would reasonably believe it took. "Not
   * written" and "refused" are the same outcome on disk and opposite outcomes
   * for whoever asked. `id` and `match` are refused by name: a client does not
   * get to choose the rule id it is writing.
   */
  const allowed = new Set([
    "tool",
    "effect",
    "decision",
    "args",
    "on_violation",
    "unknown_args",
    "reason",
    "acknowledged",
    "expectedDigest"
  ]);
  const unknown = Object.keys(raw).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw unprocessable(
      `a tool rule carries a tool, an effect, a decision, argument bounds and an optional reason — ` +
        `this request also carried ${unknown.join(", ")}. The rule's id and match are not the caller's ` +
        `to choose, and everything else about the policy stays an edit you review in git.`
    );
  }

  const name = typeof raw["tool"] === "string" ? raw["tool"] : "";
  const entry = surface.entries.find((t) => t.name === name);
  if (!entry) {
    throw notFound(
      `no tool "${name}" in what "${server.entry.id}" is currently serving. ` +
        `Its upstreams advertise: ${surface.entries.map((t) => t.name).join(", ") || "nothing"}.`
    );
  }

  let draft: ToolRuleDraft;
  try {
    draft = parseToolRuleDraft({
      tool: name,
      effect: raw["effect"],
      decision: raw["decision"],
      ...(raw["args"] !== undefined ? { args: raw["args"] } : {}),
      ...(raw["on_violation"] !== undefined ? { on_violation: raw["on_violation"] } : {}),
      ...(raw["unknown_args"] !== undefined ? { unknown_args: raw["unknown_args"] } : {}),
      ...(typeof raw["reason"] === "string" && raw["reason"] ? { reason: raw["reason"] } : {}),
      ...(raw["acknowledged"] !== undefined ? { acknowledged: raw["acknowledged"] } : {}),
      actor
    });
  } catch (err) {
    throw unprocessable((err as Error).message);
  }
  return { draft, entry, liveTools: surface.entries.map((t) => t.name) };
}

function toolRulePreviewDto(server: LoadedServer, preview: ToolRulePreview) {
  return {
    rule: preview.rule,
    /*
     * Rendered by the same function the file write serialises through, so the
     * YAML someone approves and the YAML that lands cannot differ about a
     * carried bound.
     */
    yaml: ruleToYaml(preview.rule),
    verdict: {
      kind: preview.verdict.kind,
      ruleId: preview.verdict.ruleId,
      reason: preview.verdict.reason
    },
    current: {
      kind: preview.current.kind,
      ruleId: preview.current.ruleId,
      reason: preview.current.reason
    },
    /*
     * Sent beside the verdict, never folded into it. The verdict is computed
     * with `argsUnknown`, which skips bounds entirely — it describes the
     * tool's posture, not any real call. A page that printed only the verdict
     * would tell someone their bounded tool "runs" when half its calls are
     * held.
     */
    bounds: preview.bounds,
    currentBounds: preview.currentBounds,
    replaces: preview.replaces,
    governedBy: preview.governedBy,
    governedByConsole: preview.governedByConsole,
    carriedFrom: preview.carriedFrom,
    dropsBounds: preview.dropsBounds,
    strandedRule: preview.strandedRule,
    nameContradiction: preview.nameContradiction,
    overridden: preview.overridden,
    overriddenReason: preview.overriddenReason,
    loosens: preview.loosens,
    expectedDigest: policyDigest(server.policy),
    policyPath: server.policyFile,
    writable: server.policyWritable,
    overridesAllowed: server.policyOverrides,
    reloads: server.gateway.config.policy_reload,
    approvalsReachable: server.policy.approvals.mode !== "deny",
    onUnclassified: server.policy.defaults.on_unclassified
  };
}

/**
 * Classifying from the approval queue: the same writer, with the decision
 * pinned to `approve`.
 *
 * It refuses anything that is not the case it exists for -- a call held
 * because nothing classified the tool -- so the queue cannot become a second,
 * quieter route into the policy file.
 */
function classifyFromApproval(
  server: LoadedServer,
  tenant: string,
  row: ApprovalRow,
  effect: string,
  actor: string
): { ruleId: string } {
  if (row.rule_id !== UNCLASSIFIED_RULE) {
    throw new Error(
      `this call was held by rule "${row.rule_id}", not for want of a classification, so classifying ` +
        `the tool would not change what happens to the next one`
    );
  }
  if (server.policyFile === null || !server.policyWritable.ok) {
    throw new Error(server.policyWritable.why ?? "this gateway's policy cannot be written from here");
  }
  const surface = toolSurfaceFor(server, tenant);
  const writable = surfaceWritable(surface);
  if (!writable.ok) throw new Error(writable.why);
  const entry = surface.entries.find((t) => t.name === row.tool);
  if (!entry) throw new Error(`"${row.tool}" is not in what this gateway is currently serving`);

  if (entry.effect !== null) {
    throw new Error(`"${row.tool}" is already classified as ${entry.effect}`);
  }

  const draft = parseToolRuleDraft({
    tool: row.tool,
    effect,
    // Fixed. See the call site.
    decision: "approve",
    reason: `classified while approving a held call`,
    actor
  });
  const result = writeToolRule({
    policyPath: server.policyFile,
    draft,
    expectedDigest: policyDigest(server.policy),
    knownToLiveSurface: true,
    liveTools: surface.entries.map((t) => t.name),
    writesAllowed: true
  });
  if (result.kind !== "written") throw new Error(result.why);

  auditFor(server, actor).append({
    tool: draft.tool,
    effect: draft.effect,
    decision: "approve",
    tenant: tenant || null,
    rule_id: TOOL_RULE_SET,
    reason:
      `${draft.tool} classified as ${draft.effect} by ${actor} while approving a held call; ` +
      `rule "${result.rule!.id}" written to ${server.policyFile}. Calls still wait for a person.`,
    outcome: "completed",
    args_redacted: {
      tool: draft.tool,
      effect: draft.effect,
      decision: "approve",
      rule_id: result.rule!.id,
      origin: "approval-queue",
      policy_digest_before: result.previousDigest,
      policy_digest_after: result.digest
    }
  });
  return { ruleId: result.rule!.id };
}

/**
 * Whose waiting requests a toolbox's queue shows: its own, and those the
 * Claude Code guard parked in the same approvals database for the same tenant.
 *
 * The guard keeps its own scope (`guard:claude-code`), so its approvals can
 * never release a call to one of the toolbox's tools or the other way round:
 * the binding is checked within a scope. But a person has one place to look,
 * and a Claude Code edit waiting for them must be in it. A store several
 * toolboxes share shows the guard's requests in each, which is the same
 * request, decided once, wherever it is decided.
 */
function approvalScopes(server: LoadedServer, tenant: string): ScopedApprovals[] {
  const own = scopedFor(server, tenant);
  if (server.component === GUARD_COMPONENT) return [own];
  return [own, storeFor(server).scoped({ component: GUARD_COMPONENT, tenant })];
}

/** The scope that holds this request: the toolbox's own when it is there or nowhere, else the guard's. */
function approvalScopeOf(server: LoadedServer, tenant: string, id: string): ScopedApprovals {
  const [own, ...rest] = approvalScopes(server, tenant);
  if (own!.get(id)) return own!;
  return rest.find((s) => s.get(id) !== undefined) ?? own!;
}

/** Arguments reach the console already redacted; this only decodes them. */
function parseArgs(row: ApprovalRow): { args: unknown; argsError: string | null } {
  try {
    return { args: JSON.parse(row.args_redacted), argsError: null };
  } catch {
    return { args: row.args_redacted, argsError: "stored arguments are not valid JSON" };
  }
}

function approvalDto(row: ApprovalRow) {
  const { args, argsError } = parseArgs(row);
  return {
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    tool: row.tool,
    effect: row.effect,
    reason: row.reason,
    actor: row.actor,
    session: row.session,
    state: row.state,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    bindingHash: row.binding_hash,
    /*
     * Which bounds the call failed. `args` below is redacted and truncated, so
     * for a call held by an argument bound this can be the only place the
     * value being decided on appears — and a reviewer approving a binding over
     * a value they were never shown is the worst version of this feature.
     */
    violations: approvalViolations(row),
    ruleId: row.rule_id,
    policyDigest: row.policy_digest,
    args,
    argsError,
    /*
     * Whether "approve and remember" can be offered at all, by the same rules
     * `rememberDraft` refuses by: nothing unclassified, nothing destructive,
     * nothing whose held arguments were not recorded, no pattern-like name.
     * Answered here so the queue hides the option instead of offering one
     * that is refused.
     */
    rememberAllowed:
      // Not for a Claude Code call: see the decide route.
      row.component !== GUARD_COMPONENT &&
      row.effect !== null &&
      row.effect !== "destructive" &&
      row.held_args !== null &&
      !/[*?{},]/.test(row.tool)
  };
}

/** `remember` on a decision: how long and how many calls. Bounds beyond the shape are core's. */
const RememberSchema = z
  .object({
    ttlSeconds: z.number().int().positive(),
    maxUses: z.number().int().positive().nullable()
  })
  .strict();

function grantDto(row: StandingGrantRow) {
  let constraints: unknown = {};
  try {
    constraints = JSON.parse(row.constraints);
  } catch {
    constraints = {};
  }
  return {
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    toolMatch: row.tool_match,
    effect: row.effect,
    constraints,
    maxUses: row.max_uses,
    uses: row.uses,
    reason: row.reason,
    createdBy: row.created_by,
    state: row.state,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    // Made by "don't ask again" in an older build: it releases only what it names now.
    // Or one that bounded each field of a list's items on its own: it releases nothing now (R4-1).
    olderVersion: isOlderRemembered(row) || hasLooseListItems(row)
  };
}

function csv(query: URLSearchParams, key: string): string[] | undefined {
  const raw = query.get(key);
  if (!raw) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function intParam(query: URLSearchParams, key: string): number | undefined {
  const raw = query.get(key);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw badRequest(`${key} must be a number`);
  return value;
}

/* ------------------------------------------------------------------- routes */

export function buildRoutes(options: ApiOptions): Route[] {
  return [
    ...runtimeRoutes(options),
    ...policyRoutes(options),
    // Absolute folders of node, uv, docker... so an app with a minimal PATH finds them.
    ...connectRoutes(options, { pathDirs: doctorPathDirs }),
    ...connectImportRoutes(options),
    ...connectAppRoutes(options, { pathDirs: doctorPathDirs, running: options.appRunning ?? pgrepRunning }),
    ...serversAddRoutes(options),
    ...catalogRoutes(options),
    ...oauthRoutes(options),
    ...systemRoutes(options),
    ...githubRoutes(options),
    ...guardRoutes(options),
    route("GET", "/api/v1/health", () => ({ ok: true, pipelineSteps: ENFORCEMENT_PIPELINE.length })),

    /**
     * The redaction legend. The UI explains markers rather than printing them,
     * and the patterns live in core, so they are served rather than duplicated.
     */
    route("GET", "/api/v1/meta/redaction", () => ({
      markers: [
        { marker: "[redacted:key]", meaning: "the argument's name looked like a secret" },
        { marker: "[redacted:<pattern>]", meaning: "the value matched a known credential shape" },
        { marker: "[redacted:circular]", meaning: "the value referred back to itself" },
        { marker: "[redacted:max-depth]", meaning: "nested deeper than the redactor follows" },
        { marker: "…[truncated N chars]", meaning: "a long string was cut short" },
        { marker: "[truncated N items]", meaning: "a long array was cut short" }
      ],
      note:
        "Names are redacted by name, not by content, so a value may be harmless and still hidden. " +
        "An argument called `session` is redacted for this reason. The original values were never " +
        "written to disk, so nothing here can be un-redacted.",
      grantTtlMaxSeconds: MAX_GRANT_TTL_SECONDS,
      /** What "approve and remember" offers unless the reviewer changes it. */
      rememberDefaults: { ttlSeconds: REMEMBER_DEFAULT_TTL_SECONDS, maxUses: REMEMBER_DEFAULT_USES },
      /*
       * The audit vocabulary, served for the same reason the markers are: these
       * are core's enums, and the filter UI had its own copy of both lists. A
       * value added to `DecisionKind` would have been unfilterable until
       * someone noticed the dropdown was short.
       */
      decisions: [
        { value: "allow", label: "allowed" },
        { value: "approve", label: "approved" },
        { value: "deny", label: "denied" }
      ],
      outcomes: [
        { value: "completed", label: "completed" },
        { value: "denied", label: "denied" },
        { value: "pending-approval", label: "held for approval" },
        { value: "error", label: "error" },
        { value: "relayed", label: "let through to Claude Code" }
      ]
    })),

    /* servers */

    route("GET", "/api/v1/servers", () =>
      registry(options).servers.map((entry) => {
        try {
          const server = loadServer(entry);
          /*
           * The inventory is process-wide, so the tool count needs no tenant.
           * Reach does: it subtracts whatever that tenant switched off. Where
           * the console cannot know which tenant to speak for, it says so with
           * a null rather than quietly reporting the empty tenant's answer as
           * the gateway's.
           */
          const choice = chooseTenant(server, null);
          const surface = toolSurfaceFor(server, choice.ok ? choice.tenant : NO_TENANT, options.registryPath);
          return {
            id: entry.id,
            kind: entry.kind,
            label: toolboxLabel(entry, server.gateway.config.name),
            ok: true,
            component: server.component,
            upstreams: server.gateway.config.upstreams.map((u) => u.name),
            // The catalog's name for each server it recognises ("github" -> "GitHub"), for headings and sentences.
            displayNames: serverDisplayNames(server.gateway.config.upstreams),
            /*
             * Null, not zero, when nothing has been published. A gateway that
             * has not reported is not a gateway serving no tools, and the two
             * used to be the same number here.
             */
            toolCount: surface.live ? surface.entries.length : null,
            // What its servers offered when tested on the way in, until it runs: shown, never trusted for a switch.
            provisionalToolCount: surface.provisional.length,
            surfaceLive: surface.live,
            surfaceStale: surface.stale,
            posture: server.policy.defaults.mode,
            // Whether that posture is applied or only recorded. The console
            // draws a page-level banner from this: a gateway that is only
            // observing must not look like one that is guarding.
            enforcement: server.policy.enforcement,
            reach: choice.ok ? effectiveReach(server, choice.tenant, surface) : null,
            tenantScope: choice.ok ? choice.tenant : null,
            tenantRequired: !choice.ok,
            tenantHint: choice.ok ? null : choice.why,
            // The shared judgement: any running process of it, never one that just exited.
            running: storeFor(server).liveProcesses(server.component).length > 0,
            // Shown as a muted line under the name, so the path is still there to check.
            configPath: entry.config_path,
            auditPath: server.auditPath,
            storePath: server.storePath,
            tenantError: server.tenantError
          };
        } catch (err) {
          // A broken entry is listed with its error. Failing the whole list
          // would hide every working server behind one bad path.
          return {
            id: entry.id,
            kind: entry.kind,
            label: toolboxLabel(entry),
            ok: false,
            configPath: entry.config_path,
            error: (err as Error).message
          };
        }
      })
    ),

    route("POST", "/api/v1/servers", (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const reg = registry(options);
      const id = typeof body["id"] === "string" && body["id"] ? body["id"] : `srv_${randomBytes(3).toString("hex")}`;
      if (reg.servers.some((s) => s.id === id)) throw conflict(`a server with id "${id}" is already registered`);

      const entry = { ...body, id, added_at: new Date().toISOString() } as RegistryEntry;
      // Probe before persisting, so the registry cannot hold an entry that
      // never loads. A gateway probe stops at the config: registering a server
      // must not spawn its upstream child processes.
      let loaded: LoadedServer;
      try {
        loaded = loadServer(entry);
      } catch (err) {
        throw unprocessable(`that server could not be loaded: ${(err as Error).message}`);
      }
      /*
       * Left empty, the label is named after the toolbox itself. The console
       * used to send the file path here, and every title then read as a path.
       */
      if (typeof entry.label !== "string" || !entry.label.trim()) {
        entry.label = toolboxLabel({ ...entry, label: "" }, loaded.gateway.config.name);
      }
      writeRegistry({ ...reg, servers: [...reg.servers, entry] }, options.registryPath);
      return { id, component: loaded.component };
    }),

    route("DELETE", "/api/v1/servers/:id", async (ctx) => {
      const reg = registry(options);
      const id = ctx.params["id"]!;
      if (!reg.servers.some((s) => s.id === id)) throw notFound(`no registered server with id "${id}"`);
      // A gateway this console started would otherwise keep running with no
      // entry left to stop it from. One an AI app runs is not ours to stop.
      if (processes.isActive(id)) await processes.stop(id);
      // Only the registry entry is removed; the referenced files are never touched.
      writeRegistry({ ...reg, servers: reg.servers.filter((s) => s.id !== id) }, options.registryPath);
      // One-click notes about it go too: a later toolbox under this id is not the one they describe.
      dropNotesForToolbox(options.registryPath, id);
      return { removed: id };
    }),

    /* tools and protection */

    /**
     * Which tenants this gateway has any trace of.
     *
     * Served so the console can offer a choice instead of a blank box, and so
     * nothing in the UI has to carry a tenant list of its own. Historical, not
     * authoritative: a tenant that has never made a call or had a row written
     * will not be here, which is why naming one directly stays possible.
     */
    route("GET", "/api/v1/servers/:id/tenants", (ctx) => {
      const server = serverById(options, ctx.params["id"]!);
      const config = server.policy.tenant;
      const assumed = chooseTenant(server, null);
      return {
        tenants: knownTenants(server),
        configured: config !== null && config !== undefined,
        sourceKind: config?.source.kind ?? null,
        required: config?.required ?? false,
        /** Null when the request has to name one. */
        assumed: assumed.ok ? assumed.tenant : null,
        whyNotAssumed: assumed.ok ? null : assumed.why
      };
    }),

    route("GET", "/api/v1/servers/:id/protection", (ctx) => {
      const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      return buildProtection(server, tenant, explicit, options.registryPath);
    }),

    route("GET", "/api/v1/servers/:id/tools", (ctx) => {
      const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      return buildProtection(server, tenant, explicit).tools;
    }),

    route("GET", "/api/v1/servers/:id/tools/:tool", (ctx) => {
      const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const name = ctx.params["tool"]!;
      const tool = buildProtection(server, tenant, explicit).tools.find((t) => t.name === name);
      if (!tool) throw notFound(`no tool "${name}" on server "${server.entry.id}"`);
      const entry = toolSurfaceFor(server, tenant).entries.find((t) => t.name === name);
      return { ...tool, inputSchema: entry?.inputSchema ?? null, activity: recentActivity(server, name, 10, otherComponentsSharingLog(options, server)) };
    }),

    /**
     * The exposure switch: take one tool off the model's menu, or hand it back
     * to policy.
     *
     * This is the one mutation the console makes to what a server exposes, and
     * it is deliberately one-directional in effect. Switching a tool off
     * refuses it before anything else is weighed and hides it from
     * `tools/list`. Switching it back on only *deletes* that row: the tool
     * returns to whatever `policy.yaml` already said, which may still be deny
     * or approve. Nothing stored here can release a call `decide()` refuses, so
     * the console still cannot widen a policy — which is why it may do this at
     * all without writing to `policy.yaml`.
     */
    route("PUT", "/api/v1/servers/:id/tools/:tool/exposure", (ctx) => {
      const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const name = ctx.params["tool"]!;

      /*
       * The tool name is checked against what a *live* gateway says it is
       * serving, which is the whole reason this route can exist at all now.
       * A name taken from a stale list would write a row that reads as
       * protection and guards nothing -- the gateway's own admin API refuses
       * for exactly this reason before it writes.
       */
      const surface = toolSurfaceFor(server, tenant);
      const writable = surfaceWritable(surface);
      if (!writable.ok) throw unprocessable(`cannot change exposure for "${server.entry.id}": ${writable.why}`);

      const entry = surface.entries.find((t) => t.name === name);
      if (!entry) {
        throw notFound(
          `no tool "${name}" in what "${server.entry.id}" is currently serving. ` +
            `Its upstreams advertise: ${surface.entries.map((t) => t.name).join(", ") || "nothing"}.`
        );
      }

      const body = (ctx.body ?? {}) as Record<string, unknown>;
      let change;
      try {
        change = parseExposureChange({ tool: name, disabled: body["disabled"], reason: body["reason"] ?? "" });
      } catch (err) {
        throw unprocessable(`invalid exposure change: ${(err as Error).message}`);
      }

      const scoped = scopedFor(server, tenant);
      /*
       * The disable-keeps / enable-rolls-back asymmetry lives in core, because
       * the gateway's admin API and its CLI flip the same bit and three
       * hand-copied versions of that rule is how two of them end up wrong.
       */
      const { changed, warning } = applyExposureChange({
        scoped,
        audit: auditFor(server, ctx.actor),
        change,
        actor: ctx.actor,
        effect: entry.effect ?? undefined,
        channel: `the console, for tenant ${tenant === "" ? "(none)" : tenant}`
      });

      // Re-read, so the row returned reflects the write that just happened
      // rather than the surface as it was before it.
      const updated = toolSurfaceFor(server, tenant).entries.find((t) => t.name === name) ?? entry;
      const tool = toolProtection(server, updated, scoped.listGrants({ activeOnly: true }));
      return { tool, changed, warning, tenant, explicitTenant: explicit };
    }),

    /* per-tool rules
     *
     * The console's one policy writer, and the thing that ended its "can only
     * narrow" posture.
     *
     * The exposure switch is allowed to live in the approvals database because
     * it can only subtract. Setting a tool's rule is not: it can turn a refused
     * tool into one that runs. So it writes `policy.yaml` instead — the file
     * people review in git — which keeps the Policy page, `hmcp policy` and a
     * diff describing everything in force, and the gateway adopts it within
     * about a second.
     *
     * The boundary is in `policy-write.ts` and is checked per write: one rule
     * per tool, named literally, every other rule identical in value and in
     * position, nothing outside `rules` touched, no regex and no `coerce`, and
     * a confirmation for each of the three ways a change can widen something.
     *
     * The general writers -- any setting, any rule, the file as text -- are in
     * `routes/policy.ts`, under `/policy/setting`, `/policy/rules` and
     * `/policy/file`, with a loosening acknowledgement of their own. `PUT
     * /policy` itself still does not exist, and two tests assert the 404.
     */
    route("POST", "/api/v1/servers/:id/policy/tool-rule/preview", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const { draft, entry, liveTools } = toolRuleTarget(server, tenant, ctx.body, ctx.actor);
      const preview = previewToolRule({
        policy: server.policy,
        draft,
        disabled: entry.disabled !== null,
        liveTools
      });
      return toolRulePreviewDto(server, preview);
    }),

    /** What reverting to policy would leave behind, before anything is removed. */
    route("GET", "/api/v1/servers/:id/policy/tool-rule/:tool/preview-clear", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const name = ctx.params["tool"]!;
      const entry = toolSurfaceFor(server, tenant).entries.find((t) => t.name === name);
      const preview = previewClearToolRule({
        policy: server.policy,
        tool: name,
        disabled: entry?.disabled != null
      });
      if (!preview) throw notFound(`no console-written rule for "${name}"`);
      return {
        removed: preview.removed,
        yaml: ruleToYaml(preview.removed),
        verdict: { kind: preview.verdict.kind, ruleId: preview.verdict.ruleId, reason: preview.verdict.reason },
        current: { kind: preview.current.kind, ruleId: preview.current.ruleId },
        /* What will bound the tool once ours is gone — the rule that governed
           it before, bounds and all. */
        bounds: boundsOf(preview.policy.rules.find((r) => globMatch(r.match, name))),
        becomesUnclassified: preview.becomesUnclassified,
        expectedDigest: policyDigest(server.policy)
      };
    }),

    route("POST", "/api/v1/servers/:id/policy/tool-rule", (ctx) => {
      const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const { draft, entry, liveTools } = toolRuleTarget(server, tenant, ctx.body, ctx.actor);

      if (server.policyFile === null || !server.policyWritable.ok) {
        throw unprocessable(server.policyWritable.why ?? "this gateway's policy cannot be written from here");
      }

      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const expectedDigest = typeof body["expectedDigest"] === "string" ? body["expectedDigest"] : "";
      if (!expectedDigest) {
        throw badRequest(
          "expectedDigest is required: it is the digest of the policy the preview was computed from, " +
            "and without it a file edited in the meantime would be overwritten"
        );
      }

      const preview = previewToolRule({ policy: server.policy, draft, liveTools });
      const result = writeToolRule({
        policyPath: server.policyFile,
        draft,
        expectedDigest,
        knownToLiveSurface: true,
        liveTools,
        writesAllowed: true,
        overridesAllowed: server.policyOverrides
      });

      if (result.kind === "stale") throw conflict(result.why);
      if (result.kind === "refused") {
        /*
         * A refused widening is exactly the record a security log should carry.
         * Written before the 422 so the attempt is in the chain, with what the
         * operator was shown — the predecessor of this route exported a
         * refusal id and emitted it nowhere.
         */
        try {
          auditFor(server, ctx.actor).append({
            tool: draft.tool,
            effect: draft.effect,
            decision: "deny",
            tenant: tenant || null,
            rule_id: TOOL_RULE_REFUSED,
            reason: `${ctx.actor} tried to set a rule for ${draft.tool} and it was refused: ${result.why}`,
            outcome: "denied",
            args_redacted: {
              tool: draft.tool,
              effect: draft.effect,
              decision: draft.decision,
              needs: result.needs ?? null,
              origin: "console"
            }
          });
        } catch {
          /* the refusal below is the outcome; an unwritable log must not change it */
        }
        throw unprocessable(result.why);
      }

      /*
       * Audited after the write and deliberately not rolled back when the
       * record fails.
       *
       * The grants route rolls back for the opposite reason: a grant releasing
       * calls with nobody recorded as granting it is the thing the log exists
       * to prevent. Here the file is already on disk and the gateway may have
       * reloaded it, so undoing would be a second write — removing a rule,
       * which is itself unaudited. A rule visible in the file and in `git diff`
       * with no log line is a smaller problem than a writer that deletes rules
       * on an I/O error. The failure is reported.
       */
      let warning: string | null = null;
      try {
        auditFor(server, ctx.actor).appendStrict({
          tool: draft.tool,
          effect: draft.effect,
          /* What policy now says, not what was asked for — so the Audit page's
             decision filter means something for every op. */
          decision: preview.verdict.kind,
          tenant: tenant || null,
          rule_id: result.action === "update" ? TOOL_RULE_UPDATE : TOOL_RULE_SET,
          reason:
            `${draft.tool} set to ${draft.effect}/${draft.decision} via the console by ${ctx.actor}` +
            (draft.reason ? `: ${draft.reason}` : "") +
            `; rule "${result.rule!.id}" written to ${server.policyFile}` +
            (preview.carriedFrom ? `, carrying the bounds from "${preview.carriedFrom}"` : "") +
            (preview.overriddenReason
              ? `, overriding "${preview.overriddenReason.ruleId}" ("${preview.overriddenReason.reason}")`
              : ""),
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
            /* The rule as it was: the only way the log can restore a change. */
            previous: result.previous,
            overrode: preview.overriddenReason,
            acknowledged: draft.acknowledged ?? null,
            stranded: preview.strandedRule,
            loosens: preview.loosens,
            /*
             * A per-tool rule is process-wide: it applies to every tenant of
             * this gateway, unlike the exposure switch beside it. Recorded so
             * the log does not imply otherwise.
             */
            scope: "all tenants",
            origin: "console",
            policy_digest_before: result.previousDigest,
            policy_digest_after: result.digest
          }
        });
      } catch (err) {
        warning =
          `${draft.tool} was set but the audit record failed: ${(err as Error).message}. ` +
          `The rule is in ${server.policyFile}.`;
      }

      /*
       * Re-read from disk, so what comes back is what a reader of the file
       * would see — including that the gateway has probably not reloaded yet,
       * which is why the tool's verdict here may still describe the old policy
       * for a moment.
       */
      const reloaded = loadServer(server.entry);
      const after = toolSurfaceFor(reloaded, tenant).entries.find((t) => t.name === draft.tool);
      const tool = after
        ? toolProtection(reloaded, after, scopedFor(reloaded, tenant).listGrants({ activeOnly: true }))
        : null;

      return {
        rule: result.rule,
        action: result.action,
        digest: result.digest,
        previousDigest: result.previousDigest,
        policyPath: server.policyFile,
        yaml: ruleToYaml(result.rule!),
        carriedFrom: preview.carriedFrom,
        strandedRule: preview.strandedRule,
        tool,
        warning,
        tenant,
        explicitTenant: explicit
      };
    }),

    /** Revert to policy: remove the console's rule and nothing else. */
    route("DELETE", "/api/v1/servers/:id/policy/tool-rule/:tool", (ctx) => {
      const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const name = ctx.params["tool"]!;
      if (server.policyFile === null || !server.policyWritable.ok) {
        throw unprocessable(server.policyWritable.why ?? "this gateway's policy cannot be written from here");
      }
      const expectedDigest = ctx.query.get("expectedDigest") ?? "";
      if (!expectedDigest) throw badRequest("expectedDigest is required");

      const liveTools = toolSurfaceFor(server, tenant).entries.map((t) => t.name);
      const before = previewClearToolRule({ policy: server.policy, tool: name });
      const result = clearToolRule({
        policyPath: server.policyFile,
        tool: name,
        expectedDigest,
        liveTools,
        writesAllowed: true
      });
      if (result.kind === "stale") throw conflict(result.why);
      if (result.kind === "refused") throw unprocessable(result.why);

      let warning: string | null = null;
      try {
        auditFor(server, ctx.actor).appendStrict({
          tool: name,
          effect: result.previous?.effect ?? null,
          decision: before?.verdict.kind ?? "deny",
          tenant: tenant || null,
          rule_id: TOOL_RULE_CLEAR,
          reason:
            `${name} handed back to policy by ${ctx.actor}; rule "${result.previous?.id}" removed from ` +
            `${server.policyFile}. It is now ${before?.verdict.kind ?? "decided by policy"} under ` +
            `"${before?.verdict.ruleId}".`,
          outcome: "completed",
          args_redacted: {
            op: "cleared",
            tool: name,
            /* The removed rule in full: the log is the only place it survives. */
            previous: result.previous,
            becomes_unclassified: before?.becomesUnclassified ?? false,
            scope: "all tenants",
            origin: "console",
            policy_digest_before: result.previousDigest,
            policy_digest_after: result.digest
          }
        });
      } catch (err) {
        warning =
          `the rule was removed but the audit record failed: ${(err as Error).message}. ` +
          `It was: ${JSON.stringify(result.previous)}`;
      }

      const reloaded = loadServer(server.entry);
      const after = toolSurfaceFor(reloaded, tenant).entries.find((t) => t.name === name);
      const tool = after
        ? toolProtection(reloaded, after, scopedFor(reloaded, tenant).listGrants({ activeOnly: true }))
        : null;

      return {
        removed: result.previous,
        digest: result.digest,
        becomesUnclassified: before?.becomesUnclassified ?? false,
        tool,
        warning,
        tenant,
        explicitTenant: explicit
      };
    }),

    /**
     * The other half of the answer to "an unclassified tool is a wall": leave
     * the tool unclassified and change what that means, from refused outright
     * to held for a human.
     *
     * A posture change rather than a permission grant -- nothing runs unasked
     * under either value -- which is why it is a toggle between the schema's
     * two existing values and not a form.
     */
    route("PUT", "/api/v1/servers/:id/policy/unclassified", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const value = body["value"];
      if (value !== "deny" && value !== "approve") {
        throw badRequest('value must be "deny" or "approve"');
      }
      if (server.policyFile === null || !server.policyWritable.ok) {
        throw unprocessable(server.policyWritable.why ?? "this gateway's policy cannot be written from here");
      }
      const expectedDigest = typeof body["expectedDigest"] === "string" ? body["expectedDigest"] : "";
      if (!expectedDigest) throw badRequest("expectedDigest is required");

      const result = writeUnclassifiedPosture({
        policyPath: server.policyFile,
        value,
        expectedDigest,
        actor: ctx.actor,
        writesAllowed: true
      });
      if (result.kind === "stale") throw conflict(result.why);
      if (result.kind === "refused") throw unprocessable(result.why);

      let warning: string | null = null;
      try {
        auditFor(server, ctx.actor).appendStrict({
          tool: "(policy)",
          effect: null,
          decision: value === "approve" ? "approve" : "deny",
          tenant: tenant || null,
          rule_id: UNCLASSIFIED_POSTURE_RULE,
          reason:
            `defaults.on_unclassified set to ${value} via the console by ${ctx.actor}; ` +
            (value === "approve"
              ? "a tool nothing classifies is now held for a human rather than refused outright"
              : "a tool nothing classifies is now refused outright rather than held for a human"),
          outcome: "completed",
          args_redacted: {
            on_unclassified: value,
            policy_digest_before: result.previousDigest,
            policy_digest_after: result.digest
          }
        });
      } catch (err) {
        warning = `the change was written but the audit record failed: ${(err as Error).message}`;
      }

      return { value, digest: result.digest, previousDigest: result.previousDigest, warning };
    }),

    /* approvals */

    route("GET", "/api/v1/servers/:id/approvals/pending", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const limit = intParam(ctx.query, "limit") ?? 50;
      return approvalScopes(server, tenant)
        .flatMap((s) => s.listPending(limit))
        .sort((a, b) => a.created_at - b.created_at)
        .slice(0, limit)
        .map(approvalDto);
    }),

    route("GET", "/api/v1/servers/:id/approvals", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const limit = intParam(ctx.query, "limit") ?? 50;
      return approvalScopes(server, tenant)
        .flatMap((s) => s.list(limit))
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, limit)
        .map(approvalDto);
    }),

    route("POST", "/api/v1/servers/:id/approvals/:aprId/decide", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = (ctx.body ?? {}) as { state?: unknown; note?: unknown; classify?: unknown; remember?: unknown };
      if (body.state !== "granted" && body.state !== "denied") {
        throw badRequest('state must be "granted" or "denied"');
      }
      const note = typeof body.note === "string" ? body.note : "";
      // The toolbox's own request, or one the Claude Code guard parked in the same database.
      const holder = approvalScopeOf(server, tenant, ctx.params["aprId"]!);

      /*
       * "Approve, and allow calls like this for a while": the grant is built
       * from this call by core's `rememberOnApprove`, the same code `hmcp
       * approve --remember` runs, and created *before* the decision, so a
       * grant that cannot be written leaves the call undecided rather than
       * released with the question unanswered.
       */
      let remembered: StandingGrantRow | null = null;
      if (body.remember !== undefined && body.remember !== null) {
        if (body.state !== "granted") throw badRequest("remember goes with approving a call, not refusing one");
        /*
         * Refused for a Claude Code call. A grant written here would be bounded
         * by this toolbox's policy and recorded in its name, while the guard
         * that spends it may be checking calls against another policy file.
         * A standing permission for a Claude Code tool is a rule naming
         * `claude-code__<tool>`, written on purpose.
         */
        if (holder.scope.component === GUARD_COMPONENT) {
          throw unprocessable(
            `"Approve and remember" is not offered for Claude Code's own tools. Approve this call on its own, or add a ` +
              `rule for this tool (claude-code__…) to the toolbox's policy. Nothing was approved.`
          );
        }
        const parsed = RememberSchema.safeParse(body.remember);
        if (!parsed.success) {
          throw badRequest(
            `remember must be {ttlSeconds, maxUses}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
          );
        }
        const scoped = holder;
        const row = scoped.get(ctx.params["aprId"]!);
        if (!row) throw notFound(`no approval request with id ${ctx.params["aprId"]}`);
        if (row.state !== "pending") throw conflict(`approval ${row.id} is already ${row.state} and cannot be decided again`);
        try {
          remembered = rememberOnApprove({
            scoped,
            audit: auditFor(server, ctx.actor),
            row,
            policy: server.policy,
            ttlSeconds: parsed.data.ttlSeconds,
            maxUses: parsed.data.maxUses,
            actor: ctx.actor,
            via: "the console"
          });
        } catch (err) {
          if (err instanceof RememberError) throw unprocessable(`${err.message} Nothing was approved.`);
          throw err;
        }
      }

      /*
       * "Approve, and stop asking me about this tool."
       *
       * Only offered for a call held because nothing classified the tool --
       * under `on_unclassified: approve`, where the queue is the only place
       * the gap shows up -- and it may only ever write `decision: approve`.
       *
       * The reviewer approved *one call*. Turning that into a standing
       * permission from a checkbox beside a queue row is exactly the widening
       * this whole boundary exists to prevent, so the effect is theirs to pick
       * and the decision is fixed: the tool stops being unclassified and keeps
       * asking. Making it run unasked is the full form on the Functions page,
       * with its preview and its confirmation.
       */
      const classifyEffect =
        typeof (body.classify as Record<string, unknown> | undefined)?.["effect"] === "string"
          ? ((body.classify as Record<string, unknown>)["effect"] as string)
          : null;
      const result = holder.decideChecked(ctx.params["aprId"]!, body.state, ctx.actor, note);
      if (!result.ok && remembered) {
        // Lost a race after the grant was made: withdraw it, and say so in the log.
        holder.revokeGrant(remembered.id, "system");
        auditFor(server, ctx.actor).append({
          tool: remembered.tool_match,
          decision: "deny",
          rule_id: "standing_grant.revoke",
          reason: `standing grant ${remembered.id} withdrawn: the approval it remembered could not be decided (${result.error})`,
          outcome: "completed",
          grant_id: remembered.id
        });
      }
      if (!result.ok) {
        throw result.error.includes("no approval request") ? notFound(result.error) : conflict(result.error);
      }

      // The CLI leaves no audit trace when a human approves; the console should
      // not inherit that gap. A decision is itself a security event.
      const { args } = parseArgs(result.row);
      auditFor(server, ctx.actor).append({
        tool: result.row.tool,
        effect: (result.row.effect as AuditRecord["effect"]) ?? null,
        decision: body.state === "granted" ? "approve" : "deny",
        rule_id: "approval.decide",
        reason: `${body.state === "granted" ? "approved" : "denied"} by ${ctx.actor} in the console${note ? `: ${note}` : ""}`,
        outcome: "completed",
        approval_id: result.row.id,
        args_redacted: (args ?? null) as Record<string, unknown> | null
      });

      /*
       * After the decision, never before, and its failure never undoes it.
       *
       * The call in flight was already released; a file write that fails must
       * not turn an approval the reviewer gave into a refusal, and it must not
       * leave them to answer the same question twice. So the outcome of the
       * classification is reported beside the decision rather than replacing
       * it.
       */
      let classified: { ruleId: string } | null = null;
      let classifyWarning: string | null = null;
      if (classifyEffect && body.state === "granted") {
        try {
          classified = classifyFromApproval(server, tenant, result.row, classifyEffect, ctx.actor);
        } catch (err) {
          classifyWarning = `the call was approved, but ${result.row.tool} was not classified: ${(err as Error).message}`;
        }
      }

      return {
        ...approvalDto(result.row),
        classified,
        classifyWarning,
        remembered: remembered ? grantDto(holder.getGrant(remembered.id) ?? remembered) : null
      };
    }),

    /* standing grants */

    route("GET", "/api/v1/servers/:id/grants", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const activeOnly = ctx.query.get("state") === "active";
      return scopedFor(server, tenant)
        .listGrants({ activeOnly, limit: intParam(ctx.query, "limit") ?? 100 })
        .map(grantDto);
    }),

    route("POST", "/api/v1/servers/:id/grants", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = (ctx.body ?? {}) as Record<string, unknown>;

      // Accept a TTL and derive the deadline, which is what a form can express.
      const ttl = Number(body["ttl_seconds"]);
      const expires = Number.isFinite(ttl) ? Date.now() + ttl * 1000 : Number(body["expires_at"]);

      let draft;
      try {
        draft = parseGrantDraft({
          tool_match: body["tool_match"],
          effect: body["effect"] ?? null,
          constraints: body["constraints"] ?? {},
          expires_at: expires,
          max_uses: body["max_uses"] ?? null,
          reason: body["reason"],
          created_by: ctx.actor
        });
      } catch (err) {
        throw unprocessable((err as Error).message);
      }

      const scoped = scopedFor(server, tenant);
      const grant = scoped.createGrant(draft);

      // The requirement is that no pre-approval exists unaudited, so this uses
      // appendStrict (which throws) rather than append (which only warns), and
      // the grant is withdrawn if the record cannot be written.
      try {
        auditFor(server, ctx.actor).appendStrict({
          tool: grant.tool_match,
          effect: (grant.effect as AuditRecord["effect"]) ?? null,
          decision: "approve",
          rule_id: "standing_grant.create",
          reason:
            `standing grant ${grant.id} created by ${ctx.actor}: ${grant.reason} ` +
            `(matches ${grant.tool_match}, ${grant.max_uses === null ? "unlimited uses" : `${grant.max_uses} use(s)`}, ` +
            `expires ${new Date(grant.expires_at).toISOString()})`,
          outcome: "completed",
          grant_id: grant.id,
          args_redacted: {
            tool_match: grant.tool_match,
            effect: grant.effect,
            constraints: draft.constraints ?? {},
            max_uses: grant.max_uses,
            expires_at: grant.expires_at
          }
        });
      } catch (err) {
        scoped.revokeGrant(grant.id, "system");
        throw new Error(`the grant was withdrawn because it could not be audited: ${(err as Error).message}`);
      }

      return grantDto(scoped.getGrant(grant.id)!);
    }),

    route("DELETE", "/api/v1/servers/:id/grants/:grantId", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const scoped = scopedFor(server, tenant);
      const id = ctx.params["grantId"]!;
      const existing = scoped.getGrant(id);
      if (!existing) throw notFound(`no standing grant with id "${id}"`);

      const revoked = scoped.revokeGrant(id, ctx.actor);
      if (!revoked) throw conflict(`standing grant ${id} is already ${existing.state}`);

      // Revocation tightens, so unlike creation it is kept even if the audit
      // append fails; the failure is reported instead of undoing the fix.
      let warning: string | null = null;
      try {
        auditFor(server, ctx.actor).appendStrict({
          tool: revoked.tool_match,
          decision: "deny",
          rule_id: "standing_grant.revoke",
          reason: `standing grant ${revoked.id} revoked by ${ctx.actor} after ${revoked.uses} use(s)`,
          outcome: "completed",
          grant_id: revoked.id
        });
      } catch (err) {
        warning = `the grant was revoked but the audit record failed: ${(err as Error).message}`;
      }
      return { ...grantDto(revoked), warning };
    }),

    /**
     * Dry run: what would this grant release, right now?
     *
     * Writes nothing and claims no uses. This is what makes the settings page
     * honest — you see the blast radius before you create the grant.
     */
    route("POST", "/api/v1/servers/:id/grants/preview", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      /*
       * The point of a preview is to show the blast radius before a grant is
       * created, so an empty list has to mean "covers nothing" and nothing
       * else. Reading an unpublished surface would have it quietly claim that
       * about a grant covering every tool the gateway serves.
       */
      const surface = toolSurfaceFor(server, tenant);
      const writable = surfaceWritable(surface);

      const ttl = Number(body["ttl_seconds"]);
      const expires = Number.isFinite(ttl) ? Date.now() + ttl * 1000 : Date.now() + 3600_000;

      let draft;
      try {
        draft = parseGrantDraft({
          tool_match: body["tool_match"],
          effect: body["effect"] ?? null,
          constraints: body["constraints"] ?? {},
          expires_at: expires,
          max_uses: body["max_uses"] ?? null,
          reason: typeof body["reason"] === "string" && body["reason"] ? body["reason"] : "preview",
          created_by: ctx.actor
        });
      } catch (err) {
        throw unprocessable((err as Error).message);
      }

      const candidate: StandingGrantRow = {
        id: "sg_preview",
        ...scopeFor(server, tenant),
        created_at: Date.now(),
        expires_at: draft.expires_at,
        tool_match: draft.tool_match,
        effect: draft.effect ?? null,
        constraints: JSON.stringify(draft.constraints ?? {}),
        max_uses: draft.max_uses ?? null,
        uses: 0,
        reason: draft.reason,
        created_by: draft.created_by,
        state: "active",
        revoked_at: null,
        revoked_by: null,
        closed: draft.closed ? 1 : 0
      };

      return {
        expiresAt: draft.expires_at,
        surfaceKnown: writable.ok,
        surfaceUnknownWhy: writable.ok ? null : writable.why,
        tools: surface.entries.map((entry) => {
          /*
           * Tool and effect only: there is no call here, and weighing the
           * grant's own bounds against an invented empty one reports every
           * value bound as broken.
           */
          const match = grantCoversTool(candidate, entry.name, entry.effect);
          /*
           * Matching the tool is not the whole answer. A grant releases a call
           * held by a rule's bound only when the grant bounds that argument
           * too, so the rule that governs this tool decides how much of it
           * this grant actually reaches. `heldBounds` is what it does not:
           * each one is an argument whose calls will still stop and still ask
           * a person. Empty for a tool the grant does not cover at all, where
           * it would only be noise.
           */
          const rule = server.policy.rules.find((r) => globMatch(r.match, entry.name));
          return {
            name: entry.name,
            effect: entry.effect,
            covers: match.matches,
            why: match.reason,
            heldBounds: match.matches ? grantBoundGaps(draft.constraints ?? {}, rule?.args) : [],
            /*
             * A call can also be held over an argument no bound names at all,
             * which a preview cannot enumerate in advance -- only say to
             * expect.
             */
            unknownArgsHeld: match.matches && rule !== undefined && rule.unknown_args === "approve"
          };
        })
      };
    }),

    /* overview */

    /**
     * Aggregates for the overview, with the bound they were read under.
     *
     * `tenant=*` reads every tenant, which is the only honest way to answer
     * "what is this gateway doing" on a deployment serving several. Anything
     * else goes through `scopedRequest`, so a `jwt-verified` gateway is still
     * refused rather than guessed at.
     */
    route("GET", "/api/v1/servers/:id/metrics", (ctx) => {
      const requested = ctx.query.get("window") ?? "24h";
      if (!isWindow(requested)) throw badRequest(`window must be one of 1h, 24h, 7d, 30d, all`);
      const window: Window = requested;

      if (ctx.query.get("tenant") === "*") {
        const whole = serverById(options, ctx.params["id"]!);
        return buildMetrics(whole, null, window, otherComponentsSharingLog(options, whole));
      }
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      return buildMetrics(server, tenant, window, otherComponentsSharingLog(options, server));
    }),

    /**
     * The scanner rules over what this gateway published.
     *
     * The same rules `hmcp-gateway scan` runs, over the same kind of target, so
     * the console cannot report a different answer than the CLI for one
     * gateway. It reads the upstream's own description rather than the rewritten
     * one, because the rewrite is what injection detection already did and
     * scanning its output would report nothing on the surfaces that needed it.
     */
    route("GET", "/api/v1/servers/:id/scan", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const format = ctx.query.get("format");
      if (format !== null && format !== "json" && format !== "sarif") throw badRequest('format must be "json" or "sarif"');
      const report = buildScan(server, tenant);
      /*
       * The document `hmcp-gateway scan --sarif` writes, from the same
       * function, so a CI upload and a download from here agree.
       */
      if (format === "sarif") return JSON.parse(toSarif(report, "upstream MCP servers")) as unknown;
      return report;
    }),

    /**
     * The policy on disk, beside the digest the running process is enforcing.
     *
     * `protection.runtime.policyApplied` already says whether the two agree,
     * which is enough to raise an alarm and not enough to act on: a reviewer
     * who is told the running gateway is enforcing something else immediately
     * needs to know *what*. The text is the file the console already reads to
     * build every other page, and policy is reviewed in git, so this discloses
     * nothing new.
     *
     * There is no `PUT` here: a test asserts the 404. Editing the file as
     * text is `PUT /policy/file` (routes/policy.ts), digest-locked and graded
     * for loosening like every other policy write.
     */
    route("GET", "/api/v1/servers/:id/policy", (ctx) => {
      const { server } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      // Only a running process's digest: a stopped one's would show as drift that nothing is enforcing.
      const announced = storeFor(server).liveRuntimeState(server.component);
      let text: string | null = null;
      let readError: string | null = null;
      try {
        text = readFileSync(server.policyPath, "utf8");
      } catch (err) {
        readError = (err as Error).message;
      }
      return {
        path: server.policyPath,
        text,
        readError,
        policy: server.policy,
        runningDigest: announced?.policy_digest ?? null,
        runningPolicyPath: announced?.policy_path ?? null
      };
    }),

    /* audit */

    route("GET", "/api/v1/servers/:id/audit", (ctx) => {
      const server = serverById(options, ctx.params["id"]!);
      // A log shared with other toolboxes: their calls are left out unless a component is asked for by name.
      const others = csv(ctx.query, "component") ? [] : otherComponentsSharingLog(options, server);
      const page = queryAuditLog(server.auditPath, {
        limit: intParam(ctx.query, "limit") ?? 50,
        ...(others.length > 0 ? { excludeComponent: others } : {}),
        ...(intParam(ctx.query, "cursor") !== undefined ? { beforeSeq: intParam(ctx.query, "cursor")! } : {}),
        ...(csv(ctx.query, "decision") ? { decision: csv(ctx.query, "decision") as DecisionKind[] } : {}),
        ...(csv(ctx.query, "outcome") ? { outcome: csv(ctx.query, "outcome") as AuditRecord["outcome"][] } : {}),
        ...(csv(ctx.query, "component") ? { component: csv(ctx.query, "component")! } : {}),
        // One log holds every tenant's records, so this is how a reviewer
        // reads one customer's history out of it. `?tenant=` with an empty
        // value selects the records that carry no tenant.
        ...(ctx.query.has("tenant") ? { tenant: csv(ctx.query, "tenant") ?? [""] } : {}),
        // Recording which agent made a call is only half the requirement;
        // without this it would be written down and unaskable.
        ...(csv(ctx.query, "actor") ? { actor: csv(ctx.query, "actor")! } : {}),
        ...(ctx.query.get("tool") ? { tool: ctx.query.get("tool")! } : {}),
        ...(ctx.query.get("since") ? { since: ctx.query.get("since")! } : {}),
        // `until` has existed in AuditQuery all along with no way to ask for
        // it, which left the log readable forwards from a point but not
        // bounded at both ends -- the shape every "what happened during the
        // incident" question has.
        ...(ctx.query.get("until") ? { until: ctx.query.get("until")! } : {}),
        ...(ctx.query.get("noteworthy") ? { noteworthy: true } : {})
      });
      return { ...page, auditPath: server.auditPath };
    }),

    route("GET", "/api/v1/servers/:id/audit/verify", (ctx) => {
      const server = serverById(options, ctx.params["id"]!);
      /*
       * `hmcp audit verify --expect-head`: a head recorded earlier, somewhere
       * the log's owner does not control. The chain alone cannot see its own
       * end being cut off; this is the check that can.
       */
      const expectHead = ctx.query.get("expectHead")?.trim() || undefined;
      if (expectHead !== undefined && !/^[0-9a-f]{16,128}$/i.test(expectHead)) {
        throw badRequest("expectHead must be a hash as the log records it");
      }
      return verifyAuditLog(server.auditPath, expectHead ? { expectHead } : {});
    }),

    /**
     * Combined view across servers.
     *
     * Deduped by audit path, because two servers legitimately share one log by
     * default. Where a path is shared, records are attributed by `component`
     * and the ambiguity is reported rather than guessed at.
     */
    route("GET", "/api/v1/audit", (ctx) => {
      const wanted = csv(ctx.query, "servers");
      const entries = registry(options).servers.filter((s) => !wanted || wanted.includes(s.id));
      const limit = intParam(ctx.query, "limit") ?? 50;

      const byPath = new Map<string, LoadedServer[]>();
      const broken: { id: string; error: string }[] = [];
      for (const entry of entries) {
        try {
          const server = loadServer(entry);
          const list = byPath.get(server.auditPath) ?? [];
          list.push(server);
          byPath.set(server.auditPath, list);
        } catch (err) {
          broken.push({ id: entry.id, error: (err as Error).message });
        }
      }

      const records: (AuditRecord & { serverId: string | null; attribution: string })[] = [];
      for (const [path, servers] of byPath) {
        const page = queryAuditLog(path, { limit, ...(ctx.query.get("noteworthy") ? { noteworthy: true } : {}) });
        for (const record of page.records) {
          const byComponent = servers.find((s) => s.component === record.component);
          const attribution = byComponent ? "component" : servers.length === 1 ? "path" : "ambiguous";
          records.push({
            ...record,
            serverId: byComponent?.entry.id ?? (servers.length === 1 ? servers[0]!.entry.id : null),
            attribution
          });
        }
      }

      records.sort((a, b) => (a.ts === b.ts ? b.seq - a.seq : a.ts < b.ts ? 1 : -1));

      // Surfaced so the UI can say why some records are attributed by
      // component rather than simply by which server was asked for.
      const sharedPaths = [...byPath.entries()]
        .filter(([, servers]) => servers.length > 1)
        .map(([path, servers]) => ({ path, servers: servers.map((s) => s.entry.id) }));

      return { records: records.slice(0, limit), sharedPaths, broken };
    })
  ];
}
