import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parse as parseYaml, parseDocument } from "yaml";
import { z } from "zod";
import {
  SecretStore,
  decide,
  expandPath,
  globMatch,
  parsePolicy,
  readRegistry,
  resolveEffect,
  writeAtomically,
  type Effect,
  type Policy,
  type RegistryEntry
} from "hmcp-core";
import {
  ClientConfigError,
  GITHUB_HOSTED_READONLY_URL,
  GITHUB_HOSTED_URL,
  claudeCodeSettingsPath,
  closeClaudeCodeGithub,
  confirmGithubDoor,
  githubChangeTools,
  githubDoors,
  githubHostedAccess,
  githubReadonlyHeader,
  isGithubUpstream,
  loadPacks,
  projectSettingsIgnored,
  reopenClaudeCodeGithub,
  type ProbeOutcome,
  type Upstream
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { HttpError, badRequest, conflict, notFound, route, unprocessable, type Route } from "../http.js";
import { applyPolicyChanges, commitGatewayText, readGatewayFile, sameExcept, type PolicyChange } from "../model/gateway-config.js";
import { packRulesFor, runProbe, scratchPolicy, withProbeSlot } from "../model/probe.js";
import { loadServer, scopedFor, storeFor, type LoadedServer } from "../model/server.js";
import { gatewayAudit, projectDirOf, record } from "./connect.js";
import { toolboxLabel } from "../model/toolbox-label.js";

/**
 * Making hmcp the only way an AI app changes GitHub.
 *
 * Three parts. The doors: every other way a change could reach GitHub from
 * this computer, which are only ever read here and reported without a
 * value. Claude Code's own block, which writes three deny rules into its
 * settings and can be undone. And the toolbox's GitHub server itself: one
 * switch from GitHub's read-only address to the one that can make changes,
 * which writes the GitHub pack's rules first so every change still waits for
 * the person, and a self-check that says whether it works.
 */

/** A probe of one server, overridable so a test needs no GitHub. */
export type GithubProbe = (spec: Upstream, server: LoadedServer) => Promise<ProbeOutcome>;

export interface GithubRouteDeps {
  readonly probe?: GithubProbe;
}

/** The same test "Test it" runs: this toolbox's policy with the server's address allowed, the real locked keys. */
const defaultProbe: GithubProbe = (spec, server) =>
  withProbeSlot(() => runProbe(spec, { policy: scratchPolicy(server.policy, spec, false), secrets: new SecretStore(), cwd: server.cwd }));

const ClaudeCodeBody = z
  .object({
    scope: z.enum(["user", "project"]),
    projectDir: z.string().min(1).optional(),
    close: z.boolean(),
    confirm: z.literal(true)
  })
  .strict();

const ConfirmBody = z.object({ door: z.string().min(1).max(64), done: z.boolean() }).strict();

const ChangesBody = z.object({ allow: z.boolean(), expectedDigest: z.string().min(1), confirm: z.literal(true) }).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw badRequest(
      "the request body is not valid",
      result.error.issues.map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }))
    );
  }
  return result.data;
}

/**
 * What a change to GitHub would actually meet in this toolbox, from
 * `decide()` over the GitHub pack's change tools -- so the card says "waits
 * for you" only when it does. Computed whether or not changes are switched
 * on yet: on the read-only address, it is what switching would lead to.
 */
export interface GithubChangeState {
  /**
   * waits: every change asks first. refused: every change is blocked.
   * partly-refused: some are. runs: some run unasked. observe: nothing is
   * enforced. unchecked: the server's tools aren't known yet. no-changes: it
   * lists none that change anything.
   */
  readonly kind: "waits" | "refused" | "partly-refused" | "runs" | "observe" | "unchecked" | "no-changes";
  /** The toolbox's stance (read-only / approve-writes / locked), for the words. */
  readonly posture: string;
  /** An active pre-approval covers one of the change tools. */
  readonly preApproved: boolean;
  /** The tools that run unasked or are refused, for "runs" and "partly-refused". */
  readonly tools?: readonly string[];
}

