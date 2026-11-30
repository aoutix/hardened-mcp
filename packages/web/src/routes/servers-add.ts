/** Test it, install, locked keys, live status, retry, move-to-locked. Workstream E. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseDocument, stringify } from "yaml";
import { z } from "zod";
import {
  AuditLog,
  SECRET_NAME,
  SecretStore,
  expandPath,
  isSecretRef,
  parsePolicy,
  policyDigest,
  readRegistry,
  writeAtomically,
  writeRegistry,
  type AuditEntry,
  type Policy,
  type RegistryEntry,
  type SecretEntry,
  type SecretValue,
  type UpstreamLiveState
} from "hmcp-core";
import {
  UpstreamSchema,
  catalogCheck,
  catalogEntry,
  detectClients,
  emitPolicyYaml,
  loadGatewayConfig,
  materializeDraft,
  type AdoptionPlan,
  type DraftServer,
  type FieldValues,
  type GatewayConfig,
  type MaterializedDraft,
  type ProbeOutcome,
  type Upstream
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { HttpError, conflict, notFound, respond, route, unprocessable, type Route } from "../http.js";
import type {
  CreateSecretRequest,
  InstallResponse,
  LiveResponse,
  MoveSecretsResponse,
  SecretsResponse,
  TestServerResponse
} from "../contracts/onboarding.js";
import { loadServer, storeFor, type LoadedServer } from "../model/server.js";
import { commandPathsFrom, doctor } from "../model/doctor.js";
import {
  applyPolicyChanges,
  applyStateFor,
  commitGatewayText,
  digestText,
  egressChangesFor,
  gatewayLoosens,
  liveRows,
  parseGatewayText,
  readGatewayFile,
  readGatewayFileOrBroken,
  isBroken,
  redactUpstream,
  refuseIfOverridesOff,
  requestRetry,
  KEPT_SECRET,
  sameExcept,
  unchangedBatch,
  type PolicyBatchResult,
  type PolicyChange
} from "../model/gateway-config.js";
import {
  forgetProbe,
  offersSignIn,
  packRulesFor,
  recallProbe,
  rememberProbe,
  runProbe,
  scratchPolicy,
  sweepTestLeftovers,
  scratchSecretStore,
  scrubSecrets,
  withProbeSlot
} from "../model/probe.js";
import { processes } from "../model/process.js";
import { consoleOAuthFetch } from "./oauth.js";

/**
 * Adding a server the way a person who knows nothing technical does it:
 * fill in a form, press "Test it", see the tools, press "Save and turn on".
 *
 * The rules the rest of the console keeps hold here too, with two additions
 * that come from keys now being typed into a page:
 *
 * - A key's value goes from the request into the locked-keys file and nowhere
 *   else. Before install it lives only in this process's memory and a scratch
 *   file deleted after the test; no response, audit record or error carries it.
 * - Saving touches two files (policy.yaml for the address and rules, then
 *   gateway.yaml for the server). Policy is written first, so the server never
 *   runs without its rules; if gateway.yaml is refused, the policy and any new
 *   keys are put back.
 */

/** The toolbox made for someone who has none yet. */
export const DEFAULT_GATEWAY_ID = "main";
export const DEFAULT_GATEWAY_LABEL = "My toolbox";

/* ------------------------------------------------------------------ helpers */

function entryById(options: ApiOptions, id: string): RegistryEntry | undefined {
  return readRegistry(options.registryPath).servers.find((s) => s.id === id);
}

function serverFor(entry: RegistryEntry): LoadedServer {
  try {
    return loadServer(entry);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unprocessable(`toolbox "${entry.id}" could not be loaded: ${(err as Error).message}`);
  }
}

function requireServer(options: ApiOptions, id: string): LoadedServer {
  const entry = entryById(options, id);
  if (!entry) throw notFound(`there is no toolbox called "${id}"`);
  return serverFor(entry);
}

