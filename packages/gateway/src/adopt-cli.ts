import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  defaultRegistryPath,
  defaultSecretsPath,
  SECRET_VALUE_PATTERNS,
  SecretStore,
  readRegistry,
  writeRegistry,
  type Effect,
  type Posture,
  type RegistryEntry
} from "hmcp-core";
import { toText, type ScanResult } from "hmcp-scanner";
import { loadGatewayConfig } from "./config.js";
import { Gateway } from "./gateway.js";
import {
  backupPath,
  clientEditProblem,
  ClientConfigError,
  codexHomeNote,
  isRemote,
  parseServers,
  readBackup,
  readClientConfig,
  resolveScope,
  scopeTargets,
  tidyProjectBackups,
  wholeFileBackupPath,
  writeBackup,
  writeClientConfig,
  restoreClientConfig,
  sameJson,
  writeWholeFileBackup,
  type AdoptBackup,
  type ClaudeServer,
  type ClientConfigFile,
  type Scope,
  type ScopeTarget
} from "./client-config.js";
import { planAdoption, type AdoptionPlan, type SkippedServer } from "./adopt-plan.js";
import { emitClientEntry, emitGatewayYaml, emitPolicyYaml, type ProbedTool } from "./adopt-emit.js";
import { applyPack, packFor, type AppliedPack } from "./packs.js";
import { VERSION } from "./version.js";
import { stableNodePath } from "./connect-client.js";
import { addAllowRule, allowRuleFor, clientSettingsPath, readClientSettings, removeAllowRule } from "./client-allow.js";
import { CLIENT_TOOL_NAME_LIMIT, clientToolName, toolNameBudget } from "./toolname.js";

/**
 * Putting the gateway in front of the MCP servers a client already has.
 *
 * The gateway has always been able to do this; what it could not do was be
 * installed. Doing it by hand means writing an upstream block per server with
 * its exact command and environment, writing a policy, editing the client's
 * own config to point at the gateway instead, and adding a row to the registry
 * so the console can see it. Four files, and every one of them a chance to
 * produce something that looks protected and is not.
 *
 * So the shape of this command is: say what it would do, then do it on
 * `--apply`, and keep enough to undo it. The report is the important half. A
 * gateway that refuses a tool the agent needed is a bad afternoon; a gateway
 * that silently stopped passing a tool on, and nobody noticed, is the failure
 * worth designing against.
 *
 * Factored out of `cli.ts` with an injected `write` so tests call it rather
 * than shelling out, as `exposure-cli.ts` does.
 */

export class AdoptCommandError extends Error {}

export interface AdoptCommandOptions {
  readonly scope?: Scope | undefined;
  readonly cwd?: string | undefined;
  readonly home?: string | undefined;
  /** Write the files and edit the client config. Off by default. */
  readonly apply?: boolean | undefined;
  /** The gateway's `name`, which becomes the audit component. */
  readonly name?: string | undefined;
  /** What the gateway's entry is called in the client config. */
  readonly entryName?: string | undefined;
  readonly posture?: Posture | undefined;
  /**
   * Leave out the ready-made classification for a recognised server. The
   * packs only ever name tools the server actually advertised, but someone
   * who wants to classify their own surface from nothing should be able to.
   */
  readonly noPacks?: boolean | undefined;
  /**
   * Which mode the gateway starts in. Left unset, `adopt` asks when it is
   * applying and there is someone to ask, and otherwise starts in observe.
   */
  readonly mode?: "observe" | "enforce" | undefined;
  /** What a tool nothing classified gets under enforcement. Defaults to `approve`. */
  readonly onUnclassified?: "deny" | "approve" | undefined;
  /** Asks the operator a question. Supplied by the CLI when attached to a terminal. */
  readonly ask?: ((question: string) => Promise<string>) | undefined;
  /**
   * Add an allow rule for the gateway's tools to the client's own settings, so
   * a call is not asked about twice. Left unset, `adopt` offers when it is
   * applying, enforcing, and there is someone to ask; otherwise it prints the
   * rule and leaves the client's settings alone.
   */
  readonly clientAllow?: boolean | undefined;
  readonly copyEnv?: boolean | undefined;
  readonly allowLocalHttp?: boolean | undefined;
  readonly strictEgress?: boolean | undefined;
  /** `--name <original>=<upstream>` pairs. */
  readonly names?: readonly string[] | undefined;
  /**
   * The same renames as a map, for a caller that is not parsing a command
   * line. Takes precedence over `names`, and is never split on `=`, so an
   * original name containing one is renamed rather than misread.
   */
  readonly rename?: Readonly<Record<string, string>> | undefined;
  /** Point the client at this build on disk instead of at a published version. */
  readonly local?: boolean | undefined;
  /** The published version to pin in the client entry. */
  readonly pinVersion?: string | undefined;
  /** Write a relative `-c` path, for a config meant to be committed and shared. */
  readonly relativeConfig?: boolean | undefined;
  readonly register?: boolean | undefined;
  readonly id?: string | undefined;
  readonly registry?: string | undefined;
  /** Where the generated files go, overriding the per-scope default. */
  readonly outDir?: string | undefined;
  readonly write?: ((line: string) => void) | undefined;
}

export interface RevertCommandOptions {
  readonly scope?: Scope | undefined;
  readonly cwd?: string | undefined;
  readonly home?: string | undefined;
  /** Also delete the generated gateway.yaml and policy.yaml. */
  readonly purge?: boolean | undefined;
  readonly registry?: string | undefined;
  readonly write?: ((line: string) => void) | undefined;
}

const DEFAULT_ENTRY_NAME = "hmcp";
const DEFAULT_GATEWAY_NAME = "claude-code";

function out(options: { readonly write?: ((line: string) => void) | undefined }): (line: string) => void {
  return options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
}

/** The toolbox's default name for the app it is made for. */
function defaultNameFor(scope: Scope): string {
  if (scope === "project" || scope === "local" || scope === "user") return DEFAULT_GATEWAY_NAME;
  // "cursor-project" and "cursor-user" are both "cursor"; "copilot-cli" stays as it is.
  return scope.replace(/-(project|user)$/, "");
}

/** Scopes that belong to the person rather than to one project folder. */
const USER_WIDE = new Set<string>([
  "user",
  "claude-desktop",
  "cursor-user",
  "vscode-user",
  "windsurf",
  "copilot-cli",
  "antigravity",
  "devin",
  "junie",
  "codex"
]);

/** Where the generated pair lives for this scope. */
function generatedDir(target: ScopeTarget, options: AdoptCommandOptions): string {
  if (options.outDir) return resolve(options.outDir);
  const cwd = resolve(options.cwd ?? process.cwd());
  // A relative `policy:` resolves against the config's own directory, so a
  // directory holding both is self-contained and can be moved as a unit.
  if (target.scope === "user") return join(dirname(target.path), ".hmcp", "claude-code");
  /*
   * An app's all-projects settings get a folder of their own under ~/.hmcp,
   * not `<wherever the console runs>/.hmcp`: from the home folder that was
   * ~/.hmcp itself, beside the console's own files.
   */
  if (USER_WIDE.has(target.scope)) return join(options.home ?? homedir(), ".hmcp", options.name ?? defaultNameFor(target.scope));
  /*
   * A project's first toolbox is `<project>/.hmcp`. A second app connected
   * for the same folder gets a folder of its own beside it, instead of
   * replacing the toolbox the first app is still using (UT5): VS Code's
   * servers vanished when Claude Code was connected for the same project.
   */
  const shared = join(cwd, ".hmcp");
  if (!toolboxInUse(join(shared, "gateway.yaml"), target, options)) return shared;
  const name = options.name ?? defaultNameFor(target.scope);
  for (const candidate of [name, `${name}-${target.scope}`]) {
    const dir = join(shared, candidate);
    if (!toolboxInUse(join(dir, "gateway.yaml"), target, options)) return dir;
  }
  return join(shared, `${name}-${target.scope}-${Date.now().toString(36)}`);
}

function readBackupQuietly(target: ScopeTarget): AdoptBackup | undefined {
  try {
    return readBackup(target);
  } catch {
    return undefined;
  }
}

/**
 * Whether another app is connected to the toolbox at `configPath`: an entry of
 * ours in any other app's settings runs it with `-c <configPath>`, or the
 * console has it registered for another app. An undo's "files kept" leftover
 * is neither, and may be replaced; a toolbox in use never is.
 */
function toolboxInUse(configPath: string, target: ScopeTarget, options: AdoptCommandOptions): boolean {
  if (!existsSync(configPath)) return false;
  const scopeOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.home !== undefined ? { home: options.home } : {})
  };
  const base = resolve(options.cwd ?? process.cwd());
  for (const other of scopeTargets(scopeOptions)) {
    if (other.scope === target.scope) continue;
    let servers: Record<string, unknown>;
    try {
      servers = readClientConfig(other.scope, scopeOptions).servers;
    } catch {
      continue;
    }
    for (const entry of Object.values(servers)) {
      const args = (entry as { args?: unknown } | null)?.args;
      if (!Array.isArray(args)) continue;
      const at = args.indexOf("-c");
      const value = at >= 0 ? args[at + 1] : undefined;
      if (typeof value === "string" && resolve(dirname(other.path), value) === configPath) return true;
      if (typeof value === "string" && resolve(base, value) === configPath) return true;
    }
  }
  if (options.register === false) return false;
  try {
    const registry = readRegistry(options.registry ?? defaultRegistryPath());
    const own = readBackupQuietly(target)?.registry_id;
    return registry.servers.some((e) => e.config_path === configPath && e.id !== own);
  } catch {
    return false;
  }
}

function parseNameOverrides(pairs: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at <= 0 || at === pair.length - 1) {
      throw new AdoptCommandError(`--name expects <original>=<upstream>, not ${JSON.stringify(pair)}`);
    }
    map.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return map;
}

/** This build's own `cli.js`, for the `--local` entry. */
function localCliPath(): string {
  return fileURLToPath(new URL("./cli.js", import.meta.url));
}

/**
 * Whether this code is running from a source checkout rather than from an
 * installed package. An installed copy always has `node_modules` on its path,
 * including the one npx unpacks into its cache; a checkout's own files do not.
 */
function runningFromCheckout(): boolean {
  return !localCliPath().split(/[\\/]/).includes("node_modules");
}

/**
 * What the client is told to run.
 *
 * `--local` and `--pin` each say so outright. With neither, the answer
 * follows where this command itself came from: an installed package pins its
 * own version, so the client runs what the operator just ran; a checkout
 * points at itself, because the alternative is an entry naming a package on
 * the registry that is not this build -- and, before a release exists, is not
 * there at all, so the client's gateway entry would simply fail to start.
 */
export function clientCommand(options: Pick<AdoptCommandOptions, "local" | "pinVersion">): { command: string; args: string[]; local: boolean } {
  const local = options.local ?? (options.pinVersion === undefined && runningFromCheckout());
  /*
   * The stable spelling of this node (`/opt/homebrew/bin/node`), not the
   * versioned Cellar folder it resolves to, which the next `brew upgrade node`
   * deletes -- and with it the app's toolbox. The console's connect does the
   * same.
   */
  if (local) return { command: stableNodePath(), args: [localCliPath()], local };
  return { command: "npx", args: ["-y", `hmcp-gateway@${options.pinVersion ?? VERSION}`], local };
}

/**
 * Whether this client entry is a gateway of ours.
 *
 * By name and by what it runs, because the two can disagree: a user may rename
 * the entry, and a stale entry from an older adoption may not use the name
 * this run would pick.
 */
function isOurGateway(name: string, server: ClaudeServer, entryName: string): boolean {
  if (name === entryName) return true;
  if (isRemote(server)) return false;
  // Either slash: a Windows path names the same file with backslashes.
  return [server.command, ...server.args].some((w) => w.includes("hmcp-gateway") || /gateway[\\/]dist[\\/]cli\.js$/.test(w));
}