/** Each toolbox's GitHub servers, and which of GitHub's two hosted addresses each uses. */
export interface GithubServerView {
  readonly gatewayId: string;
  readonly gatewayLabel: string;
  readonly configPath: string;
  readonly upstream: string;
  /** "readonly" / "changes" for GitHub's hosted server, null for any other GitHub server. */
  readonly access: "readonly" | "changes" | null;
  /** The gateway.yaml digest, for the switch's lost-update check. */
  readonly digest: string;
  /** Null when the toolbox's policy can't be loaded. */
  readonly changes: GithubChangeState | null;
}

const exposedName = (server: LoadedServer, upstream: string, tool: string) =>
  server.gateway.config.namespace ? `${upstream}__${tool}` : tool;

/**
 * A stand-in tenant for grading. A toolbox that requires a tenant refuses
 * every call that names none, so `decide()` without one answers "deny" for
 * every tool and hides what the rules and the posture say. Rules carry no
 * tenant of their own, so one stand-in value reaches the same answer the
 * gateway gives every tenant it serves.
 */
const STAND_IN_TENANT = "hmcp-console-grading";

/** How a tool is decided under a policy, past its tenant check. */
function judge(policy: Policy, tool: string, effect: Effect | undefined): "allow" | "approve" | "deny" {
  return decide({ tool, effect, policy, argsUnknown: true, ...(policy.tenant ? { tenant: { expected: STAND_IN_TENANT } } : {}) }).kind;
}

/** One tool as the server really lists it. */
export interface KnownTool {
  /** The server's own name for it. */
  readonly name: string;
  /** As the AI app sees it, `<upstream>__<tool>`. */
  readonly exposedName: string;
  /** The gateway's own reading of it; undefined when nothing classified it. */
  readonly effect: Effect | undefined;
}

/**
 * The last tool list this console got from a toolbox's GitHub server: from
 * "Check it works", or from the switch. `tools: null` means "the address
 * changed and the list isn't known since". In memory only: after a restart,
 * the toolbox's own published list is the source.
 */
const lastListed = new Map<string, { at: number; tools: readonly KnownTool[] | null }>();
const listedKey = (gatewayId: string, upstream: string) => `${gatewayId}\0${upstream}`;

export function rememberListed(gatewayId: string, upstream: string, outcome: ProbeOutcome | null): void {
  lastListed.set(listedKey(gatewayId, upstream), {
    at: Date.now(),
    tools: outcome?.ok
      ? outcome.tools.map((t) => ({ name: t.name, exposedName: t.exposedName, effect: t.effect === "unknown" ? undefined : t.effect }))
      : null
  });
}

/** The approvals store, only when its file already exists: reading the doors must never create one. */
function existingStore(server: LoadedServer) {
  return existsSync(server.storePath) ? storeFor(server) : null;
}

/** The newest tool list known for one upstream: the console's own, or what the running toolbox published. */
function knownTools(server: LoadedServer, gatewayId: string, upstream: string): readonly KnownTool[] | null {
  const mine = lastListed.get(listedKey(gatewayId, upstream));
  let published: { at: number; tools: KnownTool[] } | null = null;
  try {
    const rows = (existingStore(server)?.inventory(server.component) ?? []).filter((r) => r.upstream === upstream);
    if (rows.length > 0) {
      const prefix = server.gateway.config.namespace ? `${upstream}__` : "";
      published = {
        at: Math.max(...rows.map((r) => r.discovered_at)),
        tools: rows.map((r) => ({
          name: r.tool.startsWith(prefix) ? r.tool.slice(prefix.length) : r.tool,
          exposedName: r.tool,
          effect: r.effect ?? undefined
        }))
      };
    }
  } catch {
    published = null;
  }
  if (mine && (!published || mine.at >= published.at)) return mine.tools;
  return published?.tools ?? null;
}

