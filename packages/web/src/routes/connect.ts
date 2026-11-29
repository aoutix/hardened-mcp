import { existsSync, mkdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { stringify } from "yaml";
import { z } from "zod";
import { AuditLog, readRegistry, writeRegistry, type AuditConfig, type RegistryEntry } from "hmcp-core";
import {
  AdoptCommandError,
  AdoptRefusedError,
  ClientConfigError,
  codexHomeNote,
  UpstreamSchema,
  adoptApply,
  adoptPlan,
  adoptRevert,
  connectClient,
  detectClients,
  emitPolicyYaml,
  isLocalTarget,
  loadGatewayConfig,
  readBackup,
  resolveScope,
  type AdoptLibraryOptions,
  type AdoptionPlan,
  type Scope,
  type Upstream
} from "hmcp-gateway";
import type { ApiOptions } from "../api.js";
import { appServersFor } from "../model/app-servers.js";
import { deleteImportRecord, readImportRecord } from "../model/import-record.js";
import { badRequest, conflict, HttpError, route, unprocessable, type Route } from "../http.js";

/**
 * Connecting the AI apps a person already uses: `hmcp-gateway adopt`, from
 * the console.
 *
 * These are the only console routes that write outside `~/.hmcp`: they edit
 * another program's config. So every path written is one the gateway's own
 * `scopeTargets` resolves for a named scope, plus the generated pair in a
 * validated directory. Nothing here takes a file path to write from the
 * browser beyond `projectDir` and `outDir`, and both are checked to be
 * absolute, plain, existing directories first.
 *
 * The engine is the CLI's own, so a plan here and `adopt` at a terminal can
 * never disagree about what would happen.
 */

const SCOPES = [
  "project",
  "local",
  "user",
  "claude-desktop",
  "cursor-project",
  "cursor-user",
  "vscode-project",
  "vscode-user",
  "windsurf",
  "copilot-cli",
  "antigravity",
  "antigravity-project",
  "devin",
  "devin-project",
  "junie",
  "junie-project",
  "roo-project",
  "codex",
  "codex-project"
] as const;
export const ScopeSchema = z.enum(SCOPES);

/** The scopes whose file lives in a project, so need a project folder to find it. */
const PROJECT_SCOPES = new Set<Scope>([
  "project",
  "local",
  "cursor-project",
  "vscode-project",
  "antigravity-project",
  "devin-project",
  "junie-project",
  "roo-project",
  "codex-project"
]);
/** The client allow rule is a Claude Code permission; the other apps never read it. */
const CLAUDE_CODE_SCOPES = new Set<Scope>(["project", "local", "user"]);

export const LABELS: Record<Scope, string> = {
  project: "Claude Code — this project",
  local: "Claude Code — this project, only you",
  user: "Claude Code — all projects",
  "claude-desktop": "Claude Desktop",
  "cursor-project": "Cursor — this project",
  "cursor-user": "Cursor — all projects",
  "vscode-project": "VS Code — this project",
  "vscode-user": "VS Code — all projects",
  windsurf: "Windsurf (now Devin Desktop; older settings file)",
  // The research notes list ~/.copilot/mcp-config.json as Copilot's portable file, which VS Code's Copilot reads too.
  "copilot-cli": "GitHub Copilot CLI (also used by Copilot in VS Code)",
  antigravity: "Antigravity CLI (formerly Gemini CLI) — all projects",
  "antigravity-project": "Antigravity CLI (formerly Gemini CLI) — this project",
  devin: "Devin Desktop — all projects",
  "devin-project": "Devin Desktop — this project",
  junie: "Junie — all projects",
  "junie-project": "Junie — this project",
  "roo-project": "Roo Code — this project",
  codex: "Codex and the ChatGPT desktop app",
  "codex-project": "Codex — this project (trusted projects only)"
};

const REGISTRY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const AdoptBody = z
  .object({
    scope: ScopeSchema,
    projectDir: z.string().min(1).optional(),
    /** Original name in the client config -> upstream name in the gateway. */
    rename: z.record(z.string().min(1), z.string().min(1)).optional(),
    gatewayName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/).optional(),
    entryName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/).optional(),
    posture: z.enum(["read-only", "approve-writes", "locked"]).optional(),
    mode: z.enum(["observe", "enforce"]).optional(),
    onUnclassified: z.enum(["deny", "approve"]).optional(),
    packs: z.boolean().optional(),
    clientAllow: z.boolean().optional(),
    copyEnv: z.boolean().optional(),
    allowLocalHttp: z.boolean().optional(),
    strictEgress: z.boolean().optional(),
    relativeConfig: z.boolean().optional(),
    outDir: z.string().min(1).optional(),
    register: z.boolean().optional(),
    id: z.string().regex(REGISTRY_ID).optional()
  })
  .strict();