/** The `-c` path an existing gateway entry was pointed at. */
function configPathOf(server: ClaudeServer): string | undefined {
  if (isRemote(server)) return undefined;
  const at = server.args.indexOf("-c");
  const value = at >= 0 ? server.args[at + 1] : undefined;
  return value === undefined ? undefined : resolve(value);
}

const REGISTRY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * An id legal for a registry row.
 *
 * Deliberately not the upstream-name normalizer: a registry id may contain
 * dashes and an upstream name may not, and sharing one function would quietly
 * hold both to the stricter rule.
 */
function registryId(label: string, taken: ReadonlySet<string>): string {
  let base = label
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!REGISTRY_ID.test(base)) base = `gateway-${base}`.slice(0, 64);
  if (!REGISTRY_ID.test(base)) base = "gateway";
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

interface Probe {
  readonly tools: readonly ProbedTool[];
  readonly withheld: readonly { readonly localName: string; readonly upstream: string; readonly reason: string }[];
  readonly scanText: string;
  readonly scan: ScanResult;
}

/**
 * Starts every upstream once to ask what it offers, then throws it away.
 *
 * This is the only part of a dry run that is not free: it spawns each stdio
 * server as a child process and dials each HTTP one. It also builds the audit
 * log and approvals store, because a `Gateway` does that in its constructor,
 * and a tool withheld for its name is audited during connect. Those records
 * are genuinely this gateway's and are left where they belong rather than
 * redirected somewhere temporary.
 *
 * `announceServing()` is deliberately not called. It publishes an inventory
 * and claims a live pid, and a command that is about to exit must not leave a
 * console believing a gateway is running.
 */
async function probe(configPath: string): Promise<Probe> {
  const { config, policy: loaded } = loadGatewayConfig(configPath);
  /*
   * The look adopt takes keeps nothing. It used the real approvals store, so
   * it pinned every tool as classified *before* the ready-made rules were
   * written, and the first real run then saw "effect changed" on each tool a
   * pack classifies: `status` reported tools changed since pinned on a
   * brand-new install, while `pin list` (asking the running gateway) said
   * nothing had. Its store and log live in the scratch folder, which is
   * removed afterwards, and the gateway itself pins on its first real start.
   */
  const scratch = dirname(configPath);
  const policy = {
    ...loaded,
    approvals: { ...loaded.approvals, store_path: join(scratch, "probe-approvals.sqlite") },
    audit: { ...loaded.audit, path: join(scratch, "probe-audit.jsonl") }
  };
  const gateway = new Gateway({ config, policy, cwd: scratch });
  try {
    await gateway.connectUpstreams();
    const tools = gateway.inventory().map(
      (entry): ProbedTool => ({
        localName: entry.localName,
        upstream: entry.upstream.spec.name,
        effect: entry.effect ?? null,
        effectSource: entry.effectSource,
        hidden: entry.hidden,
        injection: entry.injection
      })
    );
    const scan = gateway.scanUpstreams();
    return {
      tools,
      withheld: gateway.withheld(),
      scanText: toText(scan, "upstream MCP servers"),
      scan
    };
  } finally {
    await gateway.close().catch(() => undefined);
  }
}

function describePlan(plan: AdoptionPlan, write: (line: string) => void, scope?: string): void {
  if (plan.malformed.length > 0) {
    write("");
    write("Entries that did not parse, and were left alone:");
    for (const bad of plan.malformed) write(`  ${bad.name}: ${bad.message}`);
  }

  write("");
  write(`Will wrap ${plan.upstreams.length} server(s):`);
  for (const planned of plan.upstreams) {
    const renamed = planned.originalName === planned.upstream.name ? "" : `  (was "${planned.originalName}")`;
    const how =
      planned.upstream.transport === "stdio"
        ? `stdio: ${planned.upstream.command} ${planned.upstream.args.join(" ")}`.trimEnd()
        : `http: ${planned.upstream.url}`;
    write(`  ${planned.upstream.name}${renamed}`);
    write(`    ${how}`);
    for (const warning of planned.warnings) write(`    note: ${warning}`);
  }

  if (plan.skipped.length > 0) {
    write("");
    write(`Will NOT wrap ${plan.skipped.length} server(s). These stay configured directly in the client:`);
    for (const skip of plan.skipped) {
      write(`  ${skip.name}`);
      write(`    why: ${skip.reason}`);
      write(`    fix: ${skip.remedy}`);
    }
  }

  if (Object.keys(plan.gatewayEnv).length > 0) {
    write("");
    write("Environment moved onto the toolbox's own entry in your app, and passed on by name:");
    for (const key of Object.keys(plan.gatewayEnv).sort()) write(`  ${key}`);
    if (scope !== undefined && !USER_WIDE.has(scope) && scope !== "local") {
      write("  (in a project, whose settings file is often committed, a key among them goes into your locked keys instead)");
    } else {
      write("  (the values stay in the client config they were already in; gateway.yaml holds none)");
    }
  }

  if (plan.secretsOnDisk) {
    write("");
    write("--copy-env: a literal credential will be written into gateway.yaml. Do not commit it.");
  }

  if (plan.egressNeedsLocalHttp) {
    write("");
    write("--allow-local-http: egress.block_private_ips, allow_ip_literals and allow_http are");
    write("set to permit loopback. That applies to every HTTP upstream of this gateway, not");
    write("only the one that needed it.");
  }
}

/** The choices that decide what the report says will happen to each tool. */
interface Starting {
  readonly posture: Posture;
  readonly mode: "observe" | "enforce";
  readonly onUnclassified: "deny" | "approve";
  /** What the gateway's entry is called in the client. */
  readonly entryName: string;
}

/** What to do about the client's own permission to call the gateway's tools. */
interface ClientAllow {
  readonly path: string;
  readonly rule: string;
  /** Add it. False means leave the client's settings alone and say how. */
  readonly add: boolean;
}

const WHY_ALLOW =
  "Without it you are asked twice about one call: the client asks whether it may call the gateway's tool, " +
  "and then the gateway holds the call for approval. The gateway already decides every call to these " +
  "tools, so the client's question adds a prompt and no protection.";

/**
 * Decides whether the client allow rule is added, and refuses the one case
 * where it must not be. Runs before anything is written, so a refusal or an
 * unreadable settings file stops with nothing changed.
 */
async function clientAllowChoice(
  options: AdoptCommandOptions,
  target: ScopeTarget,
  mode: "observe" | "enforce"
): Promise<ClientAllow> {
  const entryName = options.entryName ?? DEFAULT_ENTRY_NAME;
  const path = clientSettingsPath(target, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.home !== undefined ? { home: options.home } : {})
  });
  const rule = allowRuleFor(entryName);

  if (mode === "observe") {
    if (options.clientAllow) {
      throw new AdoptCommandError(
        `--client-allow cannot be used while the gateway is in observe mode. Observing enforces nothing, so ` +
          `the client's own permission prompts are the only thing asking before a tool runs; allowing the ` +
          `gateway's tools in the client would leave nothing asking at all. Use --mode enforce, or add the ` +
          `rule after you switch enforcement on. Nothing was changed.`
      );
    }
    return { path, rule, add: false };
  }

  let add = options.clientAllow ?? false;
  // Not asked again once it has been answered yes: a merge into a gateway that
  // already has the rule has nothing to decide.
  const already = readClientSettingsQuietly(path).includes(rule);
  if (options.clientAllow === undefined && options.apply && options.ask && !already) {
    const answer = (
      await options.ask(
        `Allow the gateway's tools in the client, so you are not asked twice?\n` +
          `  ${WHY_ALLOW}\n` +
          `  This adds ${JSON.stringify(rule)} to permissions.allow in ${path}.\n` +
          `[yes] / no: `
      )
    )
      .trim()
      .toLowerCase();
    if (answer === "" || answer === "y" || answer === "yes") add = true;
    else if (answer === "n" || answer === "no") add = false;
    else throw new AdoptCommandError(`expected yes or no, not ${JSON.stringify(answer)}. Nothing was changed.`);
  }
  if (add) {
    try {
      // Read now, so a file that cannot be edited stops before anything else is written.
      readClientSettings(path);
    } catch (err) {
      throw err instanceof ClientConfigError ? new AdoptCommandError(`${err.message} Nothing was changed.`) : err;
    }
  }
  return { path, rule, add };
}

/** The rules already allowed in a settings file, or none if it cannot be read (which is reported later). */
function readClientSettingsQuietly(path: string): unknown[] {
  try {
    return (readClientSettings(path).permissions?.["allow"] as unknown[] | undefined) ?? [];
  } catch {
    return [];
  }
}

/** Adds the rule if it was chosen, and says what happened either way. Returns what revert must undo. */
function applyClientAllow(
  choice: ClientAllow,
  mode: "observe" | "enforce",
  write: (line: string) => void
): { path: string; rule: string } | undefined {
  write("");
  if (mode === "observe") {
    write("Your client's own permission prompts are untouched. While the gateway is only observing");
    write("they are the only thing that asks before a tool runs, so they are left on. Once you");
    write("switch enforcement on, `hmcp-gateway adopt --client-allow` stops you being asked twice.");
    return undefined;
  }
  if (!choice.add && readClientSettingsQuietly(choice.path).includes(choice.rule)) {
    write(`${JSON.stringify(choice.rule)} is already allowed in ${choice.path}, so the client does not ask about the gateway's tools.`);
    return undefined;
  }
  if (!choice.add) {
    write("Your client will still ask before calling the gateway's tools, and the gateway will then");
    write("hold writes for approval, so you are asked twice about one call. To stop that, add");
    write(`  ${JSON.stringify(choice.rule)}`);
    write(`to permissions.allow in ${choice.path}, or re-run with --client-allow.`);
    return undefined;
  }
  const added = addAllowRule(choice.path, choice.rule);
  if (!added) {
    write(`${JSON.stringify(choice.rule)} is already allowed in ${choice.path}; nothing to add.`);
    return undefined;
  }
  write(`Added ${JSON.stringify(choice.rule)} to permissions.allow in ${choice.path}`);
  write(`  ${WHY_ALLOW}`);
  write("  From here the gateway is where calls to these tools are decided. `adopt --revert` removes the rule.");
  return { path: choice.path, rule: choice.rule };
}