function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body === undefined ? {} : body);
  if (!parsed.success) {
    throw unprocessable(parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "(body)"}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

function secretStore(): SecretStore {
  return new SecretStore();
}

/**
 * The new upstream with every env or header value the page could only send
 * back as the kept-secret marker put back from the server it replaces. A
 * marker with nothing to put back is dropped rather than written as text.
 */
function keepSavedValues(next: Upstream, before: Upstream): Upstream {
  const restore = (now: Record<string, SecretValue>, was: Record<string, SecretValue> | undefined) => {
    const out: Record<string, SecretValue> = {};
    for (const [k, v] of Object.entries(now)) {
      if (v !== KEPT_SECRET) out[k] = v;
      else if (was?.[k] !== undefined) out[k] = was[k]!;
    }
    return out;
  };
  if (next.transport === "stdio") return { ...next, env: restore(next.env, before.transport === "stdio" ? before.env : undefined) };
  return { ...next, headers: restore(next.headers, before.transport === "http" ? before.headers : undefined) };
}

/**
 * Setting a server up again with a new value for a key it already had (the
 * "Replace the key" fix): the new value goes into that same locked key, under
 * the same name, so gateway.yaml keeps naming it and the turned-down value is
 * not left behind under the old name (UT5 round 4). Only a typed key that
 * another server doesn't also use: changing a shared key would change it for
 * that server too, so a shared one keeps its value and the new one is saved
 * beside it as before (the old one is still in use, so nothing is orphaned).
 */
function replaceKeysInPlace(
  m: MaterializedDraft,
  before: Upstream,
  gatewayId: string,
  usage: Map<string, { gatewayId: string; upstream: string }[]>,
  store: SecretStore
): { materialized: MaterializedDraft; replaces: string[] } {
  const next = m.upstream;
  const now: Record<string, SecretValue> = next.transport === "stdio" ? next.env : next.headers;
  const was: Record<string, SecretValue> | undefined =
    next.transport === before.transport ? (before.transport === "stdio" ? before.env : before.headers) : undefined;
  const rename = new Map<string, string>();
  for (const [k, v] of Object.entries(now)) {
    if (!isSecretRef(v) || !m.secretsToCreate.some((s) => s.name === v.secret)) continue;
    const old = was?.[k];
    if (!old || !isSecretRef(old) || rename.has(v.secret) || [...rename.values()].includes(old.secret)) continue;
    const others = (usage.get(old.secret) ?? []).filter((u) => !(u.gatewayId === gatewayId && u.upstream === before.name));
    if (others.length > 0) continue;
    let entry: SecretEntry | undefined;
    try {
      entry = store.get(old.secret);
    } catch {
      entry = undefined;
    }
    if (!entry || entry.kind !== "value") continue;
    rename.set(v.secret, old.secret);
  }
  if (rename.size === 0) return { materialized: m, replaces: [] };
  const swap = (rec: Record<string, SecretValue>): Record<string, SecretValue> =>
    Object.fromEntries(
      Object.entries(rec).map(([k, v]) => [k, isSecretRef(v) && rename.has(v.secret) ? { ...v, secret: rename.get(v.secret)! } : v])
    );
  const upstream: Upstream = next.transport === "stdio" ? { ...next, env: swap(next.env) } : { ...next, headers: swap(next.headers) };
  return {
    materialized: {
      ...m,
      upstream,
      secretsToCreate: m.secretsToCreate.map((s) => (rename.has(s.name) ? { ...s, name: rename.get(s.name)! } : s))
    },
    replaces: [...rename.values()]
  };
}

/** The real store's names, with a broken or exposed file said in plain words. */
function secretNames(store: SecretStore): string[] {
  return secretSummaries(store).map((s) => s.name);
}

function secretSummaries(store: SecretStore): { name: string; label?: string }[] {
  try {
    return store.list();
  } catch (err) {
    throw unprocessable((err as Error).message);
  }
}

function auditTo(server: LoadedServer, actor: string, entry: AuditEntry, what: string): string | null {
  try {
    new AuditLog({ config: server.policy.audit, actor, component: "hmcp-web", cwd: server.cwd }).appendStrict(entry);
    return null;
  } catch (err) {
    return `${what}, but the audit record failed: ${(err as Error).message}`;
  }
}

function auditEntry(rule: string, reason: string, args: Record<string, unknown>): AuditEntry {
  return {
    tool: "(gateway)",
    effect: null,
    decision: "allow",
    rule_id: rule,
    reason,
    outcome: "completed",
    args_redacted: { ...args, origin: "console" }
  };
}

/** Drops the keys `UpstreamSchema` filled with nothing, so the file says only what was chosen. */
export function upstreamYaml(upstream: Upstream): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(upstream)) {
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;
    if (key === "credential_passthrough" && (value as { enabled?: boolean }).enabled === false) continue;
    out[key] = value;
  }
  return out;
}

/** The policy a new toolbox starts with: watch-only, asking before writes. Same as POST /gateways. */
function newGatewayPolicyText(name: string): string {
  const plan: AdoptionPlan = {
    upstreams: [],
    skipped: [],
    gatewayEnv: {},
    egressAllow: [],
    egressNeedsLocalHttp: false,
    secretsOnDisk: false,
    nameMap: new Map(),
    malformed: []
  };
  const text = emitPolicyYaml(plan, { name, posture: "approve-writes", enforcement: "observe", onUnclassified: "approve" })
    .replace("# Generated by `hmcp-gateway adopt`.", "# Created in the hardened-mcp console.")
    .replace(`\nname: ${name}-adopted\n`, `\nname: ${name}\n`);
  /*
   * A call that asks first is held open for up to 25 seconds while the person
   * answers in the console, so the AI app gets the answer instead of an error
   * telling it to retry.
   */
  const doc = parseDocument(text);
  doc.setIn(["approvals", "wait_seconds"], 25);
  return doc.toString();
}

function newGatewayPolicy(name: string): Policy {
  return parsePolicy(parseDocument(newGatewayPolicyText(name)).toJS(), "policy.yaml");
}

/** Every `{ secret }` name an upstream refers to, including its sign-in. */
function secretRefsOf(upstream: Upstream): string[] {
  const values: SecretValue[] = upstream.transport === "http" ? Object.values(upstream.headers) : Object.values(upstream.env);
  const out = values.filter(isSecretRef).map((r) => r.secret);
  if (upstream.transport === "http" && upstream.oauth) out.push(upstream.oauth.secret);
  return out;
}

/** Which registered toolboxes use which locked keys. Broken files are skipped. */
export function secretUsage(options: ApiOptions): Map<string, { gatewayId: string; upstream: string }[]> {
  const usage = new Map<string, { gatewayId: string; upstream: string }[]>();
  for (const entry of readRegistry(options.registryPath).servers) {
    let config: GatewayConfig;
    try {
      const file = readGatewayFileOrBroken(expandPath(entry.config_path));
      if (isBroken(file)) continue;
      config = file.config;
    } catch {
      continue;
    }
    for (const upstream of config.upstreams) {
      for (const name of secretRefsOf(upstream)) {
        const list = usage.get(name) ?? [];
        list.push({ gatewayId: entry.id, upstream: upstream.name });
        usage.set(name, list);
      }
    }
  }
  return usage;
}

function now(): string {
  return new Date().toISOString();
}

/** A key name from words: "GitHub key" -> "github_key", made unique. */
function secretNameFrom(words: string, taken: ReadonlySet<string>): string {
  const base =
    words
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 56) || "key";
  const start = /^[a-z0-9]/.test(base) ? base : `k${base}`;
  let candidate = start;
  for (let n = 2; taken.has(candidate); n++) candidate = `${start}_${n}`;
  return candidate;
}

/**
 * The hosts a signed-in (OAuth) server needs beyond its own URL: where tokens
 * are refreshed. Not known until sign-in has happened, so read from the
 * stored sign-in, never from the request.
 */
