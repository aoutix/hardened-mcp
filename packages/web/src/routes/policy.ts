import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  AuditLog,
  LoosenAcknowledgedSchema,
  MAX_BODY_BYTES,
  POLICY_FILE_EDIT,
  POLICY_RULE_ADD,
  POLICY_RULE_DELETE,
  POLICY_RULE_ORDER,
  POLICY_RULE_SET,
  POLICY_SETTING_PATHS,
  POLICY_SETTING_RULE,
  PolicyWriteError,
  parsePolicySetting,
  parseRuleInput,
  policyDigest,
  previewPolicyFile,
  previewRulesOp,
  readRegistry,
  ruleToYaml,
  writePolicyFile,
  writePolicyRules,
  writePolicySetting,
  type PolicyEditRefusal,
  type PolicyEditStale,
  type PolicyRulesOp,
  type PolicyToolRef,
  type Rule,
  type RulesOpError
} from "hmcp-core";
import { buildSuggestion, gatewayStatus } from "hmcp-gateway";
import { badRequest, conflict, notFound, route, unprocessable, type Route } from "../http.js";
import { chooseTenant, loadServer, type LoadedServer } from "../model/server.js";
import { toolSurfaceFor } from "../model/tools.js";

/**
 * Policy as something the console edits, not only reads: any setting, any
 * rule (hand-written globs included), the whole file as text, and the two
 * read-only views that used to be CLI-only (`suggest`, `status`).
 *
 * The rules for what may be written live in core (`policy-write.ts`): the
 * digest lock, the `policy_writes` refusal, `parsePolicy`, the canonical
 * "only this changed" proof, the atomic write, and the one table that says
 * which direction of each change is the loosening one. This module turns those
 * outcomes into HTTP and writes the audit record. Every write here is
 * process-wide -- policy applies to every tenant of a gateway -- so the
 * tenant a request names is recorded but never narrows the write.
 */

export interface PolicyRouteOptions {
  readonly registryPath: string;
}

/* ------------------------------------------------------------------ helpers */

function serverById(options: PolicyRouteOptions, id: string): LoadedServer {
  const entry = readRegistry(options.registryPath).servers.find((s) => s.id === id);
  if (!entry) throw notFound(`no registered server with id "${id}"`);
  try {
    return loadServer(entry);
  } catch (err) {
    throw unprocessable(`server "${id}" could not be loaded: ${(err as Error).message}`);
  }
}

/** The same tenant rule as every other scoped route in `api.ts`. */
function scopedRequest(options: PolicyRouteOptions, id: string, query: URLSearchParams) {
  const server = serverById(options, id);
  const choice = chooseTenant(server, query.get("tenant"));
  if (!choice.ok) throw unprocessable(choice.why);
  return { server, tenant: choice.tenant, explicit: choice.explicit };
}

function auditFor(server: LoadedServer, actor: string): AuditLog {
  return new AuditLog({ config: server.policy.audit, actor, component: "hmcp-web", cwd: server.cwd });
}

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ");
    throw badRequest(`invalid request: ${detail}`);
  }
  return result.data;
}

/** The file a write goes to, or the reason there is none. Inline and `policy_writes: false` both stop here. */
function writableFile(server: LoadedServer): string {
  if (server.policyFile === null || !server.policyWritable.ok) {
    throw unprocessable(server.policyWritable.why ?? "this gateway's policy cannot be written from here");
  }
  return server.policyFile;
}

/**
 * What a live gateway serves, for grading a change tool by tool. Empty when
 * nothing live has reported, which makes core fall back to judging the rules
 * by their shape -- conservatively -- rather than calling an edit harmless
 * because it was compared against no tools at all.
 */
function liveTools(server: LoadedServer, tenant: string): PolicyToolRef[] {
  const surface = toolSurfaceFor(server, tenant);
  return surface.live ? surface.entries.map((t) => ({ name: t.name, effect: t.effect })) : [];
}

/** Core's refusals as HTTP. `needs` tells the UI an acknowledgement would lift it. */
function settle<T>(result: T | PolicyEditRefusal | PolicyEditStale | RulesOpError): T {
  const r = result as { kind?: string; ok?: boolean; why?: string; needs?: string; missing?: boolean };
  if (r.kind === "stale") throw conflict(r.why!);
  if (r.kind === "refused") throw unprocessable(r.why!, r.needs ? { needs: r.needs } : undefined);
  if (r.ok === false) throw r.missing ? notFound(r.why!) : unprocessable(r.why!);
  return result as T;
}