function describeProbe(result: Probe, starting: Starting, write: (line: string) => void): void {
  const { posture, mode, onUnclassified } = starting;
  const byUpstream = new Map<string, ProbedTool[]>();
  for (const tool of result.tools) {
    const list = byUpstream.get(tool.upstream) ?? [];
    list.push(tool);
    byUpstream.set(tool.upstream, list);
  }

  write("");
  write(`${result.tools.length} tool(s) across ${byUpstream.size} server(s):`);
  for (const upstream of [...byUpstream.keys()].sort()) {
    write("");
    write(`  ${upstream}`);
    for (const tool of byUpstream.get(upstream)!) {
      const flags = [
        tool.hidden ? "hidden" : null,
        tool.injection ? `injection:${tool.injection.action}` : null
      ].filter(Boolean);
      write(
        `    ${tool.localName.padEnd(44)} ${(tool.effect ?? "unclassified").padEnd(13)} ` +
          `(${tool.effectSource})${flags.length > 0 ? `  [${flags.join(", ")}]` : ""}`
      );
    }
  }

  const unclassified = result.tools.filter((t) => t.effect === null && !t.hidden);
  const held = result.tools.filter((t) => t.effect !== null && t.effect !== "read" && !t.hidden);
  const injected = result.tools.filter((t) => t.injection !== null);
  // Withheld by the gateway itself, which is given the limit in the config
  // this probe ran with; picked out here because the remedy is specific.
  const budget = toolNameBudget(starting.entryName);
  const tooLong = result.withheld.filter((t) => t.localName.length > budget);

  /*
   * In observe mode nothing below happens yet, and saying "WILL BE REFUSED"
   * about a gateway that will refuse nothing is the wrong thing to print in
   * capitals. The mode is stated first, and each heading then says what
   * enforcement *would* do.
   */
  const when = mode === "observe" ? "ONCE ENFORCED, " : "";
  if (mode === "observe") {
    write("");
    write("STARTING IN OBSERVE MODE -- nothing will be refused or held.");
    write("  Every call runs, and is recorded with what the policy would have decided.");
    write("  That lets you put the gateway in front of real work without breaking it.");
    write("  It also means the policy protects nothing until you switch enforcement on;");
    write("  the one thing still enforced is a tool you switch off.");
    write("  To enforce from the first call instead, re-run with --mode enforce.");
  }

  if (unclassified.length > 0) {
    write("");
    if (onUnclassified === "deny") {
      write(`${when}WILL BE REFUSED -- ${unclassified.length} tool(s) nothing could classify:`);
      for (const tool of unclassified) write(`  ${tool.localName}`);
      write("  `on_unclassified: deny` refuses these. policy.yaml carries a commented stub for");
      write("  each one; uncomment it to classify that tool deliberately.");
    } else {
      write(`${when}WILL ASK FOR APPROVAL -- ${unclassified.length} tool(s) nothing could classify:`);
      for (const tool of unclassified) write(`  ${tool.localName}`);
      write("  Nothing says what these do, so each call asks. Say it once and the asking");
      write("  stops: `hmcp approve <id> --classify read|write|destructive` when one is");
      write("  waiting, or `hmcp-gateway rule <tool>` at any time.");
    }
  }

  if (held.length > 0) {
    write("");
    const verb = posture === "read-only" || posture === "locked" ? "WILL BE REFUSED" : "WILL ASK FOR APPROVAL";
    write(`${when}${verb} -- ${held.length} tool(s) that mutate state:`);
    for (const tool of held) write(`  ${tool.localName.padEnd(44)} ${tool.effect}`);
    if (posture === "approve-writes") {
      write("  Each call waits for a human: the client's own prompt where it supports one,");
      write("  otherwise `hmcp pending` and `hmcp approve <id>`, or the console.");
    }
  }

  if (injected.length > 0) {
    write("");
    write(`INJECTION FOUND in ${injected.length} upstream description(s):`);
    for (const tool of injected) {
      write(`  ${tool.localName}: ${tool.injection!.patternIds.join(", ")} -> ${tool.injection!.action}`);
    }
  }

  const unreadable = result.withheld.filter((t) => !tooLong.includes(t));
  if (unreadable.length > 0) {
    write("");
    write(`WITHHELD -- ${unreadable.length} tool(s) the gateway will not pass on at all:`);
    for (const tool of unreadable) write(`  ${tool.localName}: ${tool.reason}`);
    write("  These never reach the agent, and a call to one is refused as though it did not");
    write("  exist. The upstream still advertises them.");
  }

  if (tooLong.length > 0) {
    write("");
    write(`NAME TOO LONG -- ${tooLong.length} tool(s) will be withheld because the client could not send their names:`);
    for (const tool of tooLong) {
      const full = clientToolName(starting.entryName, tool.localName);
      write(`  ${full}`);
      write(`    ${full.length} characters; the model API accepts ${CLIENT_TOOL_NAME_LIMIT}.`);
    }
    write("  One name over the limit fails the whole request, not the one tool, so these are");
    write("  withheld rather than served. Wrapping a server makes its names longer than they");
    write("  were when it was used directly. To make room, shorten the prefix:");
    for (const upstream of [...new Set(tooLong.map((t) => t.upstream))]) {
      write(`    --name ${upstream}=<shorter>`);
    }
    write(`    --entry-name <shorter than "${starting.entryName}">`);
  }

  write("");
  write(result.scanText.trimEnd());
  if (result.scanText.includes("against a budget of")) {
    // Said only when there is a budget finding to say it about: nothing in the
    // gateway enforces the budget, so a reader should not take that finding
    // for a thing that will refuse a call.
    write("");
    write("The tool_budget finding above is advisory. Nothing in the gateway enforces the");
    write("budget; it reports that a tool set this size is hard for a human to review.");
  }
}

interface Generated {
  readonly dir: string;
  readonly configPath: string;
  readonly policyPath: string;
  /** The policy file was already there and was left as it was. */
  readonly policyKept: boolean;
  /** The packs that recognised an adopted server, for the report. */
  readonly packs?: readonly AppliedPackReport[];
}

export interface AppliedPackReport extends AppliedPack {
  readonly packName: string;
  readonly packLabel: string;
  readonly upstreamName: string;
}

/**
 * The ready-made classification for each adopted server this build
 * recognises, checked against what the server actually advertised.
 *
 * A filesystem write is bounded to the project directory: that is where the
 * person is working, it is never wider than what the server itself allows,
 * and it is a real absolute path in the written policy rather than something
 * resolved later against a directory the reader cannot see.
 */
function packsFor(plan: AdoptionPlan, probed: Probe, options: AdoptCommandOptions): AppliedPackReport[] {
  if (options.noPacks) return [];
  const advertised = probed.tools.map((t) => t.localName);
  const out: AppliedPackReport[] = [];

  for (const planned of plan.upstreams) {
    const upstream = planned.upstream;
    if (upstream.transport !== "stdio") continue;
    const pack = packFor({ command: upstream.command, args: upstream.args });
    if (!pack) continue;
    const applied = applyPack(pack, {
      upstreamName: upstream.name,
      namespace: true,
      advertised,
      within: folderGivenTo(upstream.args, options)
    });
    if (applied.rules.length === 0) continue;
    out.push({ ...applied, packName: pack.name, packLabel: pack.label, upstreamName: upstream.name });
  }
  return out;
}

/**
 * A project's `.hmcp/` holds files written for this computer (its paths, its
 * node, the backups of the app's settings), so it starts out ignored by git
 * (UT5). Written once; a person who wants to share it edits or removes it.
 */
function keepOutOfGit(options: AdoptCommandOptions): void {
  const path = join(resolve(options.cwd ?? process.cwd()), ".hmcp", ".gitignore");
  if (existsSync(path)) return;
  try {
    writeFileSync(
      path,
      "# Written by hardened-mcp. These files are made for this computer (its folders and programs),\n" +
        "# so they are kept out of git. Remove this file if you want to share the toolbox's settings.\n" +
        "*\n",
      { encoding: "utf8" }
    );
  } catch {
    /* best effort: the toolbox works without it */
  }
}

/** Where adopt keeps locked keys: the same file the console and the gateway read. */
function secretsPathFor(options: AdoptCommandOptions): string {
  if (process.env.HMCP_SECRETS_FILE) return process.env.HMCP_SECRETS_FILE;
  return options.home !== undefined ? join(options.home, ".hmcp", "secrets.json") : defaultSecretsPath();
}

/** A locked-key name for one header or env setting of one server, unused or already holding this value. */
export function headerSecretName(store: SecretStore, upstream: string, header: string, value: string): string {
  const base = `${upstream}.${header.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`.slice(0, 60);
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const entry = store.get(name);
    if (entry === undefined || (entry.kind === "value" && entry.value === value)) return name;
  }
}

/** True when an env value is a key written out: a literal (not `${VAR}`) whose name or shape says so. */
export function isLiteralKey(name: string, value: string | undefined): value is string {
  if (typeof value !== "string" || value === "" || /\$\{[^}]*\}/.test(value)) return false;
  return KEYISH_NAME.test(name) || SECRET_VALUE_PATTERNS.some((p) => p.regex.test(value));
}

/**
 * Moves every header value the plan marked as a key into the locked keys,
 * and has gateway.yaml name it instead (`{secret: ..., prefix: "Bearer "}`).
 * gateway.yaml is then free of secrets, as its header says, which matters
 * most for a project scope, where it sits in the repository.
 *
 * In a project scope the same is done for a stdio server's env keys (R2
 * round 4, R4-3). Elsewhere they move onto the toolbox's own entry in the
 * app's settings and are passed on by name, which keeps them in the file
 * they were already in; but a project's `.mcp.json` (or `.vscode/mcp.json`,
 * `.cursor/mcp.json`) is a file people commit, so a key left there is a key
 * in the repository. There, a literal env value that looks like a key goes
 * into the locked keys and gateway.yaml names it as `{secret: ...}`; a `${VAR}`
 * and a setting that is not a key (a folder, a log level) stay as they were.
 *
 * The client entry is told where the locked keys are, so the gateway the app
 * starts reads the same file whatever HOME the app gives it.
 */
function lockHeaderSecrets(
  plan: AdoptionPlan,
  options: AdoptCommandOptions,
  write: (line: string) => void,
  target: ScopeTarget
): AdoptionPlan {
  const project = !USER_WIDE.has(target.scope) && target.scope !== "local";
  const marked = plan.upstreams.filter((u) => (u.lockHeaders?.length ?? 0) > 0 && u.upstream.transport === "http");
  const envKeys = project
    ? plan.upstreams.filter(
        (u) => u.upstream.transport === "stdio" && u.upstream.pass_env.some((name) => isLiteralKey(name, plan.gatewayEnv[name]))
      )
    : [];
  if (marked.length === 0 && envKeys.length === 0) return plan;
  const path = secretsPathFor(options);
  const store = new SecretStore(path);
  const now = new Date().toISOString();
  const lockedEnv = new Set<string>();
  const lock = (upstream: string, setting: string, secret: string, label: string): string => {
    const name = headerSecretName(store, upstream, setting, secret);
    const existing = store.get(name);
    store.set(name, {
      kind: "value",
      value: secret,
      label,
      created_at: existing?.created_at ?? now,
      updated_at: now
    });
    return name;
  };
  const upstreams = plan.upstreams.map((planned) => {
    const upstream = planned.upstream;
    if (upstream.transport === "stdio") {
      if (!envKeys.includes(planned)) return planned;
      const env = { ...upstream.env };
      const passEnv: string[] = [];
      for (const key of upstream.pass_env) {
        const value = plan.gatewayEnv[key];
        if (!isLiteralKey(key, value)) {
          passEnv.push(key);
          continue;
        }
        const name = lock(upstream.name, key, value, `${key} for ${planned.originalName}`);
        env[key] = { secret: name };
        lockedEnv.add(key);
        write(`Kept ${key} of "${planned.originalName}" in your locked keys as "${name}" (${path}), not in ${target.path}`);
      }
      return { ...planned, upstream: { ...upstream, env, pass_env: passEnv } };
    }
    if (!planned.lockHeaders) return planned;
    const headers = { ...upstream.headers };
    for (const header of planned.lockHeaders) {
      const value = headers[header];
      if (typeof value !== "string") continue;
      const prefix = /^(Bearer|Basic|Token) /i.exec(value)?.[0];
      const secret = prefix ? value.slice(prefix.length) : value;
      const name = lock(upstream.name, header, secret, `${header} for ${planned.originalName}`);
      headers[header] = prefix ? { secret: name, prefix } : { secret: name };
      write(`Kept the ${header} header of "${planned.originalName}" in your locked keys as "${name}" (${path})`);
    }
    return { ...planned, upstream: { ...upstream, headers } };
  });
  // A key now locked leaves the toolbox's entry, unless some server still passes it on by name.
  const stillPassed = new Set(upstreams.flatMap((u) => (u.upstream.transport === "stdio" ? u.upstream.pass_env : [])));
  const gatewayEnv = Object.fromEntries(
    Object.entries(plan.gatewayEnv).filter(([key]) => !lockedEnv.has(key) || stillPassed.has(key))
  );
  /*
   * A project's settings file is shared with whoever uses the project, so it
   * doesn't name this computer's locked-keys file when that is the usual one:
   * the toolbox finds it in the home folder anyway (UT5).
   */
  // The app starts the toolbox with the person's own home folder, so "usual" is the file under that one.
  const usual = path === defaultSecretsPath();
  if (usual && !USER_WIDE.has(target.scope)) return { ...plan, upstreams, gatewayEnv };
  return { ...plan, upstreams, gatewayEnv: { ...gatewayEnv, HMCP_SECRETS_FILE: path } };
}