function oauthHosts(upstream: Upstream, store: SecretStore): string[] {
  if (upstream.transport !== "http" || !upstream.oauth) return [];
  let entry: SecretEntry | undefined;
  try {
    entry = store.get(upstream.oauth.secret);
  } catch {
    return [];
  }
  if (!entry || entry.kind !== "oauth") return [];
  const hosts = new Set<string>();
  for (const url of [entry.server_url, entry.metadata.token_endpoint]) {
    try {
      // With the port: a sign-in on :9443 does not need every port on that host.
      hosts.add(new URL(url).host);
    } catch {
      /* a malformed URL adds nothing; the connection will say what is wrong */
    }
  }
  return [...hosts];
}

/**
 * What happened to a pack's rules, in plain words, from what core's batch
 * actually did -- never from what was asked: a rule a person wrote for the
 * same tool wins, and a policy the console may not write gets none.
 */
function packSummary(
  pack: { label: string; rules: readonly { id: string; match: string }[] },
  /** The server's own display name: the pack's label reads "Filesystem MCP server". */
  name: string,
  batch: PolicyBatchResult,
  written: readonly string[],
  unwritable: LoadedServer | null
): string[] {
  if (unwritable) {
    const why = unwritable.policyFile === null ? "its rules are written inside its gateway.yaml" : "it has policy_writes: false";
    return [
      `The ready-made rules for ${name} were not added, because this toolbox's rules can't be changed from the console ` +
        `(${why}). Its tools are decided by the rules it already has.`
    ];
  }
  const out: string[] = [];
  if (written.length > 0) {
    out.push(`Added ${written.length === 1 ? "1 ready-made rule" : `${written.length} ready-made rules`} for ${name}.`);
  }
  const ids = new Set(pack.rules.map((r) => r.id));
  const kept = batch.rulesSkipped.filter((r) => ids.has(r.id));
  if (kept.length > 0) {
    const tools = kept.map((k) => pack.rules.find((r) => r.id === k.id)?.match ?? k.id);
    out.push(
      `Kept your own rule${kept.length === 1 ? "" : "s"} for ${tools.join(", ")} instead of the ready-made ` +
        `one${kept.length === 1 ? "" : "s"}, so ${kept.length === 1 ? "that tool works" : "those tools work"} as you set ${kept.length === 1 ? "it" : "them"}.`
    );
  }
  if (written.length === 0 && kept.length === 0) out.push(`The ready-made rules for ${name} were already in place.`);
  return out;
}

/* ------------------------------------------------------------- live state */