/**
 * What a change would meet, graded over the tools the server really lists:
 * every one that isn't a read is a change tool. With no list yet, it says
 * so ("unchecked") rather than guess from the pack's names, most of which
 * a given release of GitHub's server doesn't use.
 */
export function changeState(server: LoadedServer, gatewayId: string, upstream: string): GithubChangeState {
  const policy = server.policy;
  const posture = policy.defaults.mode;
  const known = knownTools(server, gatewayId, upstream);
  const changes = (known ?? []).filter((t) => (resolveEffect({ tool: t.exposedName, effect: t.effect, policy }) ?? null) !== "read");
  let preApproved = false;
  try {
    // The toolbox's own pre-approvals (the default tenant's).
    preApproved = (existingStore(server) ? scopedFor(server, "").listGrants({ activeOnly: true }) : []).some((g) =>
      changes.some((t) => globMatch(g.tool_match, t.exposedName))
    );
  } catch {
    preApproved = false;
  }
  if (policy.enforcement === "observe") return { kind: "observe", posture, preApproved };
  if (known === null) return { kind: "unchecked", posture, preApproved };
  if (changes.length === 0) return { kind: "no-changes", posture, preApproved };
  const kinds = changes.map((t) => ({ name: t.name, kind: judge(policy, t.exposedName, t.effect) }));
  const runs = kinds.filter((k) => k.kind === "allow").map((k) => k.name);
  const refused = kinds.filter((k) => k.kind === "deny").map((k) => k.name);
  if (runs.length > 0) return { kind: "runs", posture, preApproved, tools: runs };
  if (refused.length === kinds.length) return { kind: "refused", posture, preApproved };
  if (refused.length > 0) return { kind: "partly-refused", posture, preApproved, tools: refused };
  return { kind: "waits", posture, preApproved };
}

function githubServers(options: ApiOptions): GithubServerView[] {
  const out: GithubServerView[] = [];
  for (const entry of readRegistry(options.registryPath).servers) {
    if (entry.kind !== "gateway") continue;
    const configPath = expandPath(entry.config_path);
    try {
      const file = readGatewayFile(configPath);
      // Only a toolbox with a GitHub server is loaded at all.
      if (!file.config.upstreams.some(isGithubUpstream)) continue;
      let server: LoadedServer | null = null;
      try {
        server = loadServer(entry);
      } catch {
        server = null;
      }
      for (const u of file.config.upstreams) {
        if (!isGithubUpstream(u)) continue;
        out.push({
          gatewayId: entry.id,
          gatewayLabel: toolboxLabel(entry, file.config.name),
          configPath,
          upstream: u.name,
          access: githubHostedAccess(u),
          digest: file.digest,
          changes: server ? changeState(server, entry.id, u.name) : null
        });
      }
    } catch {
      // A toolbox that can't be read is shown as broken on its own card.
    }
  }
  return out;
}

/* ------------------------------------------------- the switch's loosening check */

const STRICT: Record<string, number> = { allow: 0, approve: 1, deny: 2 };

/**
 * The tools whose decision is less strict under `after` than under `before`
 * (deny → approve or allow, approve → allow). The same posture, enforcement
 * and tenant hold in both, since only rules are added, so any difference is
 * the rules'. A pack rule placed above a rule the person wrote would show
 * here, which is the case this exists for.
 */
export function loosenedTools(
  before: Policy,
  after: Policy,
  tools: readonly (string | { readonly name: string; readonly effect?: Effect | undefined })[]
): string[] {
  const out: string[] = [];
  for (const t of tools) {
    const { name, effect } = typeof t === "string" ? { name: t, effect: undefined } : t;
    const was = judge(before, name, effect);
    const now = judge(after, name, effect);
    if (STRICT[now]! < STRICT[was]!) out.push(name);
  }
  return [...new Set(out)];
}