/**
 * The one folder a server was given on its command line, as the bound for
 * its ready-made rules. Not the folder adopt was run from: that was often the
 * home folder, which made a bound wider than the server itself and protected
 * nothing. Several folders, or none, and no bound is written (and that is
 * said), rather than a guess.
 */
function folderGivenTo(args: readonly string[], options: AdoptCommandOptions): string | undefined {
  const home = options.home ?? homedir();
  const dirs = new Set<string>();
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const expanded = arg === "~" ? home : arg.startsWith("~/") ? join(home, arg.slice(2)) : arg;
    if (!expanded.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(expanded)) continue;
    try {
      if (statSync(expanded).isDirectory()) dirs.add(resolve(expanded));
    } catch {
      /* not a folder on this computer */
    }
  }
  return dirs.size === 1 ? [...dirs][0] : undefined;
}

function emitInto(
  dir: string,
  plan: AdoptionPlan,
  options: AdoptCommandOptions,
  starting: Starting,
  probed?: Probe,
  /** Leave an existing policy file alone. Set when merging into a gateway already in place. */
  keepPolicy = false
): Generated {
  const name = options.name ?? DEFAULT_GATEWAY_NAME;
  const { posture } = starting;
  mkdirSync(dir, { recursive: true });
  const configPath = join(dir, "gateway.yaml");
  const policyPath = join(dir, "policy.yaml");
  writeFileSync(
    configPath,
    emitGatewayYaml(plan, { name, posture, entryName: options.entryName ?? DEFAULT_ENTRY_NAME }),
    { encoding: "utf8", mode: 0o600 }
  );
  /*
   * `gateway.yaml` is generated and is regenerated. `policy.yaml` is the file
   * a person edits: rules they wrote, rules `suggest` proposed and they
   * pasted, the mode they chose. Once it exists it is theirs, so a later
   * adopt -- merging a server that appeared since -- leaves it byte for byte
   * as it is. Regenerating it threw all of that away without a word.
   */
  if (keepPolicy && existsSync(policyPath)) return { dir, configPath, policyPath, policyKept: true };
  const packs = probed ? packsFor(plan, probed, options) : [];
  writeFileSync(
    policyPath,
    emitPolicyYaml(plan, {
      name,
      posture,
      enforcement: starting.mode,
      onUnclassified: starting.onUnclassified,
      ...(probed ? { unclassified: probed.tools.filter((t) => t.effect === null && !t.hidden) } : {}),
      ...(probed ? { toolCount: probed.tools.length } : {}),
      packs
    }),
    { encoding: "utf8", mode: 0o600 }
  );
  return { dir, configPath, policyPath, policyKept: false, packs };
}

/**
 * Which mode the gateway starts in, and what happens to an unclassified tool.
 *
 * Asked out loud when there is someone to ask, because the default protects
 * nothing: observe mode is the right way to *start* and the wrong thing to
 * find out about afterwards. Not asked on a dry run, which changes nothing,
 * and not asked when a gateway is already in place: adding a server to one
 * that is enforcing must not quietly switch enforcement off, so the mode it
 * is already in is kept unless `--mode` says otherwise.
 */
async function startingChoices(
  options: AdoptCommandOptions,
  existingConfigPath: string | undefined,
  write: (line: string) => void
): Promise<Starting> {
  let mode = options.mode;
  let onUnclassified = options.onUnclassified;
  let posture = options.posture;

  if (existingConfigPath) {
    try {
      const { policy } = loadGatewayConfig(existingConfigPath);
      mode ??= policy.enforcement;
      onUnclassified ??= policy.defaults.on_unclassified;
      posture ??= policy.defaults.mode;
    } catch {
      /* An existing config that no longer loads is reported by the merge itself. */
    }
  }

  if (mode === undefined && options.apply && options.ask) {
    const answer = (
      await options.ask(
        "Start in observe mode, or enforce from the first call?\n" +
          "  observe  every call runs and is recorded with what the policy would have decided.\n" +
          "           Nothing breaks, and nothing is protected until you switch enforcement on.\n" +
          "  enforce  the policy applies at once: writes wait for approval, unknown tools ask.\n" +
          "[observe] / enforce: "
      )
    )
      .trim()
      .toLowerCase();
    if (answer === "" || answer === "observe" || answer === "o") mode = "observe";
    else if (answer === "enforce" || answer === "e") mode = "enforce";
    else throw new AdoptCommandError(`expected observe or enforce, not ${JSON.stringify(answer)}. Nothing was changed.`);
  }

  const starting: Starting = {
    posture: posture ?? "approve-writes",
    mode: mode ?? "observe",
    onUnclassified: onUnclassified ?? "approve",
    entryName: options.entryName ?? DEFAULT_ENTRY_NAME
  };
  if (options.mode === undefined && !existingConfigPath && !(options.apply && options.ask)) {
    write("");
    write(`Mode: ${starting.mode} (the default; choose with --mode observe or --mode enforce)`);
  }
  return starting;
}

/* ---------------------------------------------------------------- the report */

/**
 * What enforcement would do with one probed tool, in the order `decide()`
 * asks: a hidden tool is never served, an unclassified one falls to
 * `on_unclassified`, a pack rule naming it exactly wins next, and otherwise
 * the posture decides. Under observe mode none of it happens yet, which is
 * why this is a "would".
 */
export type AdoptVerdict = "run" | "ask" | "blocked" | "hidden";

export interface AdoptToolReport {
  readonly name: string;
  readonly upstream: string;
  readonly effect: Effect | null;
  readonly effectSource: string;
  readonly hidden: boolean;
  readonly injection: { readonly patternIds: readonly string[]; readonly action: string } | null;
  readonly verdict: AdoptVerdict;
  /** What decided it: a pack rule's id, `defaults.on_unclassified`, `defaults.mode`, or `on_injection`. */
  readonly decidedBy: string;
}

export interface AdoptUpstreamReport {
  readonly name: string;
  readonly originalName: string;
  readonly transport: "stdio" | "http";
  readonly command: string | null;
  readonly args: readonly string[];
  readonly url: string | null;
  /**
   * Names only. A value is a credential as often as not, and this report is
   * served to a browser; the names are what a person needs to recognise it.
   */
  readonly envNames: readonly string[];
  readonly passEnv: readonly string[];
  readonly headerNames: readonly string[];
  readonly warnings: readonly string[];
  /** Already fronted by the gateway this run merges into, rather than newly adopted. */
  readonly alreadyFronted: boolean;
}

export interface AdoptReport {
  readonly scope: Scope;
  readonly client: string;
  readonly clientConfigPath: string;
  readonly where: string;
  /**
   * `ready`: a gateway can be written. `already-adopted`: a gateway is in
   * place and nothing new appeared. `nothing-to-wrap`: every server was
   * skipped. `probe-failed`: an upstream would not connect.
   */
  readonly status: "ready" | "already-adopted" | "nothing-to-wrap" | "probe-failed";
  readonly existingGateway: { readonly entryName: string; readonly configPath: string | null; readonly upstreams: readonly string[] } | null;
  /** Every server in the client config other than the gateway's own entry. */
  readonly serversFound: readonly string[];
  readonly upstreams: readonly AdoptUpstreamReport[];
  readonly skipped: readonly SkippedServer[];
  readonly malformed: readonly { readonly name: string; readonly message: string }[];
  /** Variables moved onto the gateway's client entry. Names, never values. */
  readonly gatewayEnvNames: readonly string[];
  readonly egressAllow: readonly string[];
  readonly starting: {
    readonly posture: Posture;
    readonly mode: "observe" | "enforce";
    readonly onUnclassified: "deny" | "approve";
    readonly entryName: string;
    readonly gatewayName: string;
  } | null;
  readonly tools: readonly AdoptToolReport[];
  /** Tools the gateway will not pass on at all, other than for their length. */
  readonly withheld: readonly { readonly name: string; readonly upstream: string; readonly reason: string }[];
  readonly namesTooLong: readonly {
    readonly name: string;
    readonly clientName: string;
    readonly length: number;
    readonly limit: number;
    readonly upstream: string;
  }[];
  readonly probeFailures: readonly { readonly upstream: string; readonly message: string }[];
  readonly findings: readonly { readonly ruleId: string; readonly severity: string; readonly title: string; readonly message: string; readonly fix: string }[];
  readonly packs: readonly AppliedPackReport[];
  readonly clientAllow: {
    readonly path: string;
    readonly rule: string;
    readonly alreadyAllowed: boolean;
    readonly willAdd: boolean;
  } | null;
  readonly files: {
    readonly gatewayConfig: string;
    readonly policy: string;
    /** policy.yaml exists and a merge leaves it exactly as it is. */
    readonly policyKept: boolean;
    readonly clientConfig: string;
    readonly wholeFileBackup: string | null;
    readonly backupRecord: string;
    readonly clientSettings: string | null;
    readonly registry: string | null;
  } | null;
  /** Things a person must read before applying: secrets on disk, relaxed egress. */
  readonly warnings: readonly string[];
  /** Why applying would be refused. Empty means it would go ahead. */
  readonly blocking: readonly string[];
}

export interface AdoptApplied {
  readonly configPath: string | null;
  readonly policyPath: string | null;
  readonly policyKept: boolean;
  readonly clientConfigPath: string;
  /** Entries replaced by the gateway's one, by the name the client had. */
  readonly replaced: readonly string[];
  readonly wholeFileBackup: string | null;
  readonly backupRecord: string;
  readonly registryId: string | null;
  readonly clientAllowAdded: { readonly path: string; readonly rule: string } | null;
  /** A replaced entry carried a literal value, which both backups now hold. */
  readonly literalSecretsInBackup: boolean;
}

export interface AdoptResult extends AdoptReport {
  readonly applied: AdoptApplied | null;
}

type Draft = { -readonly [K in keyof AdoptResult]: AdoptResult[K] };

/** Refused before anything was written; carries the report that says why. */
export class AdoptRefusedError extends AdoptCommandError {
  constructor(readonly report: AdoptResult) {
    super(`Nothing was changed. ${report.blocking.join(" ")}`);
  }
}

const ADOPT_HEADER = "# Generated by `hmcp-gateway adopt`.";

/** A file adopt may overwrite: absent, or one adopt itself wrote. */
function isAdoptFile(path: string): boolean {
  if (!existsSync(path)) return true;
  try {
    return readFileSync(path, "utf8").startsWith(ADOPT_HEADER);
  } catch {
    return false;
  }
}

export function verdictFor(tool: ProbedTool, starting: Starting, packRules: ReadonlyMap<string, string[]>): [AdoptVerdict, string] {
  if (tool.hidden) return ["hidden", "on_injection"];
  /*
   * A ready-made rule first: it classifies the tool, so a tool the probe saw
   * as unlabelled (it ran before the rules existed) is decided by the rule
   * that will be written, exactly as the gateway will decide it.
   */
  const pack = packRules.get(tool.localName);
  if (pack) return [pack[1] === "allow" ? "run" : pack[1] === "approve" ? "ask" : "blocked", pack[0]!];
  if (tool.effect === null) return [starting.onUnclassified === "deny" ? "blocked" : "ask", "defaults.on_unclassified"];
  if (starting.posture === "locked") return ["blocked", "defaults.mode"];
  if (tool.effect === "read") return ["run", "defaults.mode"];
  return [starting.posture === "read-only" ? "blocked" : "ask", "defaults.mode"];
}

function upstreamReport(planned: AdoptionPlan["upstreams"][number], alreadyFronted: boolean): AdoptUpstreamReport {
  const u = planned.upstream;
  return {
    name: u.name,
    originalName: planned.originalName,
    transport: u.transport,
    command: u.transport === "stdio" ? u.command : null,
    args: u.transport === "stdio" ? u.args : [],
    url: u.transport === "http" ? u.url : null,
    envNames: u.transport === "stdio" ? Object.keys(u.env).sort() : [],
    passEnv: u.transport === "stdio" ? u.pass_env : [],
    headerNames: u.transport === "http" ? Object.keys(u.headers).sort() : [],
    warnings: planned.warnings,
    alreadyFronted
  };
}