function mergeUpstreams(rows: { upstreams: UpstreamLiveState[] }[]): UpstreamLiveState[] {
  /*
   * Several AI apps can each run the same toolbox. A server is shown as
   * connected if any of them has it connected -- that is what the person can
   * use -- and otherwise as the most recent report about it.
   */
  const byName = new Map<string, UpstreamLiveState>();
  for (const row of rows) {
    for (const u of row.upstreams) {
      const seen = byName.get(u.name);
      if (!seen) byName.set(u.name, u);
      else if (seen.state !== "connected" && (u.state === "connected" || Date.parse(u.since) > Date.parse(seen.since))) {
        byName.set(u.name, u);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function gatewayRunning(options: ApiOptions, id: string, server: LoadedServer): boolean {
  if (processes.isActive(id)) return true;
  // The shared judgement, so a toolbox that just exited is not "running".
  return storeFor(server).liveProcesses(server.component).length > 0;
}

/* ------------------------------------------------------------- request bodies */

/** The draft is workstream D's shape; checked here only as far as this route relies on it. */
const DraftSchema = z
  .object({
    source: z.object({ kind: z.enum(["catalog", "registry", "paste", "manual"]) }).passthrough(),
    name: z.string().min(1).max(64),
    displayName: z.string().min(1).max(200),
    launch: z.object({ transport: z.enum(["stdio", "http"]) }).passthrough(),
    fields: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()).max(50),
    guide: z.array(z.unknown()).max(50),
    requires: z.array(z.string()).max(10),
    pack: z.string().optional(),
    pack_within_field: z.string().optional(),
    warnings: z.array(z.string()).max(50)
  })
  .passthrough();

const TestServerBody = z
  .object({
    gatewayId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
    draft: DraftSchema,
    values: z.record(z.string(), z.union([z.string().max(20_000), z.boolean(), z.array(z.string().max(4096)).max(50)])),
    name: z.string().regex(/^[a-z0-9_]+$/, "a name is lower-case letters, digits and underscores").max(64).optional(),
    /**
     * The server this one takes the place of, by name: a fix such as
     * "Choose the folder again" sets the same server up afresh, and saving
     * puts it where the old one was rather than beside it.
     */
    replacing: z.string().regex(/^[a-z0-9_]+$/).max(64).optional()
  })
  .strict();

const InstallBody = z
  .object({
    probeId: z.string().min(1).max(64),
    expected: z.object({ gateway: z.string().min(1), policy: z.string().min(1) }).strict().optional(),
    acknowledged: z.object({ loosens: z.literal(true) }).strict().optional(),
    /**
     * Only say what saving would loosen, and write nothing: the page asks
     * this first, so the confirmation is not driven by a refused save (which
     * every browser logs as an error).
     */
    preview: z.literal(true).optional()
  })
  .strict();

const CreateSecretBody = z
  .object({
    name: z.string().regex(SECRET_NAME, "a key name is lower-case letters, digits, _ . or -").optional(),
    label: z.string().min(1).max(200),
    value: z.string().min(1).max(20_000)
  })
  .strict();

const PutSecretBody = z.object({ value: z.string().min(1).max(20_000) }).strict();
const MoveBody = z.object({ expectedDigest: z.string().min(1) }).strict();

/* ------------------------------------------------------------------- routes */

export interface ServersAddRouteOptions {
  /** Tests only: let sign-in discovery reach a mock server on 127.0.0.1. */
  readonly oauthAllowLoopbackForTests?: boolean;
}

export function serversAddRoutes(options: ApiOptions & ServersAddRouteOptions): Route[] {
  // A console killed during a test left a typed key in a scratch file and maybe the server running.
  sweepTestLeftovers();
  return [
    /**
     * "Test it". Runs the server with what was typed, against a scratch copy
     * of everything, and keeps the result for install.
     */
    route("POST", "/api/v1/test-server", async (ctx): Promise<TestServerResponse> => {
      const body = parseBody(TestServerBody, ctx.body);
      const draft = body.draft as unknown as DraftServer;
      const values = body.values as FieldValues;
      const gatewayId = body.gatewayId ?? DEFAULT_GATEWAY_ID;
      const entry = entryById(options, gatewayId);
      if (!entry && body.gatewayId && body.gatewayId !== DEFAULT_GATEWAY_ID) {
        throw notFound(`there is no toolbox called "${body.gatewayId}"`);
      }
      const server = entry ? serverFor(entry) : null;

      const real = secretStore();
      const saved = secretSummaries(real);
      const existingSecrets = saved.map((s) => s.name);
      const existingSecretLabels = Object.fromEntries(saved.map((s) => [s.name, s.label]));
      const machine = await doctor();
      // Format checks come from our own catalog, never from the request (see validateFor).
      const catalogFields = draft.source?.kind === "catalog" ? catalogEntry(draft.source.id)?.fields : undefined;
      const check = draft.source?.kind === "catalog" ? catalogCheck(draft.source.id) : undefined;
      let materialized: MaterializedDraft;
      try {
        if (body.replacing && !server?.gateway.config.upstreams.some((u) => u.name === body.replacing)) {
          throw notFound(`there is no server called "${body.replacing}" in this toolbox to set up again`);
        }
        materialized = materializeDraft(draft, values, {
          takenNames: (server?.gateway.config.upstreams.map((u) => u.name) ?? []).filter((n) => n !== body.replacing),
          ...(body.replacing && !body.name ? { name: body.replacing } : {}),
          existingSecrets,
          existingSecretLabels,
          validateFor: (id) => catalogFields?.find((f) => f.id === id)?.validate,
          commandPaths: commandPathsFrom(machine),
          ...(body.name ? { name: body.name } : {})
        });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw unprocessable(`this server could not be set up from what was filled in: ${(err as Error).message}`);
      }
      let replacesSecrets: string[] = [];
      if (body.replacing && server) {
        // Setting a server up again: a value the page only saw as the kept-secret marker is the one already saved.
        const before = server.gateway.config.upstreams.find((u) => u.name === body.replacing)!;
        materialized = { ...materialized, upstream: keepSavedValues(materialized.upstream, before) };
        ({ materialized, replaces: replacesSecrets } = replaceKeysInPlace(materialized, before, gatewayId, secretUsage(options), real));
      }
      const typed = materialized.secretsToCreate.map((s) => s.value);
      const upstream = scrubSecrets(redactUpstream(materialized.upstream), typed);

      if (Object.keys(materialized.problems).length > 0) {
        return {
          probeId: "",
          outcome: { ok: false, tools: [], resources: 0, prompts: 0, findings: [], elapsedMs: 0 },
          upstream,
          egressHosts: materialized.egressHosts,
          problems: scrubSecrets(materialized.problems, typed)
        };
      }

      let outcome = await withProbeSlot(async () => {
        /*
         * A signed-in server is tested with the real locked-keys file: the
         * sign-in already happened there, and a token refreshed during the
         * test rotates the refresh token, so a copy would leave the real one
         * stale. Only newly typed keys need the scratch file, and a sign-in
         * server has none.
         */
        const signedIn = materialized.upstream.transport === "http" && materialized.upstream.oauth !== undefined;
        const scratch =
          signedIn && materialized.secretsToCreate.length === 0
            ? { store: real, dispose: () => {} }
            : scratchSecretStore(materialized, real);
        try {
          const policy = scratchPolicy(
            server?.policy ?? newGatewayPolicy(DEFAULT_GATEWAY_ID),
            materialized.upstream,
            materialized.localNetwork,
            [...materialized.egressHosts, ...oauthHosts(materialized.upstream, real)]
          );
          return await runProbe(materialized.upstream, {
            policy,
            secrets: scratch.store,
            cwd: server?.cwd ?? homedir(),
            ...(materialized.packId ? { packId: materialized.packId } : {}),
            ...(materialized.within ? { within: materialized.within } : {}),
            ...(check ? { checkCall: check } : {})
          });
        } finally {
          scratch.dispose();
        }
      });

      /*
       * A 401 from an http server that was not set up to sign in: ask it
       * whether it offers one. Without a key of our own in the request that is
       * the whole answer ("sign in"); with one, the key was refused and stays
       * the problem, but the page can still offer signing in instead.
       */
      let signInAvailable = false;
      const tried = materialized.upstream;
      if (
        !outcome.ok &&
        outcome.problem?.code === "auth-rejected" &&
        (outcome.problem.detail?.status ?? 401) === 401 &&
        tried.transport === "http" &&
        !tried.oauth
      ) {
        signInAvailable = await offersSignIn(tried.url, consoleOAuthFetch(options.oauthAllowLoopbackForTests === true));
        const sentKey = Object.keys(tried.headers).some((h) => h.toLowerCase() === "authorization");
        if (signInAvailable && !sentKey) {
          outcome = {
            ...outcome,
            problem: { ...outcome.problem, code: "needs-sign-in", detail: { ...outcome.problem.detail, host: new URL(tried.url).host } }
          };
        }
      }

      const cached = rememberProbe({
        gatewayId: entry ? gatewayId : null,
        draft,
        values,
        materialized,
        outcome,
        ...(body.replacing ? { replacing: body.replacing } : {}),
        ...(replacesSecrets.length > 0 ? { replacesSecrets } : {})
      });
      return {
        probeId: cached.probeId,
        outcome: scrubSecrets(outcome, typed),
        upstream,
        egressHosts: materialized.egressHosts,
        problems: {},
        ...(signInAvailable ? { signInAvailable: true } : {})
      };
    }),

    /**
     * "Save and turn on". Creates the default toolbox when there is none.
     * Policy first, then gateway.yaml; either both or neither.
     */
    route("POST", "/api/v1/servers/:id/gateway/install", async (ctx): Promise<InstallResponse> => {
      const id = ctx.params["id"]!;
      const body = parseBody(InstallBody, ctx.body);
      const probe = recallProbe(body.probeId);
      if (!probe) {
        throw new HttpError(410, "probe-expired", "This test result is too old (they last 15 minutes). Press Test it again, then save.");
      }
      if (!probe.outcome.ok) {
        throw unprocessable("The test did not pass, so the server was not saved. Fix what the test found and press Test it again.");
      }
      const { materialized } = probe;
      const upstream = materialized.upstream;
      const entry = entryById(options, id);
      if (!entry && id !== DEFAULT_GATEWAY_ID) throw notFound(`there is no toolbox called "${id}"`);
      const creating = !entry;
      const server = entry ? serverFor(entry) : null;

      /* the files, and the digest checks */
      let gatewayFile: ReturnType<typeof readGatewayFile> | null = null;
      let policyPath: string;
      let policyBefore: string;
      if (server) {
        if (!body.expected) {
          throw conflict("The page did not say which version of this toolbox it saw, so nothing was saved in case it changed meanwhile. Reload, then save again.");
        }
        gatewayFile = readGatewayFile(expandPath(server.entry.config_path));
        if (body.expected.gateway !== gatewayFile.digest || body.expected.policy !== policyDigest(server.policy)) {
          throw conflict("This toolbox was changed since the page loaded it. Reload, then save again, so nothing changed meanwhile is lost.");
        }
        if (probe.replacing) {
          if (!gatewayFile.config.upstreams.some((u) => u.name === probe.replacing)) {
            throw conflict(`The server "${probe.replacing}" was removed from this toolbox since the test. Press Test it again.`);
          }
          if (upstream.name !== probe.replacing && gatewayFile.config.upstreams.some((u) => u.name === upstream.name)) {
            throw conflict(`A server called "${upstream.name}" was added to this toolbox since the test. Press Test it again.`);
          }
        } else if (gatewayFile.config.upstreams.some((u) => u.name === upstream.name)) {
          throw conflict(`A server called "${upstream.name}" was added to this toolbox since the test. Press Test it again.`);
        }
        if (server.policyFile === null || !server.gateway.config.policy_writes) {
          policyPath = "";
          policyBefore = "";
        } else {
          policyPath = server.policyFile;
          policyBefore = readFileSync(policyPath, "utf8");
        }
      } else {
        const dir = join(homedir(), ".hmcp", "gateways", DEFAULT_GATEWAY_ID);
        for (const file of ["gateway.yaml", "policy.yaml"]) {
          if (existsSync(join(dir, file))) {
            throw conflict(`${join(dir, file)} already exists but is not in the console's list. Add it from Connections, or move it away.`);
          }
        }
        policyPath = join(dir, "policy.yaml");
        policyBefore = newGatewayPolicyText(DEFAULT_GATEWAY_ID);
      }

      /* what the policy needs: the address, POST, private addresses, and the pack's rules */
      const namespace = gatewayFile?.config.namespace ?? true;
      const pack = await packRulesFor({
        packId: materialized.packId ?? probe.draft.pack,
        upstreamName: upstream.name,
        namespace,
        toolNames: probe.outcome.tools.map((t) => t.name),
        within: materialized.within
      });
      const changes: PolicyChange[] = [
        ...egressChangesFor(upstream, { localNetwork: materialized.localNetwork }),
        ...[...materialized.egressHosts, ...oauthHosts(upstream, secretStore())].map(
          (host): PolicyChange => ({ kind: "egress-allow", host })
        ),
        ...(pack?.rules ?? []).map((rule): PolicyChange => ({ kind: "rule", rule: { ...rule } as Record<string, unknown> & { id: string; match: string; decision: string } }))
      ];
      let batch: PolicyBatchResult = unchangedBatch(policyBefore);
      if (policyPath) {
        batch = applyPolicyChanges(policyBefore, changes, policyPath);
        if (server) refuseIfOverridesOff(server.gateway.config, batch.loosens);
      }
      else if (changes.length > 0) {
        const probeBatch = applyPolicyChanges(
          stringify(server!.policy),
          changes.filter((c) => c.kind !== "rule")
        );
        if (probeBatch.changed) {
          throw unprocessable(
            "This toolbox's rules can't be changed from the console " +
              (server!.policyFile === null ? "(they are written inside its gateway.yaml)" : "(it has policy_writes: false)") +
              `, and this server needs its network rules changed: ${probeBatch.loosens.join("; ")}. Change them by hand, or add the server to another toolbox.`
          );
        }
      }

      /* gateway.yaml as it will be */
      let gatewayText: string;
      if (gatewayFile) {
        const doc = parseDocument(gatewayFile.text);
        const at = probe.replacing ? gatewayFile.config.upstreams.findIndex((u) => u.name === probe.replacing) : -1;
        if (at >= 0) doc.setIn(["upstreams", at], doc.createNode(upstreamYaml(upstream)));
        else doc.addIn(["upstreams"], doc.createNode(upstreamYaml(upstream)));
        gatewayText = doc.toString();
      } else {
        gatewayText = [
          "# Created in the hardened-mcp console. policy.yaml beside this file decides",
          "# what each tool may do. Keys are kept in the locked-keys file",
          "# (~/.hmcp/secrets.json) and only named here.",
          "",
          stringify(
            { version: 1, name: DEFAULT_GATEWAY_ID, policy: "./policy.yaml", upstreams: [upstreamYaml(upstream)], on_injection: "strip", namespace: true },
            { lineWidth: 0 }
          )
        ].join("\n");
      }
      const parsed = UpstreamSchema.safeParse(upstream);
      if (!parsed.success) throw unprocessable(`the server is not valid: ${parsed.error.issues.map((i) => i.message).join("; ")}`);

      /* everything this loosens, gated before anything is written */
      const gatewayAfter = parseGatewayText(gatewayText);
      const loosens = [...(gatewayFile ? gatewayLoosens(gatewayFile.config, gatewayAfter) : []), ...batch.loosens];
      if (body.preview) return { preview: true, loosens } as unknown as InstallResponse;
      if (loosens.length > 0 && body.acknowledged?.loosens !== true) {
        throw unprocessable(`saving this server lets more through and needs confirming: ${loosens.join("; ")}`, {
          needs: "loosens",
          loosens
        });
      }

      /* keys first: the server refers to them */
      const real = secretStore();
      const createdSecrets: string[] = [];
      // A key given a new value in place (Replace the key), with what it held, for a rollback.
      const replacedSecrets = new Map<string, SecretEntry>();
      const replacing = new Set(probe.replacesSecrets ?? []);
      const rollbackSecrets = () => {
        for (const name of createdSecrets) {
          try {
            real.delete(name);
          } catch {
            /* best effort; the rollback must reach the files too */
          }
        }
        for (const [name, was] of replacedSecrets) {
          try {
            real.set(name, was);
          } catch {
            /* best effort */
          }
        }
      };
      try {
        for (const s of materialized.secretsToCreate) {
          if (replacing.has(s.name)) {
            const was = real.get(s.name);
            if (!was || was.kind !== "value") throw conflict(`The locked key "${s.name}" was changed since the test. Press Test it again.`);
            replacedSecrets.set(s.name, was);
            real.set(s.name, { ...was, value: s.value, updated_at: now() });
            continue;
          }
          if (real.has(s.name)) throw conflict(`A locked key called "${s.name}" was saved since the test. Press Test it again.`);
          const stamp = now();
          real.set(s.name, { kind: "value", value: s.value, label: s.label, created_at: stamp, updated_at: stamp });
          createdSecrets.push(s.name);
        }
      } catch (err) {
        // A key saved before the failure would otherwise stay behind, named by nothing.
        rollbackSecrets();
        if (err instanceof HttpError) throw err;
        throw unprocessable(
          `The keys couldn't be saved in the locked-keys file, so nothing was saved: ` +
            scrubSecrets((err as Error).message, materialized.secretsToCreate.map((x) => x.value))
        );
      }

      /* policy, then gateway.yaml, then (for a new toolbox) the list */
      let newDigest: string;
      const dir = dirname(policyPath || gatewayFile!.path);
      const createdDir = creating && !existsSync(dir);
      try {
        if (creating) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeFileSync(policyPath, batch.text, { encoding: "utf8", mode: 0o600, flag: "wx" });
        } else if (batch.changed) {
          writeAtomically(policyPath, batch.text);
        }
        try {
          if (creating) {
            const configPath = join(dir, "gateway.yaml");
            writeFileSync(configPath, gatewayText, { encoding: "utf8", mode: 0o600, flag: "wx" });
            try {
              loadGatewayConfig(configPath);
              const reg = readRegistry(options.registryPath);
              const added: RegistryEntry = {
                id: DEFAULT_GATEWAY_ID,
                kind: "gateway",
                label: DEFAULT_GATEWAY_LABEL,
                config_path: configPath,
                added_at: now()
              };
              writeRegistry({ ...reg, servers: [...reg.servers, added] }, options.registryPath);
            } catch (err) {
              if (existsSync(configPath)) unlinkSync(configPath);
              throw err;
            }
            newDigest = digestText(gatewayText);
          } else {
            const result = commitGatewayText({
              file: gatewayFile!,
              text: gatewayText,
              expectedDigest: body.expected!.gateway,
              acknowledgedLoosens: body.acknowledged?.loosens === true || loosens.length === 0,
              intended: (before, after) => {
                if (!sameExcept(before, after, ["upstreams"])) return "adding the server would have changed something else too";
                if (probe.replacing) {
                  const at = before.upstreams.findIndex((u) => u.name === probe.replacing);
                  return at >= 0 &&
                    after.upstreams.length === before.upstreams.length &&
                    before.upstreams.every((u, i) => i === at || JSON.stringify(u) === JSON.stringify(after.upstreams[i]))
                    ? null
                    : "setting the server up again would have changed another server too";
                }
                return after.upstreams.length === before.upstreams.length + 1 &&
                  before.upstreams.every((u, i) => JSON.stringify(u) === JSON.stringify(after.upstreams[i]))
                  ? null
                  : "adding the server would have changed something else too";
              }
            });
            newDigest = result.digest;
          }
        } catch (err) {
          // gateway.yaml was refused: the policy goes back to what it was.
          if (creating) {
            if (existsSync(policyPath)) unlinkSync(policyPath);
            if (createdDir) rmSync(dir, { recursive: true, force: true });
          } else if (batch.changed) {
            writeAtomically(policyPath, policyBefore);
          }
          throw err;
        }
      } catch (err) {
        rollbackSecrets();
        if (err instanceof HttpError) throw err;
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw conflict(`${(err as Error).message}; nothing was saved`);
        throw unprocessable(`the server could not be saved, and nothing was changed: ${(err as Error).message}`);
      }
      forgetProbe(body.probeId);

      /* audit both writes, never with a value -- and only what was really written */
      const packIds = new Set((pack?.rules ?? []).map((r) => r.id));
      const rulesWritten = [...batch.rulesAdded, ...batch.rulesReplaced].filter((r) => packIds.has(r));
      const after = requireServer(options, id);
      const warnings: string[] = [];
      if (batch.changed || creating) {
        const w = auditTo(
          after,
          ctx.actor,
          auditEntry(
            "gateway.install.policy",
            `network rules and rules for "${upstream.name}" written to ${policyPath} via the console by ${ctx.actor}` +
              (batch.loosens.length > 0 ? `, confirmed as loosening: ${batch.loosens.join("; ")}` : ""),
            {
              upstream: upstream.name,
              egress_hosts: changes.flatMap((c) => (c.kind === "egress-allow" ? [c.host] : [])),
              rules: rulesWritten,
              rules_skipped: batch.rulesSkipped.map((r) => r.id),
              loosens: batch.loosens,
              created: creating
            }
          ),
          "the policy was written"
        );
        if (w) warnings.push(w);
      }
      const w = auditTo(
        after,
        ctx.actor,
        auditEntry("gateway.upstream.add", `connected server "${upstream.name}" added to ${after.entry.config_path} by ${ctx.actor}`, {
          upstream: redactUpstream(upstream),
          // The name a person knows it by, for Activity ("Added Files on this computer", UT6 N4).
          display_name: probe.draft.displayName,
          secrets_created: createdSecrets,
          secrets_replaced: [...replacedSecrets.keys()],
          loosens,
          created: creating,
          digest_after: newDigest
        }),
        `"${upstream.name}" was added`
      );
      if (w) warnings.push(w);

      /* what is running */
      const rows = liveRows(storeFor(after), after.component);
      const apply = applyStateFor({
        rows,
        running: gatewayRunning(options, id, after),
        upstreamsOnly: true,
        upstreamReload: after.gateway.config.upstream_reload,
        digest: newDigest
      });

      const summary: string[] = [];
      if (creating) {
        // "Your toolbox is ready" is the result screen's own line for this.
        summary.push("For now it only watches: everything runs and is written down. You choose whether to turn protection on in a later step, or under Protection settings.");
      }
      summary.push(probe.replacing ? `Saved the new settings for ${probe.draft.displayName}.` : `Added ${probe.draft.displayName} to your toolbox.`);
      if (replacedSecrets.size > 0) {
        summary.push(`Replaced ${replacedSecrets.size === 1 ? "the key" : `${replacedSecrets.size} keys`} in your locked keys (${[...replacedSecrets.keys()].join(", ")}). The old value is gone.`);
      }
      if (createdSecrets.length > 0) summary.push(`Saved ${createdSecrets.length === 1 ? "1 key" : `${createdSecrets.length} keys`} in the locked-keys file.`);
      // The same address can be both the server's own and one its setup names: said once.
      const allowedSaid = new Set<string>();
      for (const c of changes) {
        if (c.kind !== "egress-allow" || allowedSaid.has(c.host) || !batch.loosens.includes(`Your toolbox may connect to ${c.host}`)) continue;
        allowedSaid.add(c.host);
        summary.push(`Added ${c.host} to the allowed addresses.`);
      }
      if (pack && pack.rules.length > 0) summary.push(...packSummary(pack, probe.draft.displayName, batch, rulesWritten, policyPath ? null : server));
      if (pack && pack.skippedBounds.length > 0) summary.push(`No folder limit was written for ${pack.skippedBounds.join(", ")}, because no folder was chosen.`);
      // Whether it is on yet is the result screen's own title, so it is not repeated here.
      summary.push(...warnings);

      return {
        gatewayId: id,
        upstreamName: upstream.name,
        displayName: probe.draft.displayName,
        apply,
        digests: { gateway: newDigest, policy: policyDigest(after.policy) },
        created: creating,
        summary
      };
    }),

    route("GET", "/api/v1/servers/:id/live", (ctx): LiveResponse => {
      const server = requireServer(options, ctx.params["id"]!);
      const rows = liveRows(storeFor(server), server.component);
      let digest = "";
      try {
        digest = digestText(readFileSync(expandPath(server.entry.config_path), "utf8"));
      } catch {
        /* no file, nothing applied */
      }
      return {
        upstreams: mergeUpstreams(rows),
        processes: rows.map((r) => ({
          pid: r.pid,
          config_digest: r.config_digest,
          applied_at: r.applied_at,
          refusal: r.refusal,
          heartbeat_at: r.heartbeat_at
        })),
        applied: rows.some((r) => r.config_digest === digest),
        // The same judgement `status` and the tool list make, so the pages agree.
        running: storeFor(server).liveProcesses(server.component).length > 0
      };
    }),

    route("POST", "/api/v1/servers/:id/upstreams/:name/retry", (ctx) => {
      parseBody(z.object({}).strict(), ctx.body);
      const server = requireServer(options, ctx.params["id"]!);
      const name = ctx.params["name"]!;
      if (!server.gateway.config.upstreams.some((u) => u.name === name)) throw notFound(`there is no server called "${name}" in this toolbox`);
      if (liveRows(storeFor(server), server.component).length === 0) {
        throw unprocessable("This toolbox is not running right now, so there is nothing to retry. It tries every server when your AI app starts it.");
      }
      if (!requestRetry(storeFor(server), server.component, name)) {
        throw unprocessable("The running toolbox cannot take a retry request yet. Restart your AI app to try again.");
      }
      return respond(202, {});
    }),

    /* locked keys: names only, ever */

    route("GET", "/api/v1/secrets", (): SecretsResponse => {
      const store = secretStore();
      let list;
      try {
        list = store.list();
      } catch (err) {
        throw unprocessable((err as Error).message);
      }
      const usage = secretUsage(options);
      return { secrets: list.map((s) => ({ ...s, usedBy: usage.get(s.name) ?? [] })), path: store.path };
    }),

    route("POST", "/api/v1/secrets", (ctx) => {
      const body = parseBody(CreateSecretBody, ctx.body) as CreateSecretRequest;
      const store = secretStore();
      const taken = new Set(secretNames(store));
      if (body.name && taken.has(body.name)) throw conflict(`A locked key called "${body.name}" already exists. Choose another name, or change that key instead.`);
      const name = body.name ?? secretNameFrom(body.label, taken);
      const stamp = now();
      store.set(name, { kind: "value", value: body.value, label: body.label, created_at: stamp, updated_at: stamp });
      return { name };
    }),

    route("PUT", "/api/v1/secrets/:name", (ctx) => {
      const body = parseBody(PutSecretBody, ctx.body);
      const name = ctx.params["name"]!;
      const store = secretStore();
      let current: SecretEntry | undefined;
      try {
        current = store.get(name);
      } catch (err) {
        throw unprocessable((err as Error).message);
      }
      if (!current) throw notFound(`There is no locked key called "${name}".`);
      if (current.kind !== "value") {
        throw unprocessable(`"${name}" is a sign-in, not a typed key. To change it, sign in again from the server's page.`);
      }
      store.update(name, (fresh) =>
        fresh && fresh.kind === "value" ? { ...fresh, value: body.value, updated_at: now() } : fresh
      );
      return { name };
    }),

    route("DELETE", "/api/v1/secrets/:name", (ctx) => {
      const name = ctx.params["name"]!;
      const store = secretStore();
      const users = secretUsage(options).get(name) ?? [];
      if (users.length > 0) {
        throw new HttpError(
          409,
          "conflict",
          `"${name}" is still used by ${users.map((u) => `"${u.upstream}" in ${u.gatewayId}`).join(", ")}. ` +
            `Remove ${users.length === 1 ? "that server" : "those servers"} first, or give ${users.length === 1 ? "it" : "them"} another key.`,
          { usedBy: users }
        );
      }
      let deleted: boolean;
      try {
        deleted = store.delete(name);
      } catch (err) {
        throw unprocessable((err as Error).message);
      }
      if (!deleted) throw notFound(`There is no locked key called "${name}".`);
      return { deleted: name };
    }),

    /**
     * "Move to locked file": every literal env or header value in this
     * toolbox becomes a locked key and a `{ secret }` reference in its place.
     */
    route("POST", "/api/v1/servers/:id/gateway/secrets/move", (ctx): MoveSecretsResponse => {
      const id = ctx.params["id"]!;
      const body = parseBody(MoveBody, ctx.body);
      const server = requireServer(options, id);
      const file = readGatewayFile(expandPath(server.entry.config_path));
      if (body.expectedDigest !== file.digest) {
        throw conflict("This toolbox was changed since the page loaded it. Reload, then try again.");
      }
      const store = secretStore();
      const taken = new Set(secretNames(store));
      const doc = parseDocument(file.text);
      const moves: { upstream: string; key: string; secret: string; value: string; prefix?: string; index: number; field: "env" | "headers" }[] = [];
      file.config.upstreams.forEach((u, index) => {
        const field = u.transport === "http" ? "headers" : "env";
        const record = (u.transport === "http" ? u.headers : u.env) as Record<string, SecretValue>;
        for (const [key, value] of Object.entries(record)) {
          if (typeof value !== "string" || value.length === 0) continue;
          const bearer = field === "headers" && key.toLowerCase() === "authorization" ? /^(Bearer |Token |Basic )(.+)$/.exec(value) : null;
          const secret = secretNameFrom(`${u.name}_${key}`, taken);
          taken.add(secret);
          moves.push({
            upstream: u.name,
            key,
            secret,
            value: bearer ? bearer[2]! : value,
            ...(bearer ? { prefix: bearer[1]! } : {}),
            index,
            field
          });
        }
      });
      const stillIn = backupsHolding(server);
      if (moves.length === 0) return { moved: [], digest: file.digest, stillIn };

      for (const m of moves) {
        doc.setIn(["upstreams", m.index, m.field, m.key], doc.createNode({ secret: m.secret, ...(m.prefix ? { prefix: m.prefix } : {}) }));
      }
      const created: string[] = [];
      try {
        for (const m of moves) {
          const stamp = now();
          store.set(m.secret, { kind: "value", value: m.value, label: `${m.upstream}: ${m.key}`, created_at: stamp, updated_at: stamp });
          created.push(m.secret);
        }
        const result = commitGatewayText({
          file,
          text: doc.toString(),
          expectedDigest: body.expectedDigest,
          acknowledgedLoosens: false,
          intended: (before, after) => (onlyValuesBecameRefs(before, after) ? null : "moving keys would have changed something else too")
        });
        const warning = auditTo(
          server,
          ctx.actor,
          auditEntry("gateway.secrets.move", `${moves.length} value(s) in ${file.path} moved to the locked-keys file by ${ctx.actor}`, {
            moved: moves.map((m) => ({ upstream: m.upstream, key: m.key, secret: m.secret })),
            digest_before: result.previousDigest,
            digest_after: result.digest
          }),
          "the keys were moved"
        );
        if (warning) process.stderr.write(`[hmcp-web] ${warning}\n`);
        return { moved: moves.map((m) => ({ upstream: m.upstream, key: m.key, secret: m.secret })), digest: result.digest, stillIn };
      } catch (err) {
        for (const name of created) {
          try {
            store.delete(name);
          } catch {
            /* best effort */
          }
        }
        throw err;
      }
    })
  ];
}

/** True when the only change is literal env/header values turned into references. */
function onlyValuesBecameRefs(before: GatewayConfig, after: GatewayConfig): boolean {
  if (!sameExcept(before, after, ["upstreams"]) || before.upstreams.length !== after.upstreams.length) return false;
  return before.upstreams.every((b, i) => {
    const a = after.upstreams[i]!;
    if (a.transport !== b.transport || a.name !== b.name) return false;
    const field = b.transport === "http" ? "headers" : "env";
    const strip = (u: Upstream) => JSON.stringify({ ...u, [field]: undefined });
    if (strip(a) !== strip(b)) return false;
    const bv = (b as Record<string, unknown>)[field] as Record<string, SecretValue>;
    const av = (a as Record<string, unknown>)[field] as Record<string, SecretValue>;
    const keys = Object.keys(bv);
    if (keys.length !== Object.keys(av).length) return false;
    return keys.every((k) => JSON.stringify(av[k]) === JSON.stringify(bv[k]) || (typeof bv[k] === "string" && isSecretRef(av[k])));
  });
}

/**
 * Backups the console knows of that may still hold the old values: the
 * `.hmcp-backup` an adopt left beside each AI app's config, and any in the
 * toolbox's own folder.
 */
function backupsHolding(server: LoadedServer): string[] {
  const out = new Set<string>();
  try {
    for (const c of detectClients({})) {
      const backup = `${c.path}.hmcp-backup`;
      if (existsSync(backup)) out.add(backup);
    }
  } catch {
    /* the list is a courtesy */
  }
  try {
    for (const name of readdirSync(server.cwd)) if (name.includes(".hmcp-backup")) out.add(join(server.cwd, name));
  } catch {
    /* as above */
  }
  try {
    // A project's backups sit in its .hmcp/backups (the toolbox's own folder, or the one above it).
    for (const dir of [join(server.cwd, "backups"), join(server.cwd, "..", "backups")]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) if (name.endsWith(".hmcp-backup")) out.add(resolve(dir, name));
    }
  } catch {
    /* as above */
  }
  return [...out].sort();
}
