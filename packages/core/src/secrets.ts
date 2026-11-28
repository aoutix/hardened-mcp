import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { assertPrivateFile, withFileLock } from "./file-lock.js";

/**
 * The locked-keys file: `~/.hmcp/secrets.json`, mode 0600.
 *
 * gateway.yaml never holds a key the console wrote. It holds a reference,
 * `{ secret: "github_token" }`, and the value lives here, readable only by the
 * owner. That makes gateway.yaml safe to share, back up or paste into a bug
 * report, and it gives sign-in (OAuth) tokens -- which rotate -- somewhere to
 * be rewritten without touching the gateway's config.
 *
 * Several gateway processes read this file at once (each AI app starts its
 * own), and OAuth refresh rewrites it, so every write is taken under a lock
 * and re-reads the file after taking it.
 *
 * CONTRACT (phase 0). Types and signatures are fixed; the bodies of
 * `SecretStore` are implemented by workstream A.
 */

export const SECRET_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const SecretNameSchema = z.string().regex(SECRET_NAME, "a key name must be lower-case letters, digits, _ . or -");

/** A reference to a stored value, as it appears in gateway.yaml. */
export const SecretRefSchema = z
  .object({
    secret: SecretNameSchema,
    /** Text put before the value, such as "Bearer ". */
    prefix: z.string().max(32).optional()
  })
  .strict();
export type SecretRef = z.infer<typeof SecretRefSchema>;

/** An env or header value: a literal string (as before), or a reference. */
export const SecretValueSchema = z.union([z.string(), SecretRefSchema]);
export type SecretValue = z.infer<typeof SecretValueSchema>;

export const isSecretRef = (v: unknown): v is SecretRef =>
  typeof v === "object" && v !== null && typeof (v as { secret?: unknown }).secret === "string";

export interface OAuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  scopes_supported?: string[];
}

export interface OAuthClientRegistration {
  client_id: string;
  client_secret?: string;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
}

export interface OAuthTokens {
  access_token: string;
  token_type: string;
  refresh_token?: string;
  /** Epoch milliseconds. */
  expires_at?: number;
  scope?: string;
}

export type OAuthStatus = "signed-in" | "needs-sign-in";

export interface SecretValueEntry {
  kind: "value";
  value: string;
  label?: string;
  created_at: string;
  updated_at: string;
}

export interface SecretOAuthEntry {
  kind: "oauth";
  label?: string;
  created_at: string;
  updated_at: string;
  /** The MCP server this sign-in is for. */
  server_url: string;
  /** RFC 8707 resource indicator sent with every token request. */
  resource?: string;
  scopes?: string[];
  authorization_server: string;
  metadata: OAuthServerMetadata;
  client: OAuthClientRegistration;
  tokens?: OAuthTokens;
  status: OAuthStatus;
  last_error?: string;
}

export type SecretEntry = SecretValueEntry | SecretOAuthEntry;

export interface SecretsFileV1 {
  version: 1;
  secrets: Record<string, SecretEntry>;
}

/** What may be shown about a secret: never its value or tokens. */
export interface SecretSummary {
  name: string;
  kind: SecretEntry["kind"];
  label?: string;
  /** oauth only. */
  status?: OAuthStatus;
  /** oauth only: when the current access token expires, epoch ms. */
  expires_at?: number;
  /** oauth only: the MCP server URL. */
  server_url?: string;
  updated_at: string;
}

/** Plain-words failures. `name` is the secret's name, never its value. */
export class SecretMissing extends Error {
  constructor(readonly secretName: string) {
    super(`the locked key "${secretName}" is not in the locked-keys file`);
    this.name = "SecretMissing";
  }
}

export class SecretsFileExposed extends Error {
  constructor(readonly path: string) {
    super(
      `the locked-keys file ${path} can be read by other people on this computer. ` +
        `Make it private (chmod 600 "${path}") and try again.`
    );
    this.name = "SecretsFileExposed";
  }
}

export class SecretsFileBroken extends Error {
  constructor(readonly path: string, reason: string) {
    super(`the locked-keys file ${path} could not be read: ${reason}`);
    this.name = "SecretsFileBroken";
  }
}

/** A comparable stamp of the file, for watchers. `null` when it does not exist. */
export type FileStamp = { mtimeMs: number; size: number; ino: number } | null;

export function defaultSecretsPath(): string {
  return process.env.HMCP_SECRETS_FILE || join(homedir(), ".hmcp", "secrets.json");
}

/* ------------------------------------------------------------ file format */

