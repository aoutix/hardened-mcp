import { readFileSync, statSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { canonicalJson } from "./canonical.js";
import { expandPath, parsePolicy, type Policy } from "./policy.js";
import { policyDigest } from "./runtime-state.js";

/**
 * The policy a running gateway is enforcing, and the one narrow way it can
 * change without a restart.
 *
 * The problem this solves is an asymmetry: the console's exposure switch takes
 * effect on the next call, because it is a row in a database both processes
 * read, while tightening an argument bound meant editing `policy.yaml` and
 * restarting. So the fastest control was the blunt one -- switch the whole tool
 * off -- and the precise one was the slow one. An operator reacting to
 * something in production reaches for whichever works now.
 *
 * Three properties make this safe enough to be on by default:
 *
 * 1. **It is all-or-nothing.** A reload either replaces the policy or keeps the
 *    one already in force. There is no state in which half of a policy file is
 *    being enforced.
 * 2. **It fails closed.** A policy file that does not parse, or does not
 *    validate, leaves the previous policy enforcing. An empty or half-written
 *    file -- which is what a reader sees mid-save -- can never be read as
 *    "allow everything", because it is not a valid policy at all.
 * 3. **It refuses what it cannot actually apply.** Most of a policy is consumed
 *    once, at startup: the audit log holds `audit`, the approvals database is opened from
 *    `approvals.store_path`, the tenant is resolved from `tenant`. Swapping the
 *    policy object would leave those reading the old values while the rules
 *    read the new ones, and the console would show the new digest for a process
 *    enforcing a mixture. So a change to any of them is refused in full and
 *    reported as needing a restart, rather than partly applied.
 *
 * What is left -- the live set below -- is the posture, the rules, the
 * approval mode and the network rules. Which is to say: every argument bound,
 * what happens to a call outside one, and where the gateway may connect.
 *
 * `egress` joined the live set so that adding a remote server from the console
 * takes effect without restarting every AI app. It is live only because the
 * holder of the guard applies it: on an `applied` reload with `egressChanged`,
 * the gateway calls `EgressGuard.reconfigure(policy.egress)` in the same
 * synchronous step that adopts the policy, so no call sees the new rules with
 * the old allowlist or the other way round.
 *
 * Since classification landed, this file has writers other than a person in an
 * editor: the console and `hmcp-gateway rule` write a rule through
 * `policy-write.ts`. That is what the atomic rename in `writeAtomically` and
 * the inode in `stamp()` below are an agreement about -- the safe way to
 * replace a config file is a temporary file and a rename, and a watch that
 * followed the inode would be left pointing at a file nobody writes again.
 */

/**
 * The fields a reload may change, because every consumer of them reads them per
 * call rather than at startup.
 *
 * This list is the contract. Adding a field here is a claim that nothing
 * captures it at construction time. "The live/pinned contract" in
 * `policy-source.test.ts` keeps that claim honest in both directions: it
 * requires a case for every field named here, and it checks that every other
 * field refuses a reload instead of being half-applied.
 */
export const LIVE_POLICY_FIELDS = [
  "enforcement",
  "defaults",
  "rules",
  "approvals.mode",
  "approvals.ttl_seconds",
  "approvals.single_use",
  "egress"
] as const;

/**
 * Everything a reload may *not* change, as a comparable value: the policy with
 * the live fields removed. Two policies with the same projection differ only in
 * ways this process can actually adopt.
 */
function pinnedProjection(policy: Policy): Record<string, unknown> {
  const { enforcement: _enforcement, defaults: _defaults, rules: _rules, egress: _egress, approvals, ...rest } = policy;
  const { mode: _mode, ttl_seconds: _ttl, single_use: _single, ...pinnedApprovals } = approvals;
  return { ...rest, approvals: pinnedApprovals };
}

/** Which pinned areas differ, named the way an operator would name them. */
function pinnedDifferences(a: Policy, b: Policy): string[] {
  const left = pinnedProjection(a);
  const right = pinnedProjection(b);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  const changed: string[] = [];
  for (const key of [...keys].sort()) {
    if (canonicalJson(left[key]) !== canonicalJson(right[key])) changed.push(key);
  }
  return changed;
}

/** The administrative act of adopting a new policy. In the hash chain, so stable. */
export const POLICY_RELOAD_RULE = "policy.reload";

/**
 * A reload changed how one or more tools are classified.
 *
 * Separate from `policy.reload` because it is a different fact: the reload
 * record says a process adopted a file, this one says the adoption moved a
 * tool out of (or into) the refused-by-default state. For the common case --
 * someone classified a tool nothing classified -- this is the record that
 * shows the tool becoming reachable.
 */
export const POLICY_RECLASSIFY_RULE = "policy.reclassify";

/** A policy change this process read and did not adopt, with the reason why. */
export const POLICY_RELOAD_REFUSED_RULE = "policy.reload-refused";

export type PolicyReload =
  /** The file has not changed, or changed in no way that matters. */
  | { readonly kind: "unchanged" }
  /** The new policy is in force from the next call. */
  | {
      readonly kind: "applied";
      readonly from: string;
      readonly to: string;
      readonly summary: string;
      /**
       * The network rules changed. Whoever holds the egress guard must call
       * `reconfigure(source.current().egress)` -- the policy object alone does
       * not reach a guard built at startup.
       */
      readonly egressChanged: boolean;
    }
  /** The file is unreadable or invalid. The previous policy is still in force. */
  | { readonly kind: "invalid"; readonly error: string }
  /**
   * Valid, but changes something this process consumed at startup. The previous
   * policy is still in force and the change needs a restart.
   */
  | { readonly kind: "needs-restart"; readonly fields: readonly string[] };

/** A one-line description of what changed, for the log and the audit record. */
function summarize(from: Policy, to: Policy): string {
  const parts: string[] = [];
  // First, because nothing else in a reload changes as much as this does.
  if (from.enforcement !== to.enforcement) {
    parts.push(
      to.enforcement === "observe"
        ? "ENFORCEMENT OFF: now observing only, every call runs"
        : "enforcement on: the policy is now applied to every call"
    );
  }
  if (from.defaults.mode !== to.defaults.mode) {
    parts.push(`posture ${from.defaults.mode} → ${to.defaults.mode}`);
  }
  if (from.defaults.on_unclassified !== to.defaults.on_unclassified) {
    parts.push(`unclassified ${from.defaults.on_unclassified} → ${to.defaults.on_unclassified}`);
  }

  const before = new Map(from.rules.map((r) => [r.id, canonicalJson(r)]));
  const after = new Map(to.rules.map((r) => [r.id, canonicalJson(r)]));
  const added = [...after.keys()].filter((id) => !before.has(id));
  const removed = [...before.keys()].filter((id) => !after.has(id));
  const altered = [...after.keys()].filter((id) => before.has(id) && before.get(id) !== after.get(id));
  if (added.length > 0) parts.push(`rules added: ${added.join(", ")}`);
  if (removed.length > 0) parts.push(`rules removed: ${removed.join(", ")}`);
  if (altered.length > 0) parts.push(`rules changed: ${altered.join(", ")}`);
  // Order matters: the first matching rule wins, so a reorder changes outcomes
  // even when every rule is individually identical.
  if (
    added.length === 0 &&
    removed.length === 0 &&
    from.rules.map((r) => r.id).join(",") !== to.rules.map((r) => r.id).join(",")
  ) {
    parts.push("rules reordered");
  }
  if (from.approvals.mode !== to.approvals.mode) {
    parts.push(`approvals ${from.approvals.mode} → ${to.approvals.mode}`);
  }
  if (from.approvals.ttl_seconds !== to.approvals.ttl_seconds) {
    parts.push(`approval ttl ${from.approvals.ttl_seconds}s → ${to.approvals.ttl_seconds}s`);
  }
  if (from.approvals.single_use !== to.approvals.single_use) {
    parts.push(`single-use ${from.approvals.single_use} → ${to.approvals.single_use}`);
  }
  if (canonicalJson(from.egress) !== canonicalJson(to.egress)) {
    const added = to.egress.allow.filter((h) => !from.egress.allow.includes(h));
    const removed = from.egress.allow.filter((h) => !to.egress.allow.includes(h));
    const bits: string[] = [];
    if (added.length > 0) bits.push(`allowed ${added.join(", ")}`);
    if (removed.length > 0) bits.push(`no longer allowed ${removed.join(", ")}`);
    const { allow: _a, ...restFrom } = from.egress;
    const { allow: _b, ...restTo } = to.egress;
    for (const key of Object.keys(restTo) as (keyof typeof restTo)[]) {
      if (canonicalJson(restFrom[key]) !== canonicalJson(restTo[key])) {
        bits.push(`${key} ${JSON.stringify(restFrom[key])} → ${JSON.stringify(restTo[key])}`);
      }
    }
    parts.push(`egress: ${bits.join(", ")}`);
  }
  return parts.length > 0 ? parts.join("; ") : "no change to any enforced field";
}

/** What `statSync` tells us that is cheap enough to poll. */
interface Stamp {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
}

function stamp(path: string): Stamp | null {
  try {
    const s = statSync(path);
    return { mtimeMs: s.mtimeMs, size: s.size, ino: Number(s.ino) };
  } catch {
    return null;
  }
}

function sameStamp(a: Stamp | null, b: Stamp | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

export interface PolicySourceOptions {
  /**
   * The policy file. Absent for a policy written inline in `gateway.yaml`,
   * which cannot be reloaded: the rest of that file configures things this
   * process consumed at startup, so re-reading it would mean a restart anyway.
   */
  readonly path?: string | undefined;
  /** Base for a relative path, as the config loader resolved it. */
  readonly cwd?: string | undefined;
  /** Overridable for tests. */
  readonly now?: () => number;
}

/**
 * Holds the policy in force and reloads it from disk on request.
 *
 * `current()` returns a snapshot. Callers deciding one call take that snapshot
 * once and use it throughout, so a reload landing mid-call cannot have the
 * classification read one policy and the rules another.
 */
export class PolicySource {
  private policy: Policy;
  private readonly file: string | null;
  private last: Stamp | null;
  private timer: NodeJS.Timeout | null = null;

  constructor(initial: Policy, options: PolicySourceOptions = {}) {
    this.policy = initial;
    this.file = options.path ? expandPath(options.path, options.cwd ?? process.cwd()) : null;
    this.last = this.file ? stamp(this.file) : null;
  }

  /** The policy in force. A snapshot: safe to hold for the length of one call. */
  current(): Policy {
    return this.policy;
  }

  digest(): string {
    return policyDigest(this.policy);
  }

  /** The file being watched, or null for an inline policy. */
  get path(): string | null {
    return this.file;
  }

  /** True when this policy could be reloaded at all. */
  get reloadable(): boolean {
    return this.file !== null;
  }

  /**
   * Re-reads the file and adopts it if it is valid and adoptable.
   *
   * Parsing happens before anything is replaced, so an invalid file costs
   * nothing: `this.policy` is only assigned once there is a complete,
   * validated policy to assign.
   */
  reload(): PolicyReload {
    if (!this.file) return { kind: "unchanged" };

    const seen = stamp(this.file);
    this.last = seen;

    let candidate: Policy;
    try {
      candidate = parsePolicy(parseYaml(readFileSync(this.file, "utf8")), this.file);
    } catch (err) {
      return {
        kind: "invalid",
        error: err instanceof Error ? err.message : String(err)
      };
    }

    const from = policyDigest(this.policy);
    const to = policyDigest(candidate);
    if (from === to) return { kind: "unchanged" };

    const fields = pinnedDifferences(this.policy, candidate);
    if (fields.length > 0) return { kind: "needs-restart", fields };

    const summary = summarize(this.policy, candidate);
    const egressChanged = canonicalJson(this.policy.egress) !== canonicalJson(candidate.egress);
    this.policy = candidate;
    return { kind: "applied", from, to, summary, egressChanged };
  }

  /**
   * Polls for a change and reloads when one appears.
   *
   * Polling rather than `fs.watch`: a watch on a *file* follows the inode, and
   * the safe way to write a config file is to write a temporary one and rename
   * it over the original -- which is what every editor and every deploy tool
   * does, and which leaves a watch pointing at a file nobody will write again.
   * A stat compares the inode too, so a rename is a change here rather than
   * silence.
   *
   * The timer is unreferenced, so watching never keeps the process alive on its
   * own.
   */
  watch(onReload: (result: PolicyReload) => void, intervalMs = 1000): () => void {
    if (!this.file || this.timer) return () => this.stop();
    this.timer = setInterval(() => {
      const seen = stamp(this.file!);
      if (sameStamp(seen, this.last)) return;
      // A file being rewritten in place can be stat-visible before it is
      // complete. The reload parses before it adopts, so a half-written file is
      // an `invalid` result and the previous policy stays in force; the next
      // tick picks up the finished file.
      const result = this.reload();
      if (result.kind !== "unchanged") onReload(result);
    }, intervalMs);
    this.timer.unref?.();
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/** Rendered for a log line or an audit reason. */
export function describeReload(result: PolicyReload): string {
  switch (result.kind) {
    case "unchanged":
      return "policy unchanged";
    case "applied":
      return `policy reloaded: ${result.summary}`;
    case "invalid":
      return `policy file is invalid and was not adopted; the previous policy is still in force: ${result.error}`;
    case "needs-restart":
      return (
        `policy change to ${result.fields.join(", ")} cannot be applied to a running gateway and was not ` +
        `adopted; the previous policy is still in force. Restart to pick it up.`
      );
  }
}