/**
 * Probes each upstream on its own, for a caller that wants every failure
 * rather than the first.
 *
 * Only reached after the ordinary probe has failed. Connecting is
 * all-or-nothing and stops at the first upstream that will not connect, so
 * the servers after it were never tried; each is tried here on its own,
 * concurrently, under the same `connect_timeout_ms`.
 */
async function probeEach(
  merged: AdoptionPlan,
  options: AdoptCommandOptions,
  starting: Starting,
  firstError: Error
): Promise<{ tools: ProbedTool[]; failures: { upstream: string; message: string }[] }> {
  const named = /upstream "([^"]+)"/.exec(firstError.message)?.[1];
  const failures: { upstream: string; message: string }[] = [];
  if (named !== undefined) failures.push({ upstream: named, message: firstError.message });
  const rest = merged.upstreams.filter((u) => u.upstream.name !== named);
  const results = await Promise.allSettled(
    rest.map(async (planned) => {
      const scratch = mkdtempSync(join(tmpdir(), "hmcp-adopt-"));
      try {
        const staged = emitInto(scratch, { ...merged, upstreams: [planned] }, options, starting);
        return await probe(staged.configPath);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    })
  );
  const tools: ProbedTool[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") tools.push(...result.value.tools);
    else failures.push({ upstream: rest[i]!.upstream.name, message: (result.reason as Error).message });
  });
  // Nothing named and every one connected alone: the failure is in the set.
  if (failures.length === 0) failures.push({ upstream: "(all)", message: firstError.message });
  return { tools, failures };
}

/**
 * The whole of adoption, once.
 *
 * Returns what it found and did as data, and narrates as it goes through
 * `write`. The CLI prints the narration and ignores the data; the library
 * functions below do the opposite. One engine rather than two keeps the
 * report and the printed output from ever disagreeing about what happened,
 * and keeps the CLI's output byte for byte what it was.
 *
 * `library` changes three things, none of them visible on a terminal: a
 * refusal the CLI would throw before probing is collected into `blocking`
 * instead, a failed probe is attributed per upstream rather than thrown, and
 * applying refuses while anything is blocking, before writing anything.
 */
async function adoptEngine(
  options: AdoptCommandOptions,
  write: (line: string) => void,
  library: boolean
): Promise<AdoptResult> {
  const entryName = options.entryName ?? DEFAULT_ENTRY_NAME;
  const scopeOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.home !== undefined ? { home: options.home } : {})
  };

  let target: ScopeTarget;
  try {
    target = resolveScope(options.scope, scopeOptions);
  } catch (err) {
    throw err instanceof ClientConfigError ? new AdoptCommandError(err.message) : err;
  }

  const file = readClientConfig(target.scope, scopeOptions);
  const parsed = parseServers(file.servers, { httpOnly: target.httpOnly });
  const { malformed } = parsed;
  // Copied because an already-adopted scope has its gateway entry removed from
  // the set before planning.
  const servers = new Map(parsed.servers);

  write(`Client config: ${target.path}`);
  write(`Scope:         ${target.scope} (${target.where})`);

  const codexNote = codexHomeNote(target, options.home ?? homedir());
  if (codexNote) write(`Note: Codex is ${codexNote}.`);

  // A file whose servers are in a form that cannot be changed safely: listed, never edited.
  const editProblem = clientEditProblem(file);
  if (editProblem) {
    if (options.apply) throw new AdoptCommandError(editProblem);
    write(`Note: ${editProblem}`);
  }

  /*
   * An existing gateway entry means this scope has been adopted before, and
   * the right behaviour depends on whether anything new has appeared beside
   * it. Without the backup there is no safe move at all: replacing an entry we
   * cannot restore is not an operation with an undo.
   */
  const existing = [...servers.entries()].find(([name, server]) => isOurGateway(name, server, entryName));
  const backup = readBackup(target);
  let reservedNames: string[] = [];
  let existingConfigPath: string | undefined;

  const report: Draft = {
    scope: target.scope,
    client: target.client,
    clientConfigPath: target.path,
    where: target.where,
    status: "ready",
    existingGateway: null,
    serversFound: [...servers.keys()].filter((name) => name !== existing?.[0]),
    upstreams: [],
    skipped: [],
    malformed,
    gatewayEnvNames: [],
    egressAllow: [],
    starting: null,
    tools: [],
    withheld: [],
    namesTooLong: [],
    probeFailures: [],
    findings: [],
    packs: [],
    clientAllow: null,
    files: null,
    warnings: [],
    blocking: [],
    applied: null
  };
  const blocking: string[] = [];
  const warnings: string[] = [];
  report.blocking = blocking;
  report.warnings = warnings;

  const allowState = (add: boolean): NonNullable<Draft["clientAllow"]> => {
    const path = clientSettingsPath(target, scopeOptions);
    const rule = allowRuleFor(entryName);
    const alreadyAllowed = readClientSettingsQuietly(path).includes(rule);
    return { path, rule, alreadyAllowed, willAdd: add && !alreadyAllowed };
  };

  if (existing) {
    if (!backup) {
      throw new AdoptCommandError(
        `"${existing[0]}" in ${target.path} is already an hmcp gateway, but there is no adoption backup ` +
          `beside it. Replacing it would leave nothing to restore the original servers from. Move that ` +
          `entry aside by hand, or run adopt in a scope that has not been adopted.`
      );
    }
    /*
     * Connected from the console rather than adopted: the gateway's files are
     * the console's, written in its own format, and regenerating them here
     * would rewrite a toolbox the person built by hand. Its servers are added
     * in the console instead.
     */
    if (backup.generated.length === 0 && servers.size > 1) {
      throw new AdoptCommandError(
        `"${existing[0]}" in ${target.path} is a toolbox connected from the console, not one adopt wrote, so ` +
          `adopt will not rewrite it. To move the app's other servers into that toolbox, open the console, go to ` +
          `Connections and press "Bring in servers" for this app; or undo the connection first and adopt then.`
      );
    }
    existingConfigPath = configPathOf(existing[1]);
    if (existingConfigPath && existsSync(existingConfigPath)) {
      reservedNames = loadGatewayConfig(existingConfigPath).config.upstreams.map((u) => u.name);
    }
    report.existingGateway = { entryName: existing[0], configPath: existingConfigPath ?? null, upstreams: reservedNames };
    servers.delete(existing[0]);
    if (servers.size === 0) {
      report.status = "already-adopted";
      write("");
      write(`Already adopted: "${existing[0]}" fronts ${reservedNames.length} upstream(s) and nothing new`);
      const mode =
        existingConfigPath && existsSync(existingConfigPath)
          ? loadGatewayConfig(existingConfigPath).policy.enforcement
          : "observe";
      if (library) {
        // The one thing left to do to a gateway already in place is the allow
        // rule, so the report says whether that is what applying would do.
        report.clientAllow = allowState(options.clientAllow === true && mode === "enforce");
        if (options.clientAllow && mode === "observe") {
          blocking.push("The client allow rule cannot be added while the gateway is in watch-only mode.");
        } else if (!report.clientAllow.willAdd) {
          blocking.push("This app is already connected through the gateway, and no new server has appeared. Nothing to do.");
        }
      }
      if (!(options.apply && options.clientAllow)) {
        write("has appeared beside it. Nothing to do.");
        if (library && options.apply) throw new AdoptRefusedError(report);
        return report;
      }
      /*
       * The one thing left to do to a gateway that is already in place: the
       * allow rule, asked for now that it is enforcing. The mode is read from
       * the policy it is actually running, not from a flag.
       */
      write("has appeared beside it.");
      const choice = await clientAllowChoice(options, target, mode);
      const added = applyClientAllow(choice, mode, write);
      if (added) writeBackup(target, { ...backup, client_allow: added });
      report.applied = {
        configPath: existingConfigPath ?? null,
        policyPath: null,
        policyKept: true,
        clientConfigPath: target.path,
        replaced: [],
        wholeFileBackup: null,
        backupRecord: backupPath(target),
        registryId: backup.registry_id ?? null,
        clientAllowAdded: added ?? null,
        literalSecretsInBackup: false
      };
      return report;
    }
    write("");
    write(`Already adopted. ${servers.size} new server(s) appeared beside "${existing[0]}" and will be`);
    write(`merged into ${existingConfigPath ?? "its config"}.`);
  }

  /*
   * The toolbox is named for the app it was made for ("cursor", not
   * "claude-code" for every app), and keeps its name when servers are added
   * to it later: the name is half of every storage key, so a rename would
   * orphan its approvals and pins.
   */
  if (options.name === undefined) {
    let kept: string | undefined;
    if (existingConfigPath && existsSync(existingConfigPath)) {
      try {
        kept = loadGatewayConfig(existingConfigPath).config.name;
      } catch {
        kept = undefined;
      }
    }
    options = { ...options, name: kept ?? defaultNameFor(target.scope) };
  }
  const gatewayDir = generatedDir(target, options);
  const gatewayConfigPath = existingConfigPath ?? join(gatewayDir, "gateway.yaml");

  const plan = planAdoption(servers, {
    gatewayEntryName: entryName,
    gatewayConfigPath,
    ...(options.copyEnv !== undefined ? { copyEnv: options.copyEnv } : {}),
    ...(options.allowLocalHttp !== undefined ? { allowLocalHttp: options.allowLocalHttp } : {}),
    ...(options.strictEgress !== undefined ? { strictEgress: options.strictEgress } : {}),
    names: options.rename ? new Map(Object.entries(options.rename)) : parseNameOverrides(options.names ?? []),
    reservedNames,
    malformed
  });

  describePlan(plan, write, target.scope);

  report.skipped = plan.skipped;
  report.gatewayEnvNames = Object.keys(plan.gatewayEnv).sort();
  report.egressAllow = plan.egressAllow;
  if (plan.secretsOnDisk) {
    warnings.push(
      "Copying environment values is on, so a secret value is written into gateway.yaml in plain text. " +
        "Do not share or commit that file."
    );
  }
  if (plan.egressNeedsLocalHttp) {
    warnings.push(
      "A server on this machine or the local network is reached over HTTP, so the network limits that " +
        "block private addresses are switched off for every HTTP server in this toolbox, not only that one."
    );
  }
  const adopted = plan.upstreams.map((u) => u.originalName);
  const replacedEntries = Object.fromEntries(adopted.map((name) => [name, file.servers[name]]));
  const literalSecretsInBackup = hasLiteralSecret(replacedEntries);
  if (literalSecretsInBackup) {
    const names = literalSecretNames(replacedEntries);
    warnings.push(
      `A server being moved has a password or key written out in the app's settings (${names.join(", ")}). ` +
        `The two backups of those settings will hold it too: ${wholeFileBackupPath(target)} and ${backupPath(target)}. ` +
        `Keep them as private as the original.`
    );
  }

  if (plan.upstreams.length === 0) {
    report.status = "nothing-to-wrap";
    blocking.push("Every server was left out, so there is no gateway to write.");
    write("");
    write("Nothing left to wrap, so there is no gateway to write. Nothing was changed.");
    if (library && options.apply) throw new AdoptRefusedError(report);
    return report;
  }

  /*
   * Merging means the generated files describe the union, so the plan is
   * widened with what the existing gateway already fronts before anything is
   * emitted or probed.
   */
  const merged = existingConfigPath ? mergeWithExisting(plan, existingConfigPath) : plan;
  const fresh = new Set(plan.upstreams.map((u) => u.upstream.name));
  report.upstreams = merged.upstreams.map((u) => upstreamReport(u, !fresh.has(u.upstream.name)));

  const starting = await startingChoices(options, existingConfigPath, write);
  report.starting = { ...starting, gatewayName: options.name ?? DEFAULT_GATEWAY_NAME };

  let clientAllow: ClientAllow;
  try {
    clientAllow = await clientAllowChoice(options, target, starting.mode);
  } catch (err) {
    if (!library || !(err instanceof AdoptCommandError)) throw err;
    blocking.push(err.message.replace(/ Nothing was changed\.$/, ""));
    clientAllow = { path: clientSettingsPath(target, scopeOptions), rule: allowRuleFor(entryName), add: false };
  }
  report.clientAllow = allowState(starting.mode === "enforce" && clientAllow.add);

  const policyPath = join(gatewayDir, "policy.yaml");
  const policyKept = existingConfigPath !== undefined && existsSync(policyPath);
  report.files = {
    gatewayConfig: join(gatewayDir, "gateway.yaml"),
    policy: policyPath,
    policyKept,
    clientConfig: target.path,
    wholeFileBackup: file.exists ? wholeFileBackupPath(target) : null,
    backupRecord: backupPath(target),
    clientSettings: clientAllow.add && starting.mode === "enforce" ? clientAllow.path : null,
    registry: options.register === false ? null : (options.registry ?? defaultRegistryPath())
  };
  if (library) {
    // Never written over: a gateway.yaml or policy.yaml someone wrote by hand
    // in the directory adopt would use. The merge case writes into its own.
    for (const path of [join(gatewayDir, "gateway.yaml"), ...(policyKept ? [] : [policyPath])]) {
      if (path !== existingConfigPath && !isAdoptFile(path)) {
        blocking.push(`${path} already exists and was not written by adopt, so it would be overwritten. Choose another folder.`);
      } else if (path !== existingConfigPath && existsSync(path)) {
        // Kept by an earlier undo ("Files kept"): said, so edited rules are not lost without a word.
        warnings.push(`This replaces ${path}, left from an earlier connection. Any changes made to it since are lost.`);
      }
    }
    if (options.apply && blocking.length > 0) throw new AdoptRefusedError(report);
  }

  write("");
  write("Starting each server once to ask what it offers. This spawns the stdio servers");
  write("and dials the HTTP ones; nothing is written to the client config yet.");

  const scratch = mkdtempSync(join(tmpdir(), "hmcp-adopt-"));
  let probed: Probe | undefined;
  let probeError: Error | undefined;
  try {
    const staged = emitInto(scratch, merged, options, starting);
    probed = await probe(staged.configPath);
  } catch (err) {
    if (!library) {
      throw new AdoptCommandError(
        `could not connect the upstreams as configured: ${(err as Error).message}\n` +
          `Nothing was changed. Fix the server that failed, or drop it with --name, and try again.`
      );
    }
    probeError = err as Error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  if (probed === undefined) {
    const each = await probeEach(merged, options, starting, probeError!);
    report.status = "probe-failed";
    report.probeFailures = each.failures;
    report.tools = each.tools.map((tool) => toolReport(tool, starting, new Map()));
    blocking.push(
      `${each.failures.length} server(s) did not start or answer: ${each.failures.map((f) => f.upstream).join(", ")}. ` +
        `Fix them, or leave them out by giving them no place in this gateway.`
    );
    if (options.apply) throw new AdoptRefusedError(report);
    return report;
  }

  describeProbe(probed, starting, write);

  const packs = policyKept ? [] : packsFor(merged, probed, options);
  const packRules = new Map(packs.flatMap((p) => p.rules.map((r) => [r.match, [r.id, r.decision]] as const)));
  const budget = toolNameBudget(starting.entryName);
  report.packs = packs;
  report.tools = probed.tools.map((tool) => toolReport(tool, starting, packRules));
  report.withheld = probed.withheld
    .filter((t) => t.localName.length <= budget)
    .map((t) => ({ name: t.localName, upstream: t.upstream, reason: t.reason }));
  report.namesTooLong = probed.withheld
    .filter((t) => t.localName.length > budget)
    .map((t) => {
      const clientName = clientToolName(starting.entryName, t.localName);
      return { name: t.localName, clientName, length: clientName.length, limit: CLIENT_TOOL_NAME_LIMIT, upstream: t.upstream };
    });
  report.findings = probed.scan.findings.map((f) => ({
    ruleId: f.ruleId,
    severity: f.severity,
    title: f.title,
    message: f.message,
    fix: f.fix
  }));

  if (!options.apply) {
    write("");
    write("Nothing has been written. Re-run with --apply to:");
    write(`  write ${join(gatewayDir, "gateway.yaml")} and policy.yaml`);
    write(`  replace ${merged.upstreams.length} entr(ies) in ${target.path} with one "${entryName}" entry`);
    write(`  back the originals up to ${wholeFileBackupPath(target)}`);
    if (options.register !== false) write("  register the gateway with the console");
    return report;
  }

  const locked = lockHeaderSecrets(merged, options, write, target);
  const generated = emitInto(gatewayDir, locked, options, starting, probed, existingConfigPath !== undefined);
  if (!USER_WIDE.has(target.scope)) keepOutOfGit(options);
  write("");
  write(`Wrote ${generated.configPath}`);
  if (generated.policyKept) {
    write(`Kept  ${generated.policyPath} exactly as it is: policy.yaml is yours once it exists.`);
    const unclassified = probed.tools.filter((t) => t.effect === null && !t.hidden);
    if (unclassified.length > 0) {
      write(`      ${unclassified.length} tool(s) are unclassified under it; classify one with: hmcp-gateway rule <tool>`);
    }
    if (merged.egressAllow.length > 0) {
      write(`      If a new server is reached over HTTP, check egress.allow there includes: ${merged.egressAllow.join(", ")}`);
    }
  } else {
    write(`Wrote ${generated.policyPath}`);
    /*
     * Said out loud rather than left in the file, because a rule written for
     * you is a rule you did not choose. Each line names what was classified
     * and what was not, so the first thing a reader does with the generated
     * policy is check it rather than trust it.
     */
    for (const pack of generated.packs ?? []) {
      write(
        `      ${pack.rules.length} rule(s) from the ready-made ${pack.packLabel} classification, ` +
          `for tools "${pack.upstreamName}" advertised just now`
      );
      if (pack.skippedBounds.length > 0) {
        write(`      no path bound was written for ${pack.skippedBounds.join(", ")}; add one by hand`);
      }
      if (pack.unmatched.length > 0) {
        write(
          `      ${pack.unmatched.length} tool(s) the pack knows were not advertised, so nothing was written ` +
            `for them: ${pack.unmatched.slice(0, 6).join(", ")}${pack.unmatched.length > 6 ? ", …" : ""}`
        );
      }
    }
  }

  const id = installEntry({ file, target, plan, merged: locked, generated, options, backup, existing, write });
  const allowed = applyClientAllow(clientAllow, starting.mode, write);
  if (allowed) {
    const written = readBackup(target);
    if (written) writeBackup(target, { ...written, client_allow: allowed });
  }
  printChecklist({ target, generated, entryName, id, options, starting, write });

  report.applied = {
    configPath: generated.configPath,
    policyPath: generated.policyPath,
    policyKept: generated.policyKept,
    clientConfigPath: target.path,
    replaced: adopted,
    wholeFileBackup: file.exists ? wholeFileBackupPath(target) : null,
    backupRecord: backupPath(target),
    registryId: id ?? null,
    clientAllowAdded: allowed ?? null,
    literalSecretsInBackup
  };
  return report;
}