/**
 * Appends the record for a write that already happened.
 *
 * Not rolled back when the record fails, for the reason `api.ts` gives at the
 * tool-rule route: the file is on disk and may already be adopted, and undoing
 * it would be a second, unaudited write. The failure is reported instead.
 *
 * `decision` says which way the edit moved what policy lets through -- `allow`
 * for a loosening, `deny` otherwise -- so the Activity page's decision filter
 * finds every widening.
 */
function record(
  server: LoadedServer,
  actor: string,
  tenant: string,
  entry: { ruleId: string; loosens: boolean; reason: string; args: Record<string, unknown> }
): string | null {
  try {
    auditFor(server, actor).appendStrict({
      tool: "(policy)",
      effect: null,
      decision: entry.loosens ? "allow" : "deny",
      tenant: tenant || null,
      rule_id: entry.ruleId,
      reason: entry.reason,
      outcome: "completed",
      args_redacted: { ...entry.args, scope: "all tenants", origin: "console" }
    });
    return null;
  } catch (err) {
    return `the change was written but the audit record failed: ${(err as Error).message}`;
  }
}

/* ------------------------------------------------------------------- diffs */

export interface DiffHunk {
  readonly oldStart: number;
  readonly newStart: number;
  /** Each line prefixed with " ", "-" or "+", as in a unified diff. */
  readonly lines: readonly string[];
}

/**
 * A line diff in unified hunks, for the file editor's preview. Plain LCS over
 * whatever differs between the common head and tail; a change too large for
 * that is shown as everything removed and everything added, which is still
 * correct, only less helpful.
 *
 * The gateway.yaml editor has its own flat op/line diff (`lineDiff` in
 * model/gateway-config.ts); the two UIs read different shapes, so both stay.
 */
export function lineDiff(before: string, after: string, context = 3): DiffHunk[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);

  const ops: { op: " " | "-" | "+"; line: string }[] = a.slice(0, head).map((line) => ({ op: " " as const, line }));
  if (am.length * bm.length <= 4_000_000) {
    const n = am.length;
    const m = bm.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i]![j] = am[i] === bm[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) {
        ops.push({ op: " ", line: am[i]! });
        i++;
        j++;
      } else if (j < m && (i === n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
        ops.push({ op: "+", line: bm[j++]! });
      } else {
        ops.push({ op: "-", line: am[i++]! });
      }
    }
  } else {
    ops.push(...am.map((line) => ({ op: "-" as const, line })), ...bm.map((line) => ({ op: "+" as const, line })));
  }
  ops.push(...a.slice(a.length - tail).map((line) => ({ op: " " as const, line })));

  // Line numbers (1-based) each op starts at, in the old and the new text.
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const o of ops) {
    oldAt.push(oldLine);
    newAt.push(newLine);
    if (o.op !== "+") oldLine++;
    if (o.op !== "-") newLine++;
  }

  // Changes closer than two contexts apart share a hunk.
  const changed = ops.flatMap((o, i) => (o.op === " " ? [] : [i]));
  const hunks: DiffHunk[] = [];
  let k = 0;
  while (k < changed.length) {
    let end = k;
    while (end + 1 < changed.length && changed[end + 1]! - changed[end]! <= context * 2) end++;
    const from = Math.max(0, changed[k]! - context);
    const to = Math.min(ops.length - 1, changed[end]! + context);
    hunks.push({
      oldStart: oldAt[from]!,
      newStart: newAt[from]!,
      lines: ops.slice(from, to + 1).map((o) => `${o.op}${o.line}`)
    });
    k = end + 1;
  }
  return hunks;
}

/* ------------------------------------------------------------------- bodies */

const Digest = z.string().min(1).max(200);
const Ack = LoosenAcknowledgedSchema.optional();
const RuleId = z.string().min(1).max(200);
const Order = z.array(RuleId).max(2000);

const SettingBody = z
  .object({ path: z.string().min(1).max(100), value: z.unknown(), expectedDigest: Digest, acknowledged: Ack })
  .strict();