type AdoptBody = z.infer<typeof AdoptBody>;

const ApplyBody = AdoptBody.extend({ confirm: z.literal(true) }).strict();

const RevertBody = z
  .object({
    scope: ScopeSchema,
    projectDir: z.string().min(1).optional(),
    purge: z.boolean(),
    confirm: z.literal(true)
  })
  .strict();

const CreateBody = z
  .object({
    // Also the folder name under ~/.hmcp/gateways, so nothing that could climb out of it.
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "a name is lower-case letters, digits, dashes and underscores"),
    upstreams: z.array(z.unknown()).min(1).max(50),
    posture: z.enum(["read-only", "approve-writes", "locked"]).default("approve-writes"),
    mode: z.enum(["observe", "enforce"]).default("observe"),
    onUnclassified: z.enum(["deny", "approve"]).default("approve"),
    outDir: z.string().min(1).optional(),
    id: z.string().regex(REGISTRY_ID).optional(),
    label: z.string().min(1).max(200).optional(),
    acknowledged: z.object({ loosens: z.literal(true) }).strict().optional()
  })
  .strict();

const AttachBody = z
  .object({
    gatewayId: z.string().regex(REGISTRY_ID),
    scope: ScopeSchema,
    projectDir: z.string().min(1).optional()
  })
  .strict();

/**
 * Where the folders for an app's PATH come from. The machine check supplies
 * them once it is wired in; until then, and when it finds nothing, the
 * console's own PATH stands in -- it is the PATH under which the person's
 * tools were found to work -- minus folders that belong to one project or
 * to npx's cache, which an app started from anywhere must not depend on.
 */
export interface ConnectDeps {
  readonly pathDirs?: () => string[] | Promise<string[]>;
}

export function pathDirsFromEnv(path: string | undefined = process.env["PATH"]): string[] {
  return [
    ...new Set(
      (path ?? "")
        .split(delimiter)
        .filter((d) => d.length > 0 && isAbsolute(d) && !/[\\/](node_modules|_npx)([\\/]|$)/.test(d) && existsSync(d))
    )
  ];
}

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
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
 * A directory named by the browser: absolute, written plainly, and real.
 *
 * "Plainly" because `/a/b/../c` resolves somewhere its text does not say,
 * and a path a person reviews should be the path that is used.
 */
function plainDirectory(raw: string, field: string, mustExist: boolean): string {
  if (raw.includes("\0") || !isAbsolute(raw)) throw unprocessable(`${field} must be an absolute path`);
  if (raw.split(/[\\/]+/).some((part) => part === ".." || part === ".")) {
    throw unprocessable(`${field} must not contain "." or ".." segments`);
  }
  const path = resolve(raw);
  if (!existsSync(path)) {
    if (mustExist) throw unprocessable(`${field} ${path} does not exist`);
    return path;
  }
  if (!statSync(path).isDirectory()) throw unprocessable(`${field} ${path} is not a folder`);
  return path;
}

/**
 * The project folder, defaulting to the console's own working directory --
 * which is what the CLI does with its own, and the folder the console was
 * started from is the likeliest project.
 */
export function projectDirOf(raw: string | null | undefined): string {
  return raw ? plainDirectory(raw, "projectDir", true) : process.cwd();
}