function toolReport(tool: ProbedTool, starting: Starting, packRules: ReadonlyMap<string, readonly string[]>): AdoptToolReport {
  const [verdict, decidedBy] = verdictFor(tool, starting, packRules as ReadonlyMap<string, string[]>);
  return {
    name: tool.localName,
    upstream: tool.upstream,
    effect: tool.effect,
    effectSource: tool.effectSource,
    hidden: tool.hidden,
    injection: tool.injection,
    verdict,
    decidedBy
  };
}

export async function runAdoptCommand(options: AdoptCommandOptions): Promise<void> {
  await adoptEngine(options, out(options), false);
}

/**
 * The options a caller with no terminal gives: every choice explicit, and
 * nothing asked. `mode` left out means observe, as it does for the CLI when
 * nobody is there to answer.
 */
export type AdoptLibraryOptions = Omit<AdoptCommandOptions, "apply" | "ask" | "write" | "names">;

const quiet = (): void => undefined;

/** What adopting would do, with nothing written. Upstreams are started once to ask what they offer. */
export async function adoptPlan(options: AdoptLibraryOptions): Promise<AdoptResult> {
  return adoptEngine({ ...options, apply: false }, quiet, true);
}

/**
 * Adopts. Throws `AdoptRefusedError`, with nothing written, when the plan
 * has anything blocking; `AdoptCommandError` for a refusal the CLI also makes.
 */
export async function adoptApply(options: AdoptLibraryOptions): Promise<AdoptResult> {
  return adoptEngine({ ...options, apply: true }, quiet, true);
}

/** Widens a plan with the upstreams a gateway being merged into already has. */
function mergeWithExisting(plan: AdoptionPlan, existingConfigPath: string): AdoptionPlan {
  const { config } = loadGatewayConfig(existingConfigPath);
  const already = config.upstreams.map((upstream) => ({
    upstream,
    originalName: upstream.name,
    warnings: [] as string[]
  }));
  return { ...plan, upstreams: [...already, ...plan.upstreams] };
}

interface InstallArgs {
  readonly file: ClientConfigFile;
  readonly target: ScopeTarget;
  readonly plan: AdoptionPlan;
  readonly merged: AdoptionPlan;
  readonly generated: Generated;
  readonly options: AdoptCommandOptions;
  readonly backup: AdoptBackup | undefined;
  readonly existing: readonly [string, ClaudeServer] | undefined;
  readonly write: (line: string) => void;
}

function installEntry(args: InstallArgs): string | undefined {
  const { file, target, plan, merged, generated, options, write } = args;
  const entryName = options.entryName ?? DEFAULT_ENTRY_NAME;
  const adopted = plan.upstreams.map((u) => u.originalName);

  /*
   * Everything that can refuse happens before anything is written.
   *
   * Registration used to run after the client config had been rewritten,
   * which meant a taken registry id left the gateway entry in place with no
   * backup beside it -- the one state `adopt` itself then refuses to touch,
   * reachable by a name clash in an unrelated file.
   */
  const registration = options.register === false ? undefined : prepareRegistration(args);

  // Then the verbatim copy: whatever goes wrong after this, the original file
  // is sitting beside it.
  writeWholeFileBackup(file);

  const servers: Record<string, unknown> = { ...file.servers };
  for (const name of adopted) delete servers[name];
  if (args.existing) delete servers[args.existing[0]];

  const { command, args: commandArgs, local } = clientCommand(options);
  if (local && options.local === undefined) {
    write(
      `  The client entry runs this checkout (${commandArgs[0]}), because that is where adopt was run from.`
    );
    write(`  Pass --pin <version> to have the client run the published package instead.`);
  }
  const configPath = options.relativeConfig
    ? relative(dirname(target.path), generated.configPath)
    : generated.configPath;
  // The app's own fields first (VS Code's `type: "stdio"`), as connecting from the console writes them.
  servers[entryName] = { ...target.stdioFields, ...emitClientEntry(merged, { configPath, command, args: commandArgs }) };

  writeClientConfig(file, servers);
  write(`Rewrote ${target.path}: ${adopted.length} entr(ies) replaced by "${entryName}"`);

  const registryIdUsed = registration ? commitRegistration(registration, write) : undefined;

  const replaced: Record<string, unknown> = { ...(args.backup?.replaced ?? {}) };
  for (const name of adopted) replaced[name] = file.servers[name];

  writeBackup(target, {
    version: 1,
    created_at: new Date().toISOString(),
    scope: target.scope,
    config_path: target.path,
    gateway_entry_name: entryName,
    replaced,
    generated: [generated.configPath, generated.policyPath],
    ...(registryIdUsed !== undefined ? { registry_id: registryIdUsed } : {}),
    ...(args.backup?.client_allow ? { client_allow: args.backup.client_allow } : {})
  });

  /*
   * Both backups hold the original entries verbatim, so if one of those
   * carried a literal credential rather than a `${VAR}`, adoption has just
   * written that credential into two new files. Said out loud, because the
   * files are new and whatever protected the original -- a gitignore rule, a
   * mode -- does not cover them.
   */
  if (hasLiteralSecret(replaced)) {
    write("");
    write("One of the replaced entries held a literal value in `env` or `headers`, which both");
    write("backups now contain. If the original config was kept out of version control, keep");
    write(`these out too: ${wholeFileBackupPath(target)} and ${backupPath(target)}.`);
  }

  return registryIdUsed;
}