function doorsView(options: ApiOptions, projectDir: string) {
  return {
    projectDir,
    doors: githubDoors({ home: homedir(), cwd: projectDir, env: process.env }),
    servers: githubServers(options)
  };
}

function entryById(options: ApiOptions, id: string): RegistryEntry {
  const found = readRegistry(options.registryPath).servers.find((s) => s.id === id);
  if (!found) throw notFound(`no registered server with id "${id}"`);
  return found;
}

function serverById(options: ApiOptions, id: string): LoadedServer {
  try {
    return loadServer(entryById(options, id));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unprocessable(`server "${id}" could not be loaded: ${(err as Error).message}`);
  }
}

/* ---------------------------------------------------------- the self-check */

export interface CheckLine {
  readonly ok: boolean;
  readonly text: string;
}

export const KEY_NOTE =
  "If GitHub refuses a change, your key needs Read and write on Contents, Issues and Pull requests. " +
  "You can change that at https://github.com/settings/personal-access-tokens.";

/** A probe's failure in words a person can act on. The message never holds a secret (see UpstreamProblem). */
function connectFailure(outcome: ProbeOutcome): string {
  const problem = outcome.problem;
  if (problem?.code === "auth-rejected") return "GitHub didn't accept the key. Replace the key in this server's settings and check again.";
  return `It didn't connect${problem?.message ? `: ${problem.message}` : "."}`;
}

/**
 * The first word of a tool's name is a verb that changes something. GitHub's
 * tools are named verb first (`star_repository`, `request_copilot_review`), so
 * only the first word is read: `get_pull_request` is a read.
 */
const CHANGE_VERBS = new Set(
  (
    "create update delete remove write push merge star unstar request assign unassign add edit set close reopen fork " +
    "dismiss submit approve lock unlock transfer rename archive unarchive enable disable run rerun cancel trigger upload " +
    "move resolve comment label mark publish revert post send invite accept reject"
  ).split(" ")
);
const firstWord = (name: string) => (name.split(/[_.-]|(?=[A-Z])/)[0] ?? "").toLowerCase();

/**
 * Whether the toolbox side works: the server connects, it offers tools that
 * make changes, and how every tool it lists is decided under the policy as it
 * is now. Green only when every tool that isn't a read waits for the person
 * (or is refused, which is said in so many words). Whether the key itself may
 * write can only be known from a call.
 */