function libraryOptions(body: AdoptBody, options: ApiOptions): AdoptLibraryOptions {
  if (body.clientAllow && !CLAUDE_CODE_SCOPES.has(body.scope)) {
    throw unprocessable(`the client allow rule is a Claude Code setting, and ${LABELS[body.scope]} does not read it`);
  }
  return {
    scope: body.scope,
    cwd: projectDirOf(body.projectDir),
    registry: options.registryPath,
    ...(body.rename ? { rename: body.rename } : {}),
    ...(body.gatewayName ? { name: body.gatewayName } : {}),
    ...(body.entryName ? { entryName: body.entryName } : {}),
    ...(body.posture ? { posture: body.posture } : {}),
    ...(body.mode ? { mode: body.mode } : {}),
    ...(body.onUnclassified ? { onUnclassified: body.onUnclassified } : {}),
    ...(body.packs === false ? { noPacks: true } : {}),
    ...(body.clientAllow !== undefined ? { clientAllow: body.clientAllow } : {}),
    ...(body.copyEnv !== undefined ? { copyEnv: body.copyEnv } : {}),
    ...(body.allowLocalHttp !== undefined ? { allowLocalHttp: body.allowLocalHttp } : {}),
    ...(body.strictEgress !== undefined ? { strictEgress: body.strictEgress } : {}),
    ...(body.relativeConfig !== undefined ? { relativeConfig: body.relativeConfig } : {}),
    ...(body.outDir ? { outDir: plainDirectory(body.outDir, "outDir", false) } : {}),
    ...(body.register !== undefined ? { register: body.register } : {}),
    ...(body.id ? { id: body.id } : {})
  };
}

/* ------------------------------------------------- the report, for a browser */

const KEPT = "[kept secret]";
/** A flag whose next argument (or `=value`) is a credential. */
const SECRET_FLAG = /^--?(api[-_]?key|token|access[-_]?token|password|passwd|secret|client[-_]?secret|auth|authorization|bearer|cookie|credential)s?$/i;
/** An argument that is a credential on its face: a known token prefix, a JWT, or a NAME=value whose name says so. */
const SECRET_VALUE =
  /^(sk|pk|rk)[-_]|^gh[pousr]_|^github_pat_|^xox[abpr]-|^glpat-|^AKIA[0-9A-Z]{12}|^eyJ[\w-]+\.[\w-]+\.|^Bearer\s|^[A-Z0-9_]*(TOKEN|SECRET|KEY|PASSWORD|AUTH)[A-Z0-9_]*=/i;

/**
 * A URL with its userinfo removed and each query value replaced, keeping the
 * parameter names a person needs to recognise it. The fragment goes too: it is
 * where an OAuth redirect leaves a token.
 */
function sanitizeUrl(raw: string, found: Set<string>): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  if (url.username) found.add(decodeURIComponent(url.username));
  if (url.password) found.add(decodeURIComponent(url.password));
  const names: string[] = [];
  for (const [name, value] of url.searchParams) {
    names.push(name);
    if (value) found.add(value);
  }
  if (url.hash.length > 1) found.add(url.hash.slice(1));
  if (!url.username && !url.password && names.length === 0 && url.hash.length <= 1) return raw;
  const query = names.length > 0 ? `?${names.map((n) => `${encodeURIComponent(n)}=${KEPT}`).join("&")}` : "";
  return `${url.protocol}//${url.host}${url.pathname}${query}`;
}

function sanitizeArgs(args: readonly string[], found: Set<string>): string[] {
  return args.map((arg, i) => {
    const eq = /^(--?[^=\s]+)=(.*)$/s.exec(arg);
    if (eq && SECRET_FLAG.test(eq[1]!)) {
      found.add(eq[2]!);
      return `${eq[1]}=${KEPT}`;
    }
    const previous = i > 0 ? args[i - 1]! : "";
    if (SECRET_FLAG.test(previous) || previous === "-k" || SECRET_VALUE.test(arg)) {
      found.add(arg);
      return KEPT;
    }
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) ? sanitizeUrl(arg, found) : arg;
  });
}

/**
 * The adopt report as the console serves it.
 *
 * The CLI prints each server's full command line and address, which is right
 * at a terminal the person owns. A browser is another matter: an API key on a
 * command line, or a token in a query string, would travel in this response.
 * So args and URLs are sanitized here, in the web layer, leaving the CLI's
 * output exactly as it is; and every value taken out is also taken out of any
 * other string in the report -- a probe failure, say, that quotes the address.
 */