/*
 * The file is validated on every read, because it is written by more than one
 * process and may have been edited by hand. Unknown keys are kept rather than
 * stripped (`loose`), so a file written by a newer build survives being
 * rewritten by this one.
 */
const OAuthServerMetadataSchema = z
  .object({
    issuer: z.string(),
    authorization_endpoint: z.string(),
    token_endpoint: z.string(),
    registration_endpoint: z.string().optional(),
    token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
    scopes_supported: z.array(z.string()).optional()
  })
  .loose();

const OAuthClientRegistrationSchema = z
  .object({
    client_id: z.string(),
    client_secret: z.string().optional(),
    client_secret_expires_at: z.number().optional(),
    redirect_uris: z.array(z.string()),
    token_endpoint_auth_method: z.string().optional()
  })
  .loose();

const OAuthTokensSchema = z
  .object({
    access_token: z.string(),
    token_type: z.string(),
    refresh_token: z.string().optional(),
    expires_at: z.number().optional(),
    scope: z.string().optional()
  })
  .loose();

const SecretValueEntrySchema = z
  .object({
    kind: z.literal("value"),
    value: z.string(),
    label: z.string().optional(),
    created_at: z.string(),
    updated_at: z.string()
  })
  .loose();

const SecretOAuthEntrySchema = z
  .object({
    kind: z.literal("oauth"),
    label: z.string().optional(),
    created_at: z.string(),
    updated_at: z.string(),
    server_url: z.string(),
    resource: z.string().optional(),
    scopes: z.array(z.string()).optional(),
    authorization_server: z.string(),
    metadata: OAuthServerMetadataSchema,
    client: OAuthClientRegistrationSchema,
    tokens: OAuthTokensSchema.optional(),
    status: z.enum(["signed-in", "needs-sign-in"]),
    last_error: z.string().optional()
  })
  .loose();

const SecretEntrySchema = z.discriminatedUnion("kind", [SecretValueEntrySchema, SecretOAuthEntrySchema]);

const SecretsFileSchema = z
  .object({
    version: z.literal(1),
    // Keys checked against the name rule, which also keeps `__proto__` and
    // friends out of the record.
    secrets: z.record(SecretNameSchema, SecretEntrySchema)
  })
  .loose();

/**
 * Where a zod failure went wrong, without the value. Zod's messages name types
 * and options, not the data, but the path is all a person needs to find the
 * line -- and it is a secret's *name* at most.
 */
function describeIssues(error: z.ZodError): string {
  const first = error.issues.slice(0, 3).map((i) => {
    const at = i.path.map(String).join(".") || "(top level)";
    return `${at}: ${i.message}`;
  });
  return first.join("; ");
}

const emptyFile = (): SecretsFileV1 => ({ version: 1, secrets: {} });

/**
 * The store. Every read goes to disk (the file is small, and another process
 * may have just refreshed a token); every write is locked, re-read, atomic.
 */
export class SecretStore {
  readonly path: string;
  constructor(path?: string) {
    this.path = path ?? defaultSecretsPath();
  }

  /** Names and kinds only. A missing file is an empty list. */
  list(): SecretSummary[] {
    const file = this.read();
    return Object.keys(file.secrets)
      .sort()
      .map((name) => summarize(name, file.secrets[name]!));
  }