/**
 * Whether any replaced entry carried a value that is a secret rather than a
 * reference to one.
 *
 * A `${VAR}` is a pointer and costs nothing to copy; anything else might be
 * the credential itself. Deliberately not trying to tell a token from a
 * setting: the point is to say "look at this", not to classify it.
 */
function hasLiteralSecret(replaced: Readonly<Record<string, unknown>>): boolean {
  return literalSecretNames(replaced).length > 0;
}

/** A setting's name that says it carries a key. `PAT` only as a word, so `MEMORY_FILE_PATH` is not one. */
const KEYISH_NAME = /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|(^|[_-])PAT($|[_-]))/i;

/**
 * The env and header names whose literal value looks like a key: by its name,
 * or by the value's own shape (a GitHub token, a Stripe key...). A file path
 * in `MEMORY_FILE_PATH` is not a secret, and warning about every setting
 * trains people to skip the warning that matters.
 */
function literalSecretNames(replaced: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const entry of Object.values(replaced)) {
    if (typeof entry !== "object" || entry === null) continue;
    for (const field of ["env", "headers"]) {
      const block = (entry as Record<string, unknown>)[field];
      if (typeof block !== "object" || block === null) continue;
      for (const [name, value] of Object.entries(block as Record<string, unknown>)) {
        if (typeof value !== "string" || value === "" || /\$\{[^}]*\}/.test(value)) continue;
        if (KEYISH_NAME.test(name) || SECRET_VALUE_PATTERNS.some((p) => p.regex.test(value))) out.push(name);
      }
    }
  }
  return [...new Set(out)];
}

interface Registration {
  readonly registryPath: string;
  readonly entry: RegistryEntry | undefined;
  /** Already registered from an earlier adoption; nothing to write. */
  readonly existingId: string | undefined;
}

/**
 * What the console calls the toolbox: the app, and for a project the folder
 * -- "webapp, VS Code", "Cursor, all projects" -- not the folder the files
 * sit in (".hmcp (user)", UT5).
 */
function registryLabel(target: ScopeTarget, options: AdoptCommandOptions): { label: string; idHint: string } {
  const app = target.client.replace(/ \((this|all) projects?\)$/, "");
  if (USER_WIDE.has(target.scope)) {
    const label = target.scope === "user" || target.client.endsWith("(all projects)") ? `${app}, all projects` : app;
    return { label, idHint: defaultNameFor(target.scope) };
  }
  const folder = basename(resolve(options.cwd ?? process.cwd())) || "project";
  return { label: `${folder}, ${app}${target.scope === "local" ? " (only you)" : ""}`, idHint: folder };
}

/** Decides the registry row and proves it can be written, without writing it. */
function prepareRegistration(args: InstallArgs): Registration {
  const { generated, options, target } = args;
  const registryPath = options.registry ?? defaultRegistryPath();

  // Validate the config before persisting a path the console will later open.
  // This is the same check `loadServer` makes, done here rather than by
  // importing it: the console package depends on this one, so reaching back
  // into it would turn the dependency into a cycle.
  loadGatewayConfig(generated.configPath);

  const registry = readRegistry(registryPath);
  if (args.backup?.registry_id) {
    const already = registry.servers.find((s) => s.id === args.backup!.registry_id);
    if (already) return { registryPath, entry: undefined, existingId: already.id };
  }

  // One row per toolbox: a toolbox already registered (an earlier connection, or another app's) is not listed twice.
  const sameFile = registry.servers.find((s) => s.config_path === generated.configPath);
  if (sameFile) return { registryPath, entry: undefined, existingId: sameFile.id };

  const taken = new Set(registry.servers.map((s) => s.id));
  if (options.id !== undefined && taken.has(options.id)) {
    throw new AdoptCommandError(
      `the registry at ${registryPath} already has a server with id "${options.id}". ` +
        `Pass a different --id, or --no-register.`
    );
  }

  const { label, idHint } = registryLabel(target, options);
  return {
    registryPath,
    entry: {
      id: options.id ?? registryId(idHint, taken),
      kind: "gateway",
      label,
      // Absolute, always: the console expands this against its own working
      // directory, which is not this one.
      config_path: generated.configPath,
      added_at: new Date().toISOString()
    },
    existingId: undefined
  };
}

function commitRegistration(registration: Registration, write: (line: string) => void): string | undefined {
  if (registration.entry === undefined) return registration.existingId;
  const registry = readRegistry(registration.registryPath);
  writeRegistry(
    { ...registry, servers: [...registry.servers, registration.entry] },
    registration.registryPath
  );
  write(`Registered with the console as "${registration.entry.id}" in ${registration.registryPath}`);
  return registration.entry.id;
}

function printChecklist(args: {
  readonly target: ScopeTarget;
  readonly generated: Generated;
  readonly entryName: string;
  readonly id: string | undefined;
  readonly options: AdoptCommandOptions;
  readonly starting: Starting;
  readonly write: (line: string) => void;
}): void {
  const { generated, entryName, starting, write } = args;

  if (starting.mode === "observe") {
    write("");
    write("Done. The gateway is in OBSERVE MODE: it records, and enforces nothing yet.");
    write("");
    write(`  1. hmcp-gateway status -c ${generated.configPath}`);
    write("     Says which mode it is in, in capitals when it is this one.");
    write("  2. Restart the client. It reads its MCP config at startup, and a new");
    write("     project-scope server may need approving there first.");
    write(`  3. Use your agent as you normally would. "${entryName}" carries the tools,`);
    write("     namespaced, and every call goes through exactly as it did before.");
    write("  4. hmcp audit tail");
    write("     Each call, with what the policy would have done to it.");
    write(`  5. hmcp-gateway suggest -c ${generated.configPath}`);
    write("     What enforcing would have refused or held, which tools nothing");
    write("     classified, and rules that fit what your agent actually did.");
    write(`  6. When the policy says what you want, set "enforcement: enforce" in`);
    write(`     ${generated.policyPath}`);
    write("     A running gateway picks that up without a restart.");
    write("");
    write("  Until step 6 nothing is refused or held, except a tool you switch off:");
    write("    hmcp-gateway exposure off <tool>");
    write("");
    printConsoleNote(write);
    return;
  }

  write("");
  write("Done. To confirm it is actually enforcing, in this order:");
  write("");
  write(`  1. hmcp-gateway tools -c ${generated.configPath}`);
  write("     The gateway's own view, with the client not involved yet.");
  write("  2. Restart the client. It reads its MCP config at startup, and a new");
  write("     project-scope server may need approving there first.");
  write(`  3. Ask it to list its tools. "${entryName}" should carry the namespaced ones.`);
  write("  4. Call a read tool. It should simply work.");
  write("  5. Call a write tool. It should wait -- either the client prompts, or");
  write("     `hmcp pending` shows it and `hmcp approve <id>` releases it.");
  if (starting.onUnclassified === "deny") {
    write("  6. Call one of the unclassified tools listed above. It should be refused,");
    write("     naming defaults.on_unclassified. This is the step that proves the");
    write("     gateway is in the path rather than merely installed.");
  } else {
    write("  6. Call one of the unclassified tools listed above. It should wait like a");
    write("     write does, naming defaults.on_unclassified, and");
    write("     `hmcp approve <id> --classify read` (or write, or destructive) both");
    write("     releases it and stops it asking. This is the step that proves the");
    write("     gateway is in the path rather than merely installed.");
  }
  write("  7. hmcp audit tail   -- every one of those calls, allowed or not.");
  write("");
  printConsoleNote(write);
}

function printConsoleNote(write: (line: string) => void): void {
  write("  The console (hmcp-web) will show this gateway registered but with NO tools");
  write("  until it has served at least once, and will mark them stale whenever no");
  write("  gateway process is alive: the tool list it shows is what a running gateway");
  write("  published, not something the console goes and asks for. Over stdio the");
  write("  gateway lives only while the client holds the session, so the console is");
  write("  live only while the client is running. That is expected, not a failed");
  write("  adoption.");
  write("");
  write("  hmcp-gateway adopt --revert   puts the original entries back.");
}

export interface AdoptRevertResult {
  readonly scope: Scope;
  readonly client: string;
  readonly clientConfigPath: string;
  /** The original entries put back, by name. */
  readonly restored: readonly string[];
  /** The gateway's entry had already gone from the client config. */
  readonly entryMissing: boolean;
  readonly clientAllowRemoved: { readonly path: string; readonly rule: string } | null;
  readonly clientAllowError: string | null;
  readonly registryRemoved: string | null;
  readonly deleted: readonly string[];
  readonly leftInPlace: readonly string[];
  /** Named by the backup, and not deleted because nothing shows adopt wrote it. */
  readonly refusedToDelete: readonly { readonly path: string; readonly why: string }[];
  readonly backupRemoved: string;
  /** "bytes": the app's file is byte-for-byte what it was; "removed": it did not exist before and is gone. */
  readonly fileRestored: "bytes" | "removed" | "rewritten";
  /** A copy of the app's file as it was, left because the file changed since. It holds the old values. */
  readonly copyLeft: string | null;
  /** Other apps whose settings still run this toolbox, so it was kept. */
  readonly stillUsedBy: readonly string[];
  /** Locked keys the toolbox's servers named. Undo leaves them where they are, and says so (R2 N7). */
  readonly keysKept: readonly string[];
}

/** The locked-key names a gateway.yaml's servers refer to; none when it can't be read. */
function lockedKeysNamedIn(configPath: string): string[] {
  try {
    // Read as written, not loaded: loading also needs its policy file, which a purge may have taken already.
    const doc = parseYaml(readFileSync(configPath, "utf8")) as { upstreams?: Record<string, unknown>[] } | null;
    const names = (doc?.upstreams ?? []).flatMap((u) => {
      const record = { ...((u["env"] as Record<string, unknown>) ?? {}), ...((u["headers"] as Record<string, unknown>) ?? {}) };
      const refs = Object.values(record).flatMap((v) => (v && typeof v === "object" && "secret" in v ? [String((v as { secret: unknown }).secret)] : []));
      const oauth = (u["oauth"] as { secret?: unknown } | undefined)?.secret;
      return typeof oauth === "string" ? [...refs, oauth] : refs;
    });
    return [...new Set(names)].sort();
  } catch {
    return [];
  }
}

/**
 * The apps (other than the one being undone) whose settings still have an
 * entry running this toolbox: one whose `-c` names its gateway.yaml.
 */