function sanitizeReport<T>(report: T): T {
  if (report === null || typeof report !== "object") return report;
  const r = report as { upstreams?: unknown };
  if (!Array.isArray(r.upstreams)) return report;
  const found = new Set<string>();
  const upstreams = r.upstreams.map((u: { args?: readonly string[]; url?: string | null }) => ({
    ...u,
    ...(Array.isArray(u.args) ? { args: sanitizeArgs(u.args, found) } : {}),
    ...(typeof u.url === "string" ? { url: sanitizeUrl(u.url, found) } : {})
  }));
  const secrets = [...found].filter((v) => v.length >= 4 && v !== KEPT).sort((a, b) => b.length - a.length);
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return secrets.reduce((text, secret) => text.split(secret).join(KEPT), value);
    if (Array.isArray(value)) return value.map(scrub);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    }
    return value;
  };
  return scrub({ ...report, upstreams }) as T;
}

/** The engine's refusals, as the console's error shape. */
function asHttp(err: unknown): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof AdoptRefusedError) {
    // The message is scrubbed with the report, since it quotes the report's blocking reasons.
    const { message, ...report } = sanitizeReport({ ...err.report, message: err.message });
    throw unprocessable(message, { blocking: report.blocking, report });
  }
  if (err instanceof AdoptCommandError || err instanceof ClientConfigError) throw unprocessable(err.message);
  throw err;
}

/** The gateway's own audit log, or null when its config does not load or keeps none. */
export function gatewayAudit(configPath: string, actor: string): AuditLog | null {
  try {
    const { policy } = loadGatewayConfig(configPath);
    if (!policy.audit.enabled) return null;
    return new AuditLog({ config: policy.audit as AuditConfig, actor, component: "hmcp-web", cwd: dirname(configPath) });
  } catch {
    return null;
  }
}