  get(name: string): SecretEntry | undefined {
    const secrets = this.read().secrets;
    return Object.hasOwn(secrets, name) ? secrets[name] : undefined;
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  /**
   * The value a reference stands for, with its prefix. A `value` entry gives
   * its value; an `oauth` entry gives its current access token (no refresh --
   * that is the token source's job). Throws SecretMissing.
   */
  resolve(ref: SecretRef): string {
    const entry = this.get(ref.secret);
    if (!entry) throw new SecretMissing(ref.secret);
    const raw = entry.kind === "value" ? entry.value : entry.tokens?.access_token;
    // A sign-in with no token yet is as missing as a key never stored: there is
    // nothing to send, and sending the prefix alone would be a wrong credential.
    if (raw === undefined || raw === "") throw new SecretMissing(ref.secret);
    return `${ref.prefix ?? ""}${raw}`;
  }

  set(name: string, entry: SecretEntry): void {
    checkName(name);
    const valid = checkEntry(name, entry);
    this.locked(() => {
      const file = this.read();
      file.secrets[name] = valid;
      this.write(file);
    });
  }

  delete(name: string): boolean {
    return this.locked(() => {
      const file = this.read();
      if (!Object.hasOwn(file.secrets, name)) return false;
      delete file.secrets[name];
      this.write(file);
      return true;
    });
  }

  /** Read-modify-write under the lock; `fn` sees the freshly re-read entry. */
  update(name: string, fn: (current: SecretEntry | undefined) => SecretEntry | undefined): SecretEntry | undefined {
    checkName(name);
    return this.locked(() => {
      const file = this.read();
      const had = Object.hasOwn(file.secrets, name);
      // A copy, so a callback that mutates what it was given and then throws
      // leaves nothing half-changed behind.
      const current = had ? (structuredClone(file.secrets[name]) as SecretEntry) : undefined;
      const next = fn(current);
      if (next === undefined) {
        if (had) {
          delete file.secrets[name];
          this.write(file);
        }
        return undefined;
      }
      file.secrets[name] = checkEntry(name, next);
      this.write(file);
      return file.secrets[name];
    });
  }

  stamp(): FileStamp {
    try {
      const s = statSync(this.path);
      return { mtimeMs: s.mtimeMs, size: s.size, ino: Number(s.ino) };
    } catch {
      return null;
    }
  }

  /* ------------------------------------------------------------ private */

  private locked<T>(fn: () => T): T {
    this.ensureDir();
    return withFileLock(this.path, fn, { what: "the locked-keys file" });
  }

  /** `~/.hmcp`, private to its owner, when it does not exist yet. An existing one is left as it is. */
  private ensureDir(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
  }

  private read(): SecretsFileV1 {
    let text: string;
    try {
      // Checked before the read, so an exposed file's contents are never
      // loaded into a process that is about to refuse them.
      assertPrivateFile(this.path, { error: (path) => new SecretsFileExposed(path) });
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
      if (err instanceof SecretsFileExposed) throw err;
      throw new SecretsFileBroken(this.path, (err as Error).message);
    }
    if (text.trim() === "") return emptyFile();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      /*
       * Never the parser's message: V8 quotes the text around the fault, and
       * in this file the text around any fault is somebody's key.
       */
      throw new SecretsFileBroken(this.path, "it is not valid JSON");
    }
    const parsed = SecretsFileSchema.safeParse(raw);
    if (!parsed.success) throw new SecretsFileBroken(this.path, describeIssues(parsed.error));
    return parsed.data as SecretsFileV1;
  }

  /**
   * A temporary file at 0600 beside the real one, flushed, then renamed over
   * it. A reader sees the old file or the new one, never half of either, and
   * the new one is private from the first byte it holds.
   */
  private write(file: SecretsFileV1): void {
    const dir = dirname(this.path);
    const tmp = join(dir, `.${basename(this.path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(file, null, 2)}\n`);
      fsyncSync(fd);
    } catch (err) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw err;
    }
    closeSync(fd);
    try {
      // `open`'s mode is filtered through the umask; a umask can only remove
      // bits, but say 0600 explicitly rather than rely on that.
      if (process.platform !== "win32") chmodSync(tmp, 0o600);
      renameSync(tmp, this.path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}

function checkName(name: string): void {
  const result = SecretNameSchema.safeParse(name);
  if (!result.success) throw new Error(`"${name}" cannot be a locked key's name: ${result.error.issues[0]!.message}`);
}

function checkEntry(name: string, entry: SecretEntry): SecretEntry {
  const result = SecretEntrySchema.safeParse(entry);
  // The issue's path and message, never the entry: it may carry the value.
  if (!result.success) throw new Error(`the locked key "${name}" is not valid: ${describeIssues(result.error)}`);
  return result.data as SecretEntry;
}

function summarize(name: string, entry: SecretEntry): SecretSummary {
  // Built field by field rather than by removing fields, so nothing added to
  // an entry later can reach a summary without being named here.
  const out: SecretSummary = { name, kind: entry.kind, updated_at: entry.updated_at };
  if (entry.label !== undefined) out.label = entry.label;
  if (entry.kind === "oauth") {
    out.status = entry.status;
    out.server_url = entry.server_url;
    if (entry.tokens?.expires_at !== undefined) out.expires_at = entry.tokens.expires_at;
  }
  return out;
}

/**
 * Turn an env/header record into plain strings. Literals pass through; a
 * reference needs a store and throws SecretMissing when absent. Used by the
 * gateway at connect time and by the console's "Test it" -- nowhere else.
 */
export function resolveSecretRecord(record: Record<string, SecretValue>, store?: SecretStore): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") out[key] = value;
    else if (!store) throw new SecretMissing(value.secret);
    else out[key] = store.resolve(value);
  }
  return out;
}

/** The secret names a record refers to. */
export function secretRefsIn(record: Record<string, SecretValue> | undefined): string[] {
  if (!record) return [];
  return Object.values(record)
    .filter(isSecretRef)
    .map((r) => r.secret);
}
