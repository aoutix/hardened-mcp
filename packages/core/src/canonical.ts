import { createHash } from "node:crypto";

/**
 * Deterministic JSON serialization: object keys sorted, no insignificant
 * whitespace, `undefined` properties dropped. Two structurally equal values
 * always produce the same string, which is what makes argument-bound approval
 * grants and the audit hash chain meaningful.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

/**
 * Sets an own property, whatever the key is called.
 *
 * `out[key] = value` is not that. For the key `__proto__` on an ordinary
 * object it calls the inherited setter, which replaces the object's prototype
 * and creates no property at all -- so a copy built with plain assignment
 * drops exactly the key an attacker gets to choose, and `JSON.stringify`
 * agrees with the copy rather than with what was sent. `JSON.parse`, by
 * contrast, does create it as an own property, which is how the key arrives
 * here in the first place.
 *
 * Every function that rebuilds an argument object goes through this, so the
 * binding, the audit hash and the redacted view all describe the arguments
 * that actually reach the upstream.
 */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return String(value);
    if (typeof value === "bigint") return value.toString();
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value instanceof Date) return value.toISOString();

  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    const v = source[key];
    if (v === undefined) continue;
    setOwn(out, key, normalize(v));
  }
  return out;
}

export function sha256(...parts: string[]): string {
  const h = createHash("sha256");
  for (const part of parts) h.update(part, "utf8");
  return h.digest("hex");
}

/** Hash of a value's canonical form. Used for args_hash in the audit log. */
export function hashValue(value: unknown): string {
  return sha256(canonicalJson(value));
}

/**
 * Values JSON cannot carry, which `normalize` would otherwise turn into a
 * string. `NaN` becoming `"NaN"` means the number and the literal string hash
 * identically, and two different calls sharing one binding is exactly the
 * confusion an argument-bound approval exists to prevent. MCP arguments arrive
 * as parsed JSON so none of these can come off the wire; this is the check
 * that keeps that true if something else ever calls in.
 */
function assertJsonSafe(value: unknown, path = "arguments"): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`${path} is ${String(value)}, which JSON cannot represent and a binding cannot hash`);
  }
  if (typeof value === "bigint") {
    throw new Error(`${path} is a bigint, which JSON cannot represent and a binding cannot hash`);
  }
  if (value === null || typeof value !== "object") return;
  if (value instanceof Date) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertJsonSafe(v, `${path}[${i}]`));
    return;
  }
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    assertJsonSafe(v, `${path}.${key}`);
  }
}

/** Framing for `bindingHash`, so a change of scheme can never collide with the old one. */
const BINDING_SCHEME = "hmcp.binding.v2";

/**
 * The scheme a newly written approval is bound under, stored on the row.
 *
 * Rows carry it so redemption can be exact rather than hopeful: a digest
 * computed under one scheme is only ever compared against rows written under
 * that same scheme. Without it, supporting an older scheme would mean matching
 * a row on either digest, and a v1 digest could then release a v2 row.
 */
export const BINDING_VERSION = 2;

/**
 * Identity of a specific call: the tool plus its exact arguments. An approval
 * grant is bound to this, so approving `{amount: 10}` cannot release
 * `{amount: 10000}`.
 *
 * The tool and the arguments go through one canonical document rather than
 * being concatenated into the digest. Concatenating them means the boundary
 * between the two is only a convention, and a tool name carrying the separator
 * could stand in for a different (tool, arguments) pair. Tool names are
 * validated elsewhere, but a hash this load-bearing should not depend on a
 * check in another package.
 *
 * The scheme string is inside the hash, so changing this function produces
 * different hashes by construction rather than by hope.
 *
 * Scope stays out: approvals are filtered by `(component, tenant)` in SQL,
 * where the isolation can be read, grepped and tested. See `ScopedApprovals`.
 */
export function bindingHash(tool: string, args: unknown): string {
  assertJsonSafe(args ?? {});
  return sha256(canonicalJson([BINDING_SCHEME, tool, args ?? {}]));
}

/**
 * The previous framing: the tool, a newline, and the canonical arguments, fed
 * to one digest as three updates.
 *
 * Kept only so an approval that was already granted when this build was
 * deployed can still be redeemed. A reviewer who approved a call should not
 * find that their approval evaporated because the binary was upgraded between
 * the approval and the retry -- and the alternative, telling the agent to ask
 * again, trains exactly the behaviour approvals exist to interrupt.
 *
 * It is self-limiting rather than permanent. It is only ever compared against
 * rows stamped `binding_version = 1`, no new row is ever written under it, and
 * approvals expire -- `ttl_seconds`, 300 by default -- so within minutes of an
 * upgrade there is nothing left for it to match.
 */
export function legacyBindingHash(tool: string, args: unknown): string {
  return sha256(tool, "\n", canonicalJson(args ?? {}));
}

/** Every digest a call could be redeemed under, newest scheme first. */
export interface CallBindings {
  /** What a new row is written with. */
  readonly current: string;
  /** Matched only against rows written before the framing changed. */
  readonly legacy: string;
}

export function callBindings(tool: string, args: unknown): CallBindings {
  return { current: bindingHash(tool, args), legacy: legacyBindingHash(tool, args) };
}