export function checkLines(outcome: ProbeOutcome, upstream: Upstream, policy: Policy): CheckLine[] {
  if (!outcome.ok) return [{ ok: false, text: connectFailure(outcome) }];
  const lines: CheckLine[] = [{ ok: true, text: "The GitHub server connects." }];
  if (githubHostedAccess(upstream) === "readonly") {
    lines.push({ ok: false, text: "It can only look: it is set to GitHub's read-only access. Switch on “Let Claude change GitHub through hmcp” first." });
    return lines;
  }

  const ruleReads: string[] = [];
  const guessedReads: string[] = [];
  const misread: string[] = [];
  const waits: string[] = [];
  const refused: string[] = [];
  const runs: string[] = [];
  const unclassified: { name: string; kind: string }[] = [];
  for (const tool of outcome.tools) {
    const given = tool.effect === "unknown" ? undefined : tool.effect;
    const fromRule = resolveEffect({ tool: tool.exposedName, policy });
    const effect = fromRule ?? given ?? null;
    if (effect === "read") {
      if (CHANGE_VERBS.has(firstWord(tool.name))) misread.push(tool.name);
      else if (fromRule === "read") ruleReads.push(tool.name);
      else guessedReads.push(tool.name);
      continue;
    }
    const kind = judge(policy, tool.exposedName, given);
    if (effect === null) unclassified.push({ name: tool.name, kind });
    if (kind === "allow") runs.push(tool.name);
    else if (kind === "deny") refused.push(tool.name);
    else waits.push(tool.name);
  }

  const changes = [...waits, ...refused, ...runs];
  if (changes.length === 0 && misread.length === 0) {
    lines.push({ ok: false, text: "It offers no tools that make changes, so Claude can't change GitHub through hmcp." });
    return lines;
  }
  if (changes.length > 0) {
    lines.push({
      ok: true,
      text: `It offers ${changes.length} tool${changes.length === 1 ? "" : "s"} that make changes, such as ${changes.slice(0, 3).join(", ")}.`
    });
  }
  if (policy.enforcement === "observe") {
    lines.push({ ok: false, text: "Your toolbox is only watching, so changes would run without asking you. Turn protection on in its settings." });
  }
  if (runs.length > 0) {
    lines.push({ ok: false, text: `These run without asking you: ${runs.join(", ")}. Change them to “Ask me first” on the Tools page.` });
  }
  if (misread.length > 0) {
    lines.push({
      ok: false,
      text: `These are treated as only looking, but the name says it changes something: ${misread.join(", ")}. Set them to “Ask me first” on the Tools page.`
    });
  }
  if (unclassified.length > 0) {
    const how = (k: string) => (k === "allow" ? "runs without asking" : k === "deny" ? "is refused" : "asks you first");
    lines.push({
      ok: unclassified.every((u) => u.kind !== "allow"),
      text: `These aren't classified, so your toolbox's settings decide them: ${unclassified.map((u) => `${u.name} (${how(u.kind)})`).join(", ")}.`
    });
  }
  if (refused.length > 0) {
    lines.push({ ok: true, text: `These changes are refused under your toolbox's settings, so Claude can't make them: ${refused.join(", ")}.` });
  }
  if (guessedReads.length > 0) {
    lines.push({
      ok: true,
      text: `Treated as only looking because of the name or the server's own label, so they run without asking: ${guessedReads.join(", ")}.`
    });
  }
  if (waits.length > 0 && runs.length === 0 && misread.length === 0 && policy.enforcement !== "observe") {
    lines.push({ ok: true, text: refused.length > 0 ? "Every other change waits for you to say yes before it runs." : "Each change waits for you to say yes before it runs." });
  }
  return lines;
}

/* ------------------------------------------------------------------ routes */

