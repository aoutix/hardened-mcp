/**
 * Redaction runs before anything is written to the audit log or shown in an
 * approval prompt. The same patterns back scanner rule HMCP004, which looks for
 * secrets that leaked into an API spec.
 */

import { setOwn } from "./canonical.js";

/** Argument/field names whose values are never recorded. */
export const SECRET_KEY_PATTERN =
  /(^|[_\-.])(pass|passwd|password|passwords|passphrase|pwd|secret|secrets|token|tokens|apikey|api_key|accesskey|access_key|authorization|auth|credential|credentials|privatekey|private_key|session|sessionid|cookie|bearer|signature|otp|pin|ssn|cardnumber|card_number|creditcard|credit_card|cvv|cvc|client_secret|refresh_token|id_token|code_verifier)([_\-.]|$)/i;

/**
 * A key with its camelCase boundaries spelled out: `userPassword` becomes
 * `user_Password`, `AWSSecretAccessKey` becomes `AWS_Secret_Access_Key`.
 *
 * The pattern above looks for a secret word set off by a separator, and
 * camelCase has none. Most JSON APIs use it, so without this `password` was
 * redacted and `userPassword` was written to the audit log in clear.
 */
function withWordBreaks(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

/** True when an argument or field name says its value is a secret. */
export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key) || SECRET_KEY_PATTERN.test(withWordBreaks(key));
}

export interface SecretPattern {
  readonly id: string;
  readonly label: string;
  readonly regex: RegExp;
}

/**
 * Value shapes that are secrets regardless of the key they sit under. Ordered
 * most-specific first so the reported label is the useful one.
 */
export const SECRET_VALUE_PATTERNS: readonly SecretPattern[] = [
  { id: "private-key", label: "pem private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  // The gateway's own sign-in secrets: access and refresh tokens, authorization
  // codes, app secrets. Exactly 43 characters after the prefix. No leading \b, so
  // one glued to a word (`token=x_hmcp_at_...`) is still caught.
  { id: "hmcp-token", label: "hardened-mcp token", regex: /hmcp_(?:at|rt|ac|cs)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/ },
  { id: "aws-access-key", label: "aws access key id", regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/ },
  { id: "github-token", label: "github token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { id: "github-pat", label: "github fine-grained pat", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { id: "slack-token", label: "slack token", regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "google-api-key", label: "google api key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "stripe-key", label: "stripe secret key", regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { id: "anthropic-key", label: "anthropic-style key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "openai-key", label: "openai-style key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: "jwt", label: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { id: "basic-auth-url", label: "credentials in url", regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i },
  { id: "bearer-header", label: "bearer header", regex: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/ },
  {
    id: "high-entropy-hex",
    label: "long hex string",
    // Requires both a digit and a letter: a real hash or token has both, while
    // a long run of one repeated character is almost never a secret.
    regex: /\b(?=[0-9a-fA-F]{40,}\b)(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{40,}\b/
  }
];

export interface SecretHit {
  readonly patternId: string;
  readonly label: string;
  readonly match: string;
}

/** Finds secret-shaped substrings. Used by the scanner; returns [] for clean text. */
export function findSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const p of SECRET_VALUE_PATTERNS) {
    const m = p.regex.exec(text);
    if (m) hits.push({ patternId: p.id, label: p.label, match: m[0] });
  }
  return hits;
}

export interface RedactOptions {
  /** Extra key names (exact, case-insensitive) to redact. */
  readonly extraKeys?: readonly string[];
  /** Strings longer than this are truncated. */
  readonly maxStringLength?: number;
  /** Depth beyond which subtrees collapse to a marker. */
  readonly maxDepth?: number;
  /** Arrays longer than this are truncated. */
  readonly maxArrayLength?: number;
}

const DEFAULTS = { maxStringLength: 512, maxDepth: 12, maxArrayLength: 100 };

function isSecretKey(key: string, extra: ReadonlySet<string>): boolean {
  return extra.has(key.toLowerCase()) || isSecretKeyName(key);
}

function redactString(value: string, maxLen: number): string {
  for (const p of SECRET_VALUE_PATTERNS) {
    if (p.regex.test(value)) return `[redacted:${p.id}]`;
  }
  if (value.length > maxLen) {
    return `${value.slice(0, maxLen)}…[truncated ${value.length - maxLen} chars]`;
  }
  return value;
}

/**
 * Deep copy with secrets removed. Never mutates the input, tolerates cycles,
 * and always returns something JSON-serializable - it sits on the path to the
 * audit log, so it must not be able to throw.
 */
export function redact(value: unknown, options: RedactOptions = {}): unknown {
  const maxStringLength = options.maxStringLength ?? DEFAULTS.maxStringLength;
  const maxDepth = options.maxDepth ?? DEFAULTS.maxDepth;
  const maxArrayLength = options.maxArrayLength ?? DEFAULTS.maxArrayLength;
  const extra = new Set((options.extraKeys ?? []).map((k) => k.toLowerCase()));
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || node === undefined) return node ?? null;
    const t = typeof node;
    if (t === "string") return redactString(node as string, maxStringLength);
    if (t === "number") return Number.isFinite(node as number) ? node : String(node);
    if (t === "boolean") return node;
    if (t === "bigint") return (node as bigint).toString();
    if (t === "function" || t === "symbol") return `[${t}]`;
    if (node instanceof Date) return node.toISOString();
    if (depth >= maxDepth) return "[redacted:max-depth]";

    const obj = node as object;
    if (seen.has(obj)) return "[redacted:circular]";
    seen.add(obj);

    try {
      if (Array.isArray(node)) {
        const items = node.slice(0, maxArrayLength).map((v) => walk(v, depth + 1));
        if (node.length > maxArrayLength) items.push(`[truncated ${node.length - maxArrayLength} items]`);
        return items;
      }
      if (node instanceof Map) return walk(Object.fromEntries(node), depth);
      if (node instanceof Set) return walk([...node], depth);

      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
        // Not `out[key] = …`: a `__proto__` key has to survive into what a
        // reviewer is shown. See `setOwn`.
        setOwn(out, key, isSecretKey(key, extra) ? "[redacted:key]" : walk(v, depth + 1));
      }
      return out;
    } finally {
      seen.delete(obj);
    }
  };

  return walk(value, 0);
}