const SetRuleBody = z.object({ rule: z.unknown(), expectedDigest: Digest, acknowledged: Ack }).strict();
const AddRuleBody = z
  .object({ rule: z.unknown(), index: z.number().int().min(0).optional(), expectedDigest: Digest, acknowledged: Ack })
  .strict();
const OrderBody = z.object({ order: Order, expectedDigest: Digest, acknowledged: Ack }).strict();
const PreviewRulesBody = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set"), ruleId: RuleId, rule: z.unknown() }).strict(),
  z.object({ op: z.literal("add"), rule: z.unknown(), index: z.number().int().min(0).optional() }).strict(),
  z.object({ op: z.literal("delete"), ruleId: RuleId }).strict(),
  z.object({ op: z.literal("order"), order: Order }).strict()
]);
const FileText = z.string().max(MAX_BODY_BYTES);
const FilePreviewBody = z.object({ text: FileText }).strict();
const FileBody = z.object({ text: FileText, expectedDigest: Digest, acknowledged: Ack }).strict();

/** A rule from the browser, validated by the policy's own schema. Refusals are 422. */
function ruleFrom(input: unknown, existing?: Rule): Rule {
  try {
    return parseRuleInput(input, existing);
  } catch (err) {
    if (err instanceof PolicyWriteError) throw unprocessable(err.message);
    throw err;
  }
}

/* ------------------------------------------------------------------- routes */