function appsStillUsing(
  backup: AdoptBackup,
  undoing: ScopeTarget,
  scopeOptions: { cwd?: string; home?: string },
  registryPath: string
): string[] {
  const configs = new Set<string>();
  for (const path of backup.generated) if (basename(path) === "gateway.yaml") configs.add(resolve(path));
  if (backup.registry_id) {
    try {
      const row = readRegistry(registryPath).servers.find((s) => s.id === backup.registry_id);
      if (row) configs.add(resolve(row.config_path));
    } catch {
      /* no registry: only the generated files say which toolbox this is */
    }
  }
  if (configs.size === 0) return [];
  const out: string[] = [];
  for (const target of scopeTargets(scopeOptions)) {
    if (target.scope === undoing.scope) continue;
    try {
      const { servers } = parseServers(readClientConfig(target.scope, scopeOptions).servers, { httpOnly: target.httpOnly });
      const uses = [...servers.values()].some((server) => {
        if (isRemote(server)) return false;
        const i = server.args.indexOf("-c");
        const at = i >= 0 ? server.args[i + 1] : undefined;
        return at !== undefined && configs.has(resolve(dirname(target.path), at));
      });
      if (uses && !out.includes(target.client)) out.push(target.client);
    } catch {
      /* an unreadable file is not evidence either way */
    }
  }
  return out;
}

/**
 * Undoing one adoption.
 *
 * `guarded` is for a caller that did not write the backup it is reading and
 * cannot see it: a backup sits beside the client config, which for a project
 * scope is inside a checkout someone else may have written. Guarded, purge
 * deletes only a gateway.yaml or policy.yaml that still carries adopt's own
 * header, and the registry row goes only if it points at a file this backup
 * generated. The CLI is not guarded, and prints what it did exactly as before.
 */
async function revertEngine(
  options: RevertCommandOptions,
  write: (line: string) => void,
  guarded: boolean
): Promise<AdoptRevertResult> {
  const scopeOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.home !== undefined ? { home: options.home } : {})
  };

  /*
   * Revert reads the backup, so it cannot use the populated-scope heuristic:
   * after adoption the scope holds one entry, and the scope that was adopted
   * is the one with a backup beside it.
   */
  const targets = options.scope
    ? [resolveScope(options.scope, scopeOptions)]
    : scopeTargets(scopeOptions);

  const found = targets.map((target) => ({ target, backup: readBackup(target) })).filter((t) => t.backup);
  if (found.length === 0) {
    throw new AdoptCommandError(
      "found no adoption backup, so there is nothing to revert. Looked beside:\n" +
        targets.map((t) => `  ${t.path}`).join("\n")
    );
  }
  if (found.length > 1) {
    throw new AdoptCommandError(
      "more than one scope has an adoption backup. Pass --scope to say which to revert:\n" +
        found.map((f) => `  --scope ${f.target.scope.padEnd(15)} ${f.target.path} (${f.target.client})`).join("\n")
    );
  }

  const { target, backup } = found[0]!;
  const file = readClientConfig(target.scope, scopeOptions);
  const servers: Record<string, unknown> = { ...file.servers };

  const entry = servers[backup!.gateway_entry_name];
  if (entry === undefined) {
    write(`"${backup!.gateway_entry_name}" is not in ${target.path} any more; restoring the originals anyway.`);
  }

  /*
   * A name taken since adoption is reported rather than clobbered. Whatever is
   * sitting there now is something the user added on purpose, and it is not
   * this command's to overwrite on the way to undoing its own work.
   */
  // The very entry being restored (the app wrote its old list back) needs nothing, and is no collision.
  const collisions = Object.keys(backup!.replaced).filter(
    (name) => servers[name] !== undefined && name !== backup!.gateway_entry_name && !sameJson(servers[name], backup!.replaced[name])
  );
  if (collisions.length > 0) {
    throw new AdoptCommandError(
      `these names were adopted, and ${target.path} now has a different server under each:\n` +
        collisions.map((n) => `  ${n}`).join("\n") +
        `\nRename or remove them first; restoring over them would discard what is there now.`
    );
  }

  delete servers[backup!.gateway_entry_name];
  for (const [name, original] of Object.entries(backup!.replaced)) servers[name] = original;
  const restoredFile = restoreClientConfig(file, servers);
  write(`Restored ${Object.keys(backup!.replaced).length} entr(ies) to ${target.path}`);
  if (restoredFile.how === "bytes") write(`${target.path} is back exactly as it was; its copy was removed.`);
  if (restoredFile.how === "removed") write(`${target.path} did not exist before, so it was removed again.`);
  if (restoredFile.backupLeft) {
    write(`${target.path} changed since, so a copy of it as it was is kept at ${restoredFile.backupLeft}. It holds the old values.`);
  }

  let clientAllowRemoved: AdoptRevertResult["clientAllowRemoved"] = null;
  let clientAllowError: string | null = null;
  if (backup!.client_allow) {
    const { path, rule } = backup!.client_allow;
    try {
      if (removeAllowRule(path, rule)) {
        write(`Removed ${JSON.stringify(rule)} from permissions.allow in ${path}`);
        clientAllowRemoved = { path, rule };
      }
    } catch (err) {
      // The servers are already back. A settings file that can no longer be
      // read is reported, not allowed to fail the undo half-way.
      write(`Could not remove ${JSON.stringify(rule)} from ${path}: ${(err as Error).message}`);
      clientAllowError = (err as Error).message;
    }
  }

  let registryRemoved: string | null = null;
  /*
   * Another app may still run this toolbox: it was adopted from Claude Code
   * and then connected to Claude Desktop from the console, say. Undoing one
   * app's connection takes away that app's entry and nothing else; the
   * toolbox, its files and its console row stay while anything points at it.
   */
  const stillUsedBy = appsStillUsing(backup!, target, scopeOptions, options.registry ?? defaultRegistryPath());
  if (stillUsedBy.length > 0) {
    write(`Kept the toolbox: ${stillUsedBy.join(", ")} still ${stillUsedBy.length === 1 ? "uses" : "use"} it.`);
  }
  /*
   * A backup that generated nothing is a connection made from the console:
   * the gateway existed before it and goes on existing after it, with its own
   * row in the console. Undo takes the app's entry away and nothing else.
   */
  if (backup!.registry_id && backup!.generated.length > 0 && stillUsedBy.length === 0) {
    const registryPath = options.registry ?? defaultRegistryPath();
    const registry = readRegistry(registryPath);
    const generated = new Set(backup!.generated.map((p) => resolve(p)));
    const kept = registry.servers.filter(
      (s) => s.id !== backup!.registry_id || (guarded && !generated.has(resolve(s.config_path)))
    );
    if (kept.length !== registry.servers.length) {
      writeRegistry({ ...registry, servers: kept }, registryPath);
      write(`Removed "${backup!.registry_id}" from ${registryPath}`);
      registryRemoved = backup!.registry_id;
    }
  }

  /*
   * The keys this toolbox kept locked (moved there when it was connected, or
   * typed in since). Undo puts the app's file back as it was and leaves the
   * locked keys alone: another toolbox may use them too. Said, so a copy isn't
   * left behind without a word.
   */
  const keysKept = lockedKeysNamedIn(backup!.generated.find((p) => basename(p) === "gateway.yaml") ?? backup!.config_path);
  const deleted: string[] = [];
  const refusedToDelete: { path: string; why: string }[] = [];
  let leftInPlace: string[] = [];
  if (options.purge && stillUsedBy.length > 0) {
    leftInPlace = [...backup!.generated.filter((p) => existsSync(p))];
    for (const path of leftInPlace) refusedToDelete.push({ path, why: `${stillUsedBy.join(", ")} still uses this toolbox` });
    leftInPlace = [];
  } else if (options.purge) {
    for (const path of backup!.generated) {
      if (!existsSync(path)) continue;
      if (guarded) {
        const name = basename(path);
        if (name !== "gateway.yaml" && name !== "policy.yaml") {
          refusedToDelete.push({ path, why: "it is not a gateway.yaml or policy.yaml" });
          continue;
        }
        if (!isAdoptFile(path)) {
          refusedToDelete.push({ path, why: "it no longer starts with the header adopt writes" });
          continue;
        }
      }
      unlinkSync(path);
      write(`Deleted ${path}`);
      deleted.push(path);
    }
  } else if (backup!.generated.length > 0) {
    write(`Left in place: ${backup!.generated.join(", ")} (--purge deletes them)`);
    leftInPlace = [...backup!.generated];
  }

  const record = backupPath(target);
  if (existsSync(record)) unlinkSync(record);
  tidyProjectBackups(target);
  if (keysKept.length > 0) {
    write(`These keys stay in your locked keys: ${keysKept.join(", ")}. Remove them under Settings & help, Locked keys, if nothing else uses them.`);
  }
  write("Restart the client to pick up the restored servers.");

  return {
    keysKept,
    scope: target.scope,
    client: target.client,
    clientConfigPath: target.path,
    restored: Object.keys(backup!.replaced),
    entryMissing: entry === undefined,
    clientAllowRemoved,
    clientAllowError,
    registryRemoved,
    deleted,
    leftInPlace,
    refusedToDelete,
    backupRemoved: record,
    stillUsedBy,
    fileRestored: restoredFile.how,
    copyLeft: restoredFile.backupLeft
  };
}

export async function runRevertCommand(options: RevertCommandOptions): Promise<void> {
  await revertEngine(options, out(options), false);
}

/** Puts one scope back as it was before adoption. Purge deletes only files adopt wrote. */
export async function adoptRevert(options: Omit<RevertCommandOptions, "write">): Promise<AdoptRevertResult> {
  return revertEngine(options, quiet, true);
}

/** One place a client keeps MCP servers, as found on disk. */
export interface ClientScopeReport {
  readonly scope: Scope;
  readonly client: string;
  readonly path: string;
  readonly where: string;
  readonly exists: boolean;
  /** Entries in the file, the gateway's own included. */
  readonly serverCount: number;
  /** A gateway entry of ours is already there. */
  readonly alreadyAdopted: boolean;
  /** An adoption backup for this scope is beside the file. */
  readonly canRevert: boolean;
  /** Why the file or its backup could not be read, when one could not. */
  readonly error: string | null;
  /**
   * The app looks installed: its config folder is there. A guess, and only
   * used to order and label -- an app with no folder yet can still be
   * connected, since writing the file creates it.
   */
  readonly installed: boolean;
}

/** Whether the app owning this scope looks installed on this computer. */
function looksInstalled(target: ScopeTarget, home: string): boolean {
  if (existsSync(target.path)) return true;
  switch (target.scope) {
    case "user":
    case "local":
      return existsSync(join(home, ".claude"));
    case "junie":
    case "junie-project":
      // Junie's file is in an `mcp` folder of its own, made only when a server is added.
      return existsSync(dirname(dirname(target.path)));
    case "project":
    case "cursor-project":
    case "vscode-project":
    case "antigravity-project":
    case "devin-project":
    case "roo-project":
    case "codex-project":
      // A project file is about the folder, not an installed app.
      return existsSync(dirname(target.path));
    default:
      return existsSync(dirname(target.path));
  }
}

/**
 * Every scope this build knows, and what is in each, without writing.
 *
 * `canRevert` checks the backup's own scope: `local` and `user` share
 * `~/.claude.json`, and so share the one backup file beside it.
 */
export function detectClients(
  options: { cwd?: string; home?: string; entryName?: string; platform?: string } = {}
): ClientScopeReport[] {
  const scopeOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.home !== undefined ? { home: options.home } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {})
  };
  const entryName = options.entryName ?? DEFAULT_ENTRY_NAME;
  const home = options.home ?? homedir();
  return scopeTargets(scopeOptions).map((target) => {
    const base = {
      scope: target.scope,
      client: target.client,
      path: target.path,
      where: target.where,
      installed: looksInstalled(target, home)
    };
    try {
      const file = readClientConfig(target.scope, scopeOptions);
      const { servers } = parseServers(file.servers, { httpOnly: target.httpOnly });
      const backup = readBackup(target);
      return {
        ...base,
        exists: file.exists,
        serverCount: Object.keys(file.servers).length,
        alreadyAdopted: [...servers.entries()].some(([name, server]) => isOurGateway(name, server, entryName)),
        canRevert: backup !== undefined && backup.scope === target.scope,
        error: null
      };
    } catch (err) {
      return { ...base, exists: existsSync(target.path), serverCount: 0, alreadyAdopted: false, canRevert: false, error: (err as Error).message };
    }
  });
}