/** Convenience wrapper for argument objects. */
export function redactArgs(
  args: Record<string, unknown> | undefined,
  extraKeys: readonly string[] = []
): Record<string, unknown> {
  const result = redact(args ?? {}, { extraKeys });
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

/** The longest piece of free text kept in a record. */
const MAX_TEXT_LENGTH = 2000;

/** Shorter than this and a value is too likely to be an ordinary word to blank everywhere. */
const MIN_SECRET_LENGTH = 4;

export interface RedactTextOptions {
  /** The call's arguments: values under a secret key are removed wherever they are quoted. */
  readonly args?: unknown;
  /** Extra key names (exact, case-insensitive) whose values are secret. */
  readonly extraKeys?: readonly string[];
  readonly maxLength?: number;
}

/**
 * Redacts free text that was written by someone else and may quote a secret.
 *
 * `redact` works on structure: it knows which key a value sits under. An
 * error message has no structure, and the commonest way one leaks is an
 * upstream's validation error that quotes the value it rejected -- the same
 * value `redactArgs` has just removed from the field beside it. So this takes
 * the arguments too, and blanks the value of every secret-named argument
 * wherever it is quoted, before looking for anything secret-*shaped*.
 *
 * Unlike `redact` on a string, a match replaces only itself: the rest of the
 * message is what makes the record useful.
 */
export function redactText(text: string, options: RedactTextOptions = {}): string {
  const extra = new Set((options.extraKeys ?? []).map((k) => k.toLowerCase()));
  const secrets = new Set<string>();
  const seen = new WeakSet<object>();

  const collect = (node: unknown, underSecretKey: boolean, depth: number): void => {
    if (depth > DEFAULTS.maxDepth) return;
    if (typeof node === "string" || typeof node === "number") {
      const value = String(node);
      if (underSecretKey && value.length >= MIN_SECRET_LENGTH) secrets.add(value);
      return;
    }
    if (node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const v of node) collect(v, underSecretKey, depth + 1);
      return;
    }
    for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
      collect(v, underSecretKey || isSecretKey(key, extra), depth + 1);
    }
  };
  collect(options.args, false, 0);

  let out = text;
  // Longest first, so a value that contains a shorter one is removed whole.
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(value).join("[redacted:key]");
  }
  for (const p of SECRET_VALUE_PATTERNS) {
    out = out.replace(new RegExp(p.regex.source, `${p.regex.flags.replace("g", "")}g`), `[redacted:${p.id}]`);
  }

  const max = options.maxLength ?? MAX_TEXT_LENGTH;
  return out.length > max ? `${out.slice(0, max)}…[truncated ${out.length - max} chars]` : out;
}