export function policyRoutes(options: PolicyRouteOptions): Route[] {
  /** Shared by the four rule writes: preview, write, audit, answer. */
  const writeRules = (
    ctx: { params: Readonly<Record<string, string>>; query: URLSearchParams; actor: string },
    op: PolicyRulesOp,
    expectedDigest: string,
    acknowledged: { loosens?: boolean | undefined } | undefined,
    auditId: string
  ) => {
    const { server, tenant, explicit } = scopedRequest(options, ctx.params["id"]!, ctx.query);
    const policyPath = writableFile(server);
    const result = settle(
      writePolicyRules({
        policyPath,
        op,
        expectedDigest,
        tools: liveTools(server, tenant),
        writesAllowed: true,
        overridesAllowed: server.policyOverrides,
        acknowledged
      })
    );
    const ruleId = op.kind === "order" ? null : op.kind === "add" ? op.rule.id : op.ruleId;
    const rule = op.kind === "set" || op.kind === "add" ? result.rules.find((r) => r.id === ruleId) ?? null : null;
    const what =
      op.kind === "order"
        ? `rules reordered to ${op.order.join(", ")}`
        : op.kind === "delete"
          ? `rule "${ruleId}" removed`
          : op.kind === "add"
            ? `rule "${ruleId}" added at position ${result.rules.findIndex((r) => r.id === ruleId)}`
            : `rule "${ruleId}" rewritten`;
    const warning = record(server, ctx.actor, tenant, {
      ruleId: auditId,
      loosens: result.loosens,
      reason:
        `${what} in ${policyPath} via the console by ${ctx.actor}` +
        (result.loosens ? `; acknowledged as loosening: ${result.loosenReasons.join("; ")}` : ""),
      args: {
        op: op.kind,
        rule_id: ruleId,
        rule,
        /* The rule as it was: the only way the log can restore a change. */
        previous: result.previous,
        order: op.kind === "order" ? op.order : null,
        changes: result.changes,
        loosens: result.loosens,
        acknowledged: acknowledged ?? null,
        policy_digest_before: result.previousDigest,
        policy_digest_after: result.digest
      }
    });
    return {
      op: op.kind,
      ruleId,
      rule,
      yaml: rule ? ruleToYaml(rule) : null,
      previous: result.previous,
      rules: result.rules,
      changes: result.changes,
      loosens: result.loosens,
      loosenReasons: result.loosenReasons,
      digest: result.digest,
      previousDigest: result.previousDigest,
      policyPath,
      warning,
      tenant,
      explicitTenant: explicit
    };
  };

  return [
    /**
     * One policy setting. The path must be in core's allow-list and the value
     * must pass that path's own schema; a loosening needs
     * `acknowledged.loosens` and is refused outright under
     * `policy_overrides: false`.
     */
    route("PUT", "/api/v1/servers/:id/policy/setting", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = parseBody(SettingBody, ctx.body);
      try {
        parsePolicySetting(body.path, body.value);
      } catch (err) {
        throw badRequest((err as Error).message, { paths: POLICY_SETTING_PATHS });
      }
      const policyPath = writableFile(server);
      const result = settle(
        writePolicySetting({
          policyPath,
          path: body.path,
          value: body.value,
          expectedDigest: body.expectedDigest,
          writesAllowed: true,
          overridesAllowed: server.policyOverrides,
          acknowledged: body.acknowledged
        })
      );
      const warning = record(server, ctx.actor, tenant, {
        ruleId: POLICY_SETTING_RULE,
        loosens: result.loosens,
        reason:
          `${result.path} changed from ${JSON.stringify(result.before)} to ${JSON.stringify(result.after)} ` +
          `in ${policyPath} via the console by ${ctx.actor}` +
          (result.loosens ? " (acknowledged as loosening)" : ""),
        args: {
          path: result.path,
          before: result.before as never,
          after: result.after as never,
          loosens: result.loosens,
          acknowledged: body.acknowledged ?? null,
          policy_digest_before: result.previousDigest,
          policy_digest_after: result.digest
        }
      });
      return {
        path: result.path,
        before: result.before,
        after: result.after,
        loosens: result.loosens,
        digest: result.digest,
        previousDigest: result.previousDigest,
        policyPath,
        warning
      };
    }),

    /** What a rule edit would do to every live tool. Writes nothing. */
    route("POST", "/api/v1/servers/:id/policy/rules/preview", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = parseBody(PreviewRulesBody, ctx.body);
      const policy = server.policy;
      let op: PolicyRulesOp;
      switch (body.op) {
        case "set":
          op = { kind: "set", ruleId: body.ruleId, rule: ruleFrom(body.rule, policy.rules.find((r) => r.id === body.ruleId)) };
          break;
        case "add":
          op = { kind: "add", rule: ruleFrom(body.rule), index: body.index };
          break;
        case "delete":
          op = { kind: "delete", ruleId: body.ruleId };
          break;
        case "order":
          op = { kind: "order", order: body.order };
          break;
      }
      const preview = settle(previewRulesOp(policy, op, liveTools(server, tenant)));
      const rule = op.kind === "set" || op.kind === "add" ? op.rule : null;
      return {
        op: op.kind,
        rule,
        yaml: rule ? ruleToYaml(rule) : null,
        previous: preview.previous,
        rules: preview.rules,
        changes: preview.changes,
        loosens: preview.loosens,
        loosenReasons: preview.loosenReasons,
        expectedDigest: policyDigest(policy),
        writable: server.policyWritable,
        overridesAllowed: server.policyOverrides
      };
    }),

    route("PUT", "/api/v1/servers/:id/policy/rules/:ruleId", (ctx) => {
      const body = parseBody(SetRuleBody, ctx.body);
      const ruleId = ctx.params["ruleId"]!;
      const { server } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const rule = ruleFrom(body.rule, server.policy.rules.find((r) => r.id === ruleId));
      return writeRules(ctx, { kind: "set", ruleId, rule }, body.expectedDigest, body.acknowledged, POLICY_RULE_SET);
    }),

    route("POST", "/api/v1/servers/:id/policy/rules", (ctx) => {
      const body = parseBody(AddRuleBody, ctx.body);
      const rule = ruleFrom(body.rule);
      return writeRules(ctx, { kind: "add", rule, index: body.index }, body.expectedDigest, body.acknowledged, POLICY_RULE_ADD);
    }),

    /** `?expectedDigest=…`, and `&acknowledged=loosens` when the preview said it loosens. */
    route("DELETE", "/api/v1/servers/:id/policy/rules/:ruleId", (ctx) => {
      const expectedDigest = ctx.query.get("expectedDigest") ?? "";
      if (!expectedDigest) throw badRequest("expectedDigest is required");
      const acknowledged = ctx.query.get("acknowledged") === "loosens" ? { loosens: true } : undefined;
      return writeRules(ctx, { kind: "delete", ruleId: ctx.params["ruleId"]! }, expectedDigest, acknowledged, POLICY_RULE_DELETE);
    }),

    route("POST", "/api/v1/servers/:id/policy/rules/order", (ctx) => {
      const body = parseBody(OrderBody, ctx.body);
      return writeRules(ctx, { kind: "order", order: body.order }, body.expectedDigest, body.acknowledged, POLICY_RULE_ORDER);
    }),

    /** The policy file as text, with the digest an edit must be given back. */
    route("GET", "/api/v1/servers/:id/policy/file", (ctx) => {
      const { server } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      let text: string | null = null;
      let readError: string | null = null;
      if (server.policyFile !== null) {
        try {
          text = readFileSync(server.policyFile, "utf8");
        } catch (err) {
          readError = (err as Error).message;
        }
      }
      return {
        path: server.policyFile,
        text,
        readError,
        digest: policyDigest(server.policy),
        writable: server.policyWritable,
        overridesAllowed: server.policyOverrides
      };
    }),

    /**
     * What replacing the file with `text` would do. Invalid YAML and an
     * invalid policy come back as `valid: false` with the reason, not as an
     * error, because the editor shows them beside the text.
     */
    route("POST", "/api/v1/servers/:id/policy/file/preview", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = parseBody(FilePreviewBody, ctx.body);
      let current = "";
      if (server.policyFile !== null) {
        try {
          current = readFileSync(server.policyFile, "utf8");
        } catch {
          current = "";
        }
      }
      const preview = previewPolicyFile(server.policy, body.text, liveTools(server, tenant));
      return {
        valid: preview.valid,
        error: preview.error,
        diff: lineDiff(current, body.text),
        changes: preview.changes,
        loosens: preview.loosens,
        loosenReasons: preview.loosenReasons,
        expectedDigest: policyDigest(server.policy),
        writable: server.policyWritable,
        overridesAllowed: server.policyOverrides
      };
    }),

    route("PUT", "/api/v1/servers/:id/policy/file", (ctx) => {
      const { server, tenant } = scopedRequest(options, ctx.params["id"]!, ctx.query);
      const body = parseBody(FileBody, ctx.body);
      const policyPath = writableFile(server);
      let current = "";
      try {
        current = readFileSync(policyPath, "utf8");
      } catch {
        current = "";
      }
      const result = settle(
        writePolicyFile({
          policyPath,
          text: body.text,
          expectedDigest: body.expectedDigest,
          tools: liveTools(server, tenant),
          writesAllowed: true,
          overridesAllowed: server.policyOverrides,
          acknowledged: body.acknowledged
        })
      );
      const diff = lineDiff(current, body.text);
      const warning = record(server, ctx.actor, tenant, {
        ruleId: POLICY_FILE_EDIT,
        loosens: result.loosens,
        reason:
          `${policyPath} edited as text via the console by ${ctx.actor}` +
          (result.loosens ? `; acknowledged as loosening: ${result.loosenReasons.join("; ")}` : ""),
        args: {
          /* The changed lines, capped: enough to see and to undo an ordinary edit. */
          diff: diff.flatMap((h) => h.lines.filter((l) => !l.startsWith(" "))).slice(0, 200),
          changes: result.changes,
          loosens: result.loosens,
          acknowledged: body.acknowledged ?? null,
          policy_digest_before: result.previousDigest,
          policy_digest_after: result.digest
        }
      });
      return {
        digest: result.digest,
        previousDigest: result.previousDigest,
        diff,
        changes: result.changes,
        loosens: result.loosens,
        loosenReasons: result.loosenReasons,
        policyPath,
        warning
      };
    }),

    /**
     * What watch-only mode saw, and the bounded rules that would fit it --
     * `hmcp-gateway suggest`. It only proposes: applying a suggestion goes
     * through the rule writers above, with their preview and acknowledgement.
     */
    route("GET", "/api/v1/servers/:id/suggestions", (ctx) => {
      const server = serverById(options, ctx.params["id"]!);
      const since = ctx.query.get("since") || undefined;
      if (since !== undefined && Number.isNaN(Date.parse(since))) {
        throw badRequest("since must be an ISO date or timestamp");
      }
      try {
        return buildSuggestion(server.policyPath, since);
      } catch (err) {
        throw unprocessable(`could not read what this gateway observed: ${(err as Error).message}`);
      }
    }),

    /** `hmcp-gateway status`: is it running, on which policy, and what it has done lately. */
    route("GET", "/api/v1/servers/:id/status", (ctx) => {
      const server = serverById(options, ctx.params["id"]!);
      try {
        return gatewayStatus(server.policyPath);
      } catch (err) {
        throw unprocessable(`could not read this gateway's status: ${(err as Error).message}`);
      }
    })
  ];
}