/** Appends one record, and turns a failure into a warning: the change itself already happened. */
export function record(log: AuditLog | null, entry: Parameters<AuditLog["appendStrict"]>[0]): string | null {
  if (!log) return "this gateway keeps no activity log, so the change was not recorded there";
  try {
    log.appendStrict(entry);
    return null;
  } catch (err) {
    return `the change was made but the activity log record failed: ${(err as Error).message}`;
  }
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`.slice(0, 64);
  return candidate;
}

/** Drops the keys `UpstreamSchema` filled with nothing, so the file says only what was chosen. */
function prune(upstream: Upstream): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(upstream)) {
    if (Array.isArray(value) && value.length === 0) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;
    if (key === "credential_passthrough" && (value as { enabled?: boolean }).enabled === false) continue;
    out[key] = value;
  }
  return out;
}

/** Whether a value in env or headers is written as itself rather than as a locked-key reference. */
function hasLiteral(upstream: Upstream): boolean {
  const values = Object.values(upstream.transport === "stdio" ? upstream.env : upstream.headers);
  return values.some((v) => typeof v === "string");
}

/** A path with every existing folder on it resolved, so one file is always spelled one way. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), path.slice(dirname(path).length + 1));
    } catch {
      return path;
    }
  }
}

/**
 * Drops a project scope that is the very file of an all-projects scope: with
 * the project folder at the home folder, "Cursor — this project" and "Cursor —
 * all projects" are both `~/.cursor/mcp.json`, and offering both would act
 * twice on one file. Claude Code's "local" lives inside `~/.claude.json` by
 * design and is not a duplicate.
 */
function withoutSameFile<T extends { scope: Scope; path: string }>(clients: readonly T[]): T[] {
  const shared = new Set(clients.filter((c) => !PROJECT_SCOPES.has(c.scope)).map((c) => realPath(c.path)));
  return clients.filter((c) => c.scope === "local" || !PROJECT_SCOPES.has(c.scope) || !shared.has(realPath(c.path)));
}

export function connectRoutes(options: ApiOptions, deps: ConnectDeps = {}): Route[] {
  return [
    route("GET", "/api/v1/connect/clients", (ctx) => {
      const projectDir = projectDirOf(ctx.query.get("projectDir"));
      return {
        projectDir,
        clients: withoutSameFile(detectClients({ cwd: projectDir })).map((c) => ({
          ...c,
          // Codex's folder moved by CODEX_HOME, which the ChatGPT desktop app may not follow: said on the card.
          label: codexHomeNote(c) ? `${LABELS[c.scope]} (${codexHomeNote(c)})` : LABELS[c.scope],
          projectScoped: PROJECT_SCOPES.has(c.scope),
          /*
           * An app with no servers yet can still be connected to a toolbox
           * made here: that is the whole of `attach`. Only a config file that
           * cannot be read stops it, and then `error` says why.
           */
          canAttach: c.error === null,
          /*
           * The app's own servers, and what "Bring in servers" can do with
           * them. Names only; `serverCount` stays the raw count of entries in
           * the file (the toolbox's own included), as older pages read it.
           */
          ...appServersFor(c.scope, projectDir, options.registryPath)
        }))
      };
    }),

    /** A dry run. Starts each server once to ask what it offers, and writes nothing to any config. */
    route("POST", "/api/v1/connect/plan", async (ctx) => {
      const body = parse(AdoptBody, ctx.body);
      try {
        return sanitizeReport(await adoptPlan(libraryOptions(body, options)));
      } catch (err) {
        asHttp(err);
      }
    }),

    route("POST", "/api/v1/connect/apply", async (ctx) => {
      const body = parse(ApplyBody, ctx.body);
      const { confirm: _confirm, ...adopt } = body;
      const lib = libraryOptions(adopt, options);
      // Checked first so a taken id costs nothing; the engine would refuse it
      // only after writing the gateway's files.
      if (adopt.id && adopt.register !== false && readRegistry(options.registryPath).servers.some((s) => s.id === adopt.id)) {
        throw conflict(`a server with id "${adopt.id}" is already registered`);
      }

      let result;
      try {
        result = await adoptApply(lib);
      } catch (err) {
        asHttp(err);
      }
      const applied = result.applied!;
      const configPath = applied.configPath;
      const warning = configPath
        ? record(gatewayAudit(configPath, ctx.actor), {
            tool: "(connect)",
            effect: null,
            decision: "allow",
            rule_id: "connect.apply",
            reason:
              `${result.client} (${result.scope}) connected through this gateway via the console by ${ctx.actor}: ` +
              `${applied.replaced.length} server(s) replaced in ${applied.clientConfigPath}` +
              (applied.clientAllowAdded ? `; client allow rule ${applied.clientAllowAdded.rule} added` : ""),
            outcome: "completed",
            args_redacted: {
              scope: result.scope,
              client_config: applied.clientConfigPath,
              replaced: [...applied.replaced],
              registry_id: applied.registryId,
              mode: result.starting?.mode ?? null,
              client_allow: applied.clientAllowAdded?.rule ?? null
            }
          })
        : null;
      return { ...sanitizeReport(result), registryId: applied.registryId, warning };
    }),

    route("POST", "/api/v1/connect/revert", async (ctx) => {
      const body = parse(RevertBody, ctx.body);
      const cwd = projectDirOf(body.projectDir);
      const found = detectClients({ cwd }).find((c) => c.scope === body.scope)!;
      if (!found.canRevert) {
        throw unprocessable(
          found.error ?? `There is nothing to undo for ${LABELS[body.scope]}: it was not connected from here.`
        );
      }
      // Opened before reverting, because purging deletes the config that names the log.
      const backup = readBackup(resolveScope(body.scope, { cwd }));
      // A connection made with attach generated nothing; its gateway is found by its console row.
      const generatedConfig =
        backup?.generated.find((p) => p.endsWith("gateway.yaml")) ??
        (backup?.registry_id
          ? readRegistry(options.registryPath).servers.find((s) => s.id === backup.registry_id)?.config_path
          : undefined);
      const log = generatedConfig ? gatewayAudit(generatedConfig, ctx.actor) : null;

      const target = resolveScope(body.scope, { cwd });
      const imported = readImportRecord(options.registryPath, target);

      let result;
      try {
        result = await adoptRevert({ scope: body.scope, cwd, purge: body.purge, registry: options.registryPath });
      } catch (err) {
        asHttp(err);
      }
      /*
       * Servers brought in from the app were in the undo record's `replaced`
       * map, so they are back in the app now. Their copies in the toolbox
       * stay -- the toolbox is the console's, and other apps may use them --
       * and the record of the import goes, since there is nothing left in the
       * app for its Undo to put back.
       */
      deleteImportRecord(options.registryPath, target);
      const importedKept = (imported?.items ?? []).filter((i) => i.added).map((i) => i.upstream);
      const warning = record(log, {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.revert",
        reason:
          `${result.client} (${result.scope}) disconnected from this gateway via the console by ${ctx.actor}: ` +
          `${result.restored.length} server(s) restored to ${result.clientConfigPath}` +
          (body.purge ? `; ${result.deleted.length} generated file(s) deleted` : ""),
        outcome: "completed",
        args_redacted: {
          scope: result.scope,
          client_config: result.clientConfigPath,
          restored: [...result.restored],
          deleted: [...result.deleted],
          registry_removed: result.registryRemoved
        }
      });
      return {
        ...result,
        importedKept,
        ...(importedKept.length > 0
          ? { importedNote: `The servers you brought in stay in your toolbox too (${importedKept.join(", ")}). Remove them there if the app should be the only one running them.` }
          : {}),
        warning
      };
    }),

    /**
     * Put a toolbox made here into an AI app: one entry added beside the
     * app's own servers. Undo (`/connect/revert`) takes the entry away again
     * and leaves the toolbox alone.
     */
    route("POST", "/api/v1/connect/attach", async (ctx) => {
      const body = parse(AttachBody, ctx.body);
      const entry = readRegistry(options.registryPath).servers.find((s) => s.id === body.gatewayId);
      if (!entry) throw unprocessable(`there is no toolbox called "${body.gatewayId}"`);
      if (entry.kind !== "gateway") throw unprocessable(`"${body.gatewayId}" is not a toolbox, so an app cannot be connected to it`);
      const configPath = resolve(entry.config_path);
      const cwd = projectDirOf(body.projectDir);
      let pathDirs: string[] = [];
      try {
        pathDirs = (await deps.pathDirs?.()) ?? [];
      } catch {
        // The machine check failing is no reason to refuse; the defaults below still apply.
      }
      if (pathDirs.length === 0) pathDirs = pathDirsFromEnv();

      let result;
      try {
        result = await connectClient({
          scope: body.scope,
          cwd,
          home: homedir(),
          gatewayConfigPath: configPath,
          pathDirs,
          registryId: entry.id
        });
      } catch (err) {
        asHttp(err);
      }
      const warning = result.alreadyConnected
        ? null
        : record(gatewayAudit(configPath, ctx.actor), {
            tool: "(connect)",
            effect: null,
            decision: "allow",
            rule_id: "connect.attach",
            reason: `${LABELS[body.scope]} connected to this gateway via the console by ${ctx.actor}, as "${result.entryName}" in ${result.configPath}`,
            outcome: "completed",
            args_redacted: { scope: body.scope, client_config: result.configPath, entry: result.entryName, registry_id: entry.id }
          });
      return {
        configPath: result.configPath,
        entryName: result.entryName,
        backupPath: result.backupPath,
        alreadyConnected: result.alreadyConnected,
        restartHint: result.restartHint,
        ...(warning ? { warning } : {})
      };
    }),

    /** A gateway from nothing: a name and the servers it fronts. */
    route("POST", "/api/v1/gateways", (ctx) => {
      const body = parse(CreateBody, ctx.body);

      const upstreams: Upstream[] = [];
      const problems: { path: string; message: string }[] = [];
      body.upstreams.forEach((raw, index) => {
        const result = UpstreamSchema.safeParse(raw);
        if (result.success) upstreams.push(result.data);
        else for (const i of result.error.issues) problems.push({ path: `upstreams.${index}.${i.path.join(".")}`, message: i.message });
      });
      if (problems.length > 0) throw unprocessable("a connected server is not valid", problems);
      const names = upstreams.map((u) => u.name);
      const twice = names.find((n, i) => names.indexOf(n) !== i);
      if (twice) throw unprocessable(`two connected servers are both called "${twice}"`);

      const dir = body.outDir ? plainDirectory(body.outDir, "outDir", false) : join(homedir(), ".hmcp", "gateways", body.name);
      const configPath = join(dir, "gateway.yaml");
      const policyPath = join(dir, "policy.yaml");
      for (const path of [configPath, policyPath]) {
        if (existsSync(path)) throw conflict(`${path} already exists; choose another name or folder`);
      }

      const reg = readRegistry(options.registryPath);
      const taken = new Set(reg.servers.map((s) => s.id));
      if (body.id && taken.has(body.id)) throw conflict(`a server with id "${body.id}" is already registered`);
      const id = body.id ?? uniqueId(body.name, taken);

      // A `{ secret }` reference is a name, not a value, so only literals earn the warning.
      const literals = upstreams.some(hasLiteral);
      const hosts = upstreams.flatMap((u) => (u.transport === "http" ? [new URL(u.url).hostname] : []));
      /*
       * A server on this computer or the local network is reachable only with
       * the private-address protections off, for every HTTP server of this
       * gateway. That is a loosening, so it is confirmed like any other.
       */
      const local = hosts.filter((h) => isLocalTarget(h));
      if (local.length > 0 && !body.acknowledged?.loosens) {
        throw unprocessable(
          `a server is on this computer or the local network (${[...new Set(local)].join(", ")}), which needs the ` +
            `protection against reaching private addresses switched off for this toolbox`,
          {
            needs: "loosens",
            loosens: [
              `allow connections to this computer and the local network (${[...new Set(local)].join(", ")})`,
              "allow plain http:// and bare IP addresses"
            ]
          }
        );
      }
      const plan: AdoptionPlan = {
        upstreams: upstreams.map((upstream) => ({ upstream, originalName: upstream.name, warnings: [] })),
        skipped: [],
        gatewayEnv: {},
        egressAllow: [...new Set(hosts)].sort(),
        egressNeedsLocalHttp: local.length > 0,
        secretsOnDisk: literals,
        nameMap: new Map(),
        malformed: []
      };

      const gatewayYaml = [
        "# Created in the hardened-mcp console. policy.yaml beside this file decides",
        "# what each tool may do.",
        ...(literals
          ? ["#", "# A value set in env or headers below is stored here as written. If it is a", "# credential, do not share or commit this file."]
          : []),
        "",
        stringify(
          { version: 1, name: body.name, policy: "./policy.yaml", upstreams: upstreams.map(prune), on_injection: "strip", namespace: true },
          { lineWidth: 0 }
        )
      ].join("\n");
      const policyYaml = emitPolicyYaml(plan, {
        name: body.name,
        posture: body.posture,
        enforcement: body.mode,
        onUnclassified: body.onUnclassified
      })
        .replace("# Generated by `hmcp-gateway adopt`.", "# Created in the hardened-mcp console.")
        .replace(`\nname: ${body.name}-adopted\n`, `\nname: ${body.name}\n`);

      const createdDir = !existsSync(dir);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        // `wx`: a file that appeared since the check above is still not overwritten.
        writeFileSync(configPath, gatewayYaml, { encoding: "utf8", mode: 0o600, flag: "wx" });
        writeFileSync(policyPath, policyYaml, { encoding: "utf8", mode: 0o600, flag: "wx" });
        loadGatewayConfig(configPath);
      } catch (err) {
        for (const path of [configPath, policyPath]) if (existsSync(path)) unlinkSync(path);
        if (createdDir) rmSync(dir, { recursive: true, force: true });
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw conflict(`${(err as Error).message}; nothing was written`);
        throw unprocessable(`the gateway could not be written: ${(err as Error).message}`);
      }

      const entry: RegistryEntry = {
        id,
        kind: "gateway",
        label: body.label ?? body.name,
        config_path: configPath,
        added_at: new Date().toISOString()
      };
      writeRegistry({ ...reg, servers: [...reg.servers, entry] }, options.registryPath);

      const warning = record(gatewayAudit(configPath, ctx.actor), {
        tool: "(connect)",
        effect: null,
        decision: "allow",
        rule_id: "connect.create",
        reason: `gateway "${body.name}" created via the console by ${ctx.actor}, fronting ${names.join(", ")}`,
        outcome: "completed",
        args_redacted: { name: body.name, upstreams: names, mode: body.mode, posture: body.posture, registry_id: id }
      });
      return {
        id,
        configPath,
        policyPath,
        warnings: literals ? ["A value set in env or headers is stored in gateway.yaml as written."] : [],
        warning
      };
    })
  ];
}