export function githubRoutes(options: ApiOptions, deps: GithubRouteDeps = {}): Route[] {
  const probe = deps.probe ?? defaultProbe;

  return [
    route("GET", "/api/v1/github-doors", (ctx) => doorsView(options, projectDirOf(ctx.query.get("projectDir")))),

    /** Blocks (or unblocks) gh, git push and GitHub's API in Claude Code's own settings. */
    route("POST", "/api/v1/github-doors/claude-code", (ctx) => {
      const body = parse(ClaudeCodeBody, ctx.body);
      const projectDir = projectDirOf(body.projectDir);
      const home = homedir();
      const settingsPath = claudeCodeSettingsPath(body.scope, { home, cwd: projectDir });
      let changed: string[];
      try {
        changed = body.close
          ? closeClaudeCodeGithub({ settingsPath, home }).added
          : reopenClaudeCodeGithub({ settingsPath, home }).removed;
      } catch (err) {
        if (err instanceof ClientConfigError) throw unprocessable(err.message);
        throw err;
      }

      /*
       * Recorded in the activity log of each toolbox with a GitHub server:
       * that is where someone looks for why its changes stopped (or started)
       * reaching GitHub another way. Rule names only.
       */
      let warning: string | null = null;
      if (changed.length > 0) {
        const servers = githubServers(options);
        const configs = [...new Set(servers.map((s) => s.configPath))];
        if (configs.length === 0) warning = "no toolbox has a GitHub server, so this wasn't written to an activity log";
        for (const configPath of configs) {
          warning ??= record(gatewayAudit(configPath, ctx.actor), {
            tool: "(github)",
            effect: null,
            decision: "allow",
            rule_id: body.close ? "github.claude-code.block" : "github.claude-code.unblock",
            reason:
              `GitHub ${body.close ? "blocked" : "unblocked"} in Claude Code's terminal via the console by ${ctx.actor}: ` +
              `${changed.join(", ")} ${body.close ? "added to" : "removed from"} permissions.deny in ${settingsPath}`,
            outcome: "completed",
            args_redacted: { scope: body.scope, settings_file: settingsPath, rules: changed }
          });
        }
      }
      /*
       * The project file is Claude Code's "local" one, meant to stay out of
       * git. When the project's .gitignore doesn't say so, it is reported,
       * not fixed: .gitignore is the project's file, not ours to edit.
       */
      const projectNote =
        body.scope === "project" && projectSettingsIgnored(projectDir) === false
          ? `${settingsPath} isn't kept out of git in this project, so the block could be committed and shared with everyone who uses it. ` +
            `Add .claude/settings.local.json to the project's .gitignore if that isn't what you want.`
          : null;
      return { ...doorsView(options, projectDir), settingsPath, changed, warning, projectNote };
    }),

    /** "I've done this", for the two doors only a person can close. Names and yes/no only. */
    route("POST", "/api/v1/github-doors/confirm", (ctx) => {
      const body = parse(ConfirmBody, ctx.body);
      try {
        confirmGithubDoor({ home: homedir(), door: body.door, done: body.done });
      } catch (err) {
        if (err instanceof ClientConfigError) throw unprocessable(err.message);
        throw err;
      }
      return doorsView(options, projectDirOf(null));
    }),

    /**
     * Switches a toolbox's GitHub server between GitHub's read-only address
     * and the one that can make changes.
     *
     * Turning changes on writes the GitHub pack's rules to the policy first,
     * so every change waits for the person even where the posture would let
     * it run; then gateway.yaml, through the same lost-update check as any
     * console edit. A pack rule never loosens the posture or overrides a rule
     * the person wrote, and if the batch would loosen anything at all it is
     * refused with nothing written. Turning changes off puts the read-only
     * address back and leaves the rules, which then match nothing.
     */
    route("POST", "/api/v1/servers/:id/github/:name/changes", async (ctx) => {
      const id = ctx.params["id"]!;
      const name = ctx.params["name"]!;
      const body = parse(ChangesBody, ctx.body);
      const server = serverById(options, id);
      const configPath = expandPath(entryById(options, id).config_path);
      const stale = () =>
        conflict("gateway.yaml changed since it was read. Reload it and try again, so nothing written in the meantime is overwritten.");
      if (readGatewayFile(configPath).digest !== body.expectedDigest) throw stale();

      const current = server.gateway.config.upstreams.find((u) => u.name === name);
      if (!current) throw notFound(`no connected server called "${name}"`);
      if (body.allow && githubReadonlyHeader(current)) {
        throw unprocessable(
          `"${name}" asks GitHub for read-only access with the X-MCP-Readonly header, so changing its address wouldn't let it make changes. ` +
            `Remove that header in the server's settings instead. Nothing was changed.`
        );
      }
      const access = githubHostedAccess(current);
      if (access === null) {
        throw unprocessable(
          `"${name}" doesn't use GitHub's hosted address (api.githubcopilot.com/mcp), so it can't be switched here. Change it in the server's settings instead.`
        );
      }
      const want = body.allow ? "changes" : "readonly";
      if (access === want) return { changed: false, rulesWritten: [], note: null, warning: null, servers: githubServers(options) };
      const nextUrl = body.allow ? GITHUB_HOSTED_URL : GITHUB_HOSTED_READONLY_URL;
      const next = { ...current, url: nextUrl } as Upstream;

      /* the pack's rules, for the tools the server offers at its new address */
      let policyBefore: string | null = null;
      let policyAfter: string | null = null;
      let rulesWritten: string[] = [];
      let note: string | null = null;
      let listed: ProbeOutcome | null = null;
      if (body.allow) {
        if (server.policyFile === null || !server.gateway.config.policy_writes) {
          throw unprocessable(
            "This toolbox's rules can't be changed from the console " +
              (server.policyFile === null ? "(they are written inside its gateway.yaml)" : "(it has policy_writes: false)") +
              ", so changes weren't switched on: they might run without asking you. Nothing was changed."
          );
        }
        /*
         * Read before the server is asked for its tools, which can take a
         * while: an edit to policy.yaml made meanwhile is then caught by the
         * check just before writing, as gateway.yaml's is.
         */
        policyBefore = readFileSync(server.policyFile, "utf8");
        const outcome = await probe(next, server);
        listed = outcome;
        /*
         * Without a list from GitHub, only the pack's rules for changes are
         * written: each only makes a tool ask first, so one that matches
         * nothing does no harm. A read is never allowed on a guess.
         */
        const toolNames = outcome.ok ? outcome.tools.map((t) => t.name) : githubChangeTools();
        if (!outcome.ok) note = "GitHub couldn't be reached to list its tools, so only the rules that make changes ask first were written. Use “Check it works” once it connects.";
        const pack = await packRulesFor({
          packId: "github",
          upstreamName: name,
          namespace: server.gateway.config.namespace,
          toolNames,
          within: undefined
        });
        const beforePolicy = parsePolicy(parseYaml(policyBefore) ?? { version: 1 }, server.policyFile);
        /*
         * A rule the person wrote keeps deciding every tool it matches. Core
         * puts a new rule above the first rule whose pattern matches its tool,
         * so it takes effect; for a pattern the person wrote (`github__*`)
         * that would put the pack's "allow" for a read in front of their
         * "ask" or "block". So a pack rule is written only for a tool no rule
         * of theirs matches -- which is the same as adding it after theirs,
         * since the first matching rule wins.
         */
        const own = beforePolicy.rules.filter((r) => !r.id.startsWith("pack-"));
        const rules = (pack?.rules ?? [])
          .filter((r) => outcome.ok || r.decision !== "allow")
          .filter((r) => !own.some((o) => globMatch(o.match, r.match)));
        const batch = applyPolicyChanges(
          policyBefore,
          rules.map((rule): PolicyChange => ({ kind: "rule", rule: { ...rule } as Record<string, unknown> & { id: string; match: string; decision: string } })),
          server.policyFile
        );
        if (batch.loosens.length > 0) {
          throw unprocessable(`Switching changes on would let more through than asked (${batch.loosens.join("; ")}), so nothing was changed.`);
        }
        /*
         * And the hard check, whatever the rules above did: every tool the
         * server listed and every tool the pack names is decided under the
         * old policy and the new one. Any that would be less strict refuses
         * the whole switch.
         */
        if (batch.changed) {
          const afterPolicy = parsePolicy(parseYaml(batch.text) ?? { version: 1 }, server.policyFile);
          const listed = outcome.ok
            ? outcome.tools.map((t) => ({ name: t.exposedName, effect: t.effect === "unknown" ? undefined : t.effect }))
            : [];
          // A listed tool is judged with the gateway's own reading of it; a pack name the server didn't list, as unclassified.
          const seen = new Set(listed.map((t) => t.name));
          const named = Object.keys(loadPacks().find((p) => p.name === "github")?.tools ?? {})
            .map((t) => exposedName(server, name, t))
            .filter((t) => !seen.has(t));
          const looser = loosenedTools(beforePolicy, afterPolicy, [...listed, ...named]);
          if (looser.length > 0) {
            throw unprocessable(
              `Switching changes on would let these run with less asking than now: ${looser.join(", ")}. Nothing was changed. ` +
                `Check your own rules for GitHub on the Protection page, then try again.`
            );
          }
          policyAfter = batch.text;
        }
        rulesWritten = [...batch.rulesAdded, ...batch.rulesReplaced];
      }

      /* gateway.yaml, read again: the test above can take a while, and an edit made meanwhile wins */
      const file = readGatewayFile(configPath);
      if (file.digest !== body.expectedDigest) throw stale();
      const doc = parseDocument(file.text);
      const seq = doc.get("upstreams", true) as { items?: { get?: (k: string) => unknown }[] } | undefined;
      const index = (seq?.items ?? []).findIndex((item) => item.get?.("name") === name);
      if (index < 0) throw notFound(`no connected server called "${name}"`);
      doc.setIn(["upstreams", index, "url"], nextUrl);

      if (policyAfter !== null) {
        // policy.yaml too may have been edited while the tools were listed; that edit wins.
        if (readFileSync(server.policyFile!, "utf8") !== policyBefore) {
          throw conflict("policy.yaml changed while GitHub's tools were being listed. Nothing was changed; try again.");
        }
        writeAtomically(server.policyFile!, policyAfter);
      }
      let result;
      try {
        result = commitGatewayText({
          file,
          text: doc.toString(),
          expectedDigest: body.expectedDigest,
          acknowledgedLoosens: false,
          intended: (before, after) =>
            sameExcept(before, after, ["upstreams"]) &&
            after.upstreams.length === before.upstreams.length &&
            before.upstreams.every((u, i) =>
              JSON.stringify(u.name === name ? { ...u, url: nextUrl } : u) === JSON.stringify(after.upstreams[i])
            )
              ? null
              : `switching "${name}" would have changed something else too`
        });
      } catch (err) {
        if (policyAfter !== null) {
          /*
           * Put the policy back only if it is still exactly what was written
           * here. Someone else's edit since then is theirs: it is left, and
           * said, rather than overwritten by an undo.
           */
          let now: string | null = null;
          try {
            now = readFileSync(server.policyFile!, "utf8");
          } catch {
            now = null;
          }
          if (now !== policyAfter) {
            throw conflict(
              `gateway.yaml couldn't be saved (${(err as Error).message}), and policy.yaml was changed by someone else after hmcp wrote ` +
                `its GitHub rules, so it was left as it is. Look for the rules starting "pack-github-" in it.`
            );
          }
          writeAtomically(server.policyFile!, policyBefore!);
        }
        throw err;
      }

      const warning = record(gatewayAudit(configPath, ctx.actor), {
        tool: "(github)",
        effect: null,
        decision: "allow",
        rule_id: body.allow ? "github.changes.on" : "github.changes.off",
        reason:
          `"${name}" switched to GitHub's ${body.allow ? "address that can make changes" : "read-only address"} via the console by ${ctx.actor}` +
          (rulesWritten.length > 0 ? `; ${rulesWritten.length} ready-made rule(s) written so changes ask first` : ""),
        outcome: "completed",
        args_redacted: {
          upstream: name,
          access: want,
          rules_written: rulesWritten,
          digest_before: result.previousDigest,
          digest_after: result.digest
        }
      });
      // The address changed: the list just taken is the one to grade, or none is known.
      rememberListed(id, name, listed);
      return { changed: true, rulesWritten, note, warning, servers: githubServers(options) };
    }),

    /** "Check it works": connects the server once, lists its tools, and grades each change tool under the policy as it is now. */
    route("POST", "/api/v1/servers/:id/github/:name/check", async (ctx) => {
      const id = ctx.params["id"]!;
      const name = ctx.params["name"]!;
      const server = serverById(options, id);
      const upstream = server.gateway.config.upstreams.find((u) => u.name === name);
      if (!upstream) throw notFound(`no connected server called "${name}"`);
      if (!isGithubUpstream(upstream)) throw unprocessable(`"${name}" isn't a GitHub server.`);
      const outcome = await probe(upstream, server);
      // The card grades what this list really holds from now on.
      rememberListed(id, name, outcome);
      return { lines: checkLines(outcome, upstream, server.policy), note: KEY_NOTE };
    })
  ];
}
