import { readFileSync, statSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { canonicalJson, sha256 } from "hmcp-core";
import { GatewayConfigSchema, type GatewayConfig } from "./config.js";

/**
 * Watching gateway.yaml for servers being added, changed or removed.
 *
 * The console's "Save and turn on" writes gateway.yaml, and the person who
 * clicked it is looking at an AI app that is already running this gateway.
 * Before this, that app had to be restarted -- which for Claude Desktop means
 * quitting it -- before the new server existed. Now the running gateway
 * notices, connects the new server, and tells the app its tool list changed.
 *
 * Only `upstreams` is live. Everything else in this file was consumed when
 * the process started -- the name that is half of every storage key, the
 * policy path, `namespace`, which changes every tool's name -- so a change to
 * any of it is refused in full, the same position `PolicySource` takes: never
 * half-apply an edit and report it as applied. The refusal is published so the
 * console can say "restart your AI app to finish this change" instead of
 * leaving someone wondering why nothing happened.
 *
 * Polled, like the policy file, because the safe way to write a config is a
 * temporary file renamed over the original, and a watch on the file would be
 * left following an inode nobody writes again.
 */

export type ConfigChange =
  /** Nothing new since the last look. */
  | { readonly kind: "unchanged" }
  /** The file does not parse or does not validate. What is running stays. */
  | { readonly kind: "invalid"; readonly digest: string; readonly error: string }
  /**
   * Valid, but changes something outside `upstreams`, so the file as a whole
   * is not applied and the refusal stands until a restart.
   *
   * `upstreams` is set when the servers moved: one restart-only edit (a
   * timeout, say) must not freeze every later "Save and turn on". The server
   * list it carries is the file's, on top of the settings this process is
   * running; whoever applies it keeps the refusal (and the old digest), since
   * the rest of the file is still not in force.
   *
   * Carried whether or not the refused part is the same as last time. Polled
   * once a second, one look can take in a setting edit and the servers added
   * after it together; carrying only "since the last refusal" then left those
   * servers out for good, because the file never changed again (R3 NEW-1).
   */
  | {
      readonly kind: "refused";
      readonly digest: string;
      readonly fields: readonly string[];
      readonly refusal: string;
      readonly upstreams?: {
        readonly config: GatewayConfig;
        readonly added: readonly string[];
        readonly removed: readonly string[];
        readonly changed: readonly string[];
      };
    }
  /** Only `upstreams` changed (or nothing that matters did). */
  | {
      readonly kind: "apply";
      readonly digest: string;
      readonly config: GatewayConfig;
      readonly added: readonly string[];
      readonly removed: readonly string[];
      readonly changed: readonly string[];
    };

/** The digest the console compares against the file on disk: of the text, exactly as written. */
export function configTextDigest(text: string): string {
  return sha256(text);
}

/** Which servers were added, removed or changed, by name. A change is any difference in the parsed entry. */
export function diffUpstreams(
  from: GatewayConfig,
  to: GatewayConfig
): { added: string[]; removed: string[]; changed: string[] } {
  const before = new Map(from.upstreams.map((u) => [u.name, canonicalJson(u)]));
  const after = new Map(to.upstreams.map((u) => [u.name, canonicalJson(u)]));
  return {
    added: [...after.keys()].filter((n) => !before.has(n)),
    removed: [...before.keys()].filter((n) => !after.has(n)),
    changed: [...after.keys()].filter((n) => before.has(n) && before.get(n) !== after.get(n))
  };
}

/** The top-level settings, other than `upstreams`, that differ. */
export function nonUpstreamChanges(from: GatewayConfig, to: GatewayConfig): string[] {
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  keys.delete("upstreams");
  return [...keys]
    .sort()
    .filter(
      (k) =>
        canonicalJson((from as Record<string, unknown>)[k] ?? null) !==
        canonicalJson((to as Record<string, unknown>)[k] ?? null)
    );
}

/** Parses gateway.yaml text the way the loader does, without reading the policy it points at. */
export function parseConfigText(text: string): GatewayConfig {
  const result = GatewayConfigSchema.safeParse(parseYaml(text) as unknown);
  if (!result.success) {
    throw new Error(result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  }
  return result.data;
}

/** Settings that change how a server's tools are named or judged: servers are not carried past these. */
const IDENTITY_FIELDS = new Set(["name", "namespace", "policy", "max_tool_name_length"]);

type Stamp = { mtimeMs: number; size: number; ino: number } | null;

function stamp(path: string): Stamp {
  try {
    const s = statSync(path);
    return { mtimeMs: s.mtimeMs, size: s.size, ino: Number(s.ino) };
  } catch {
    return null;
  }
}

const sameStamp = (a: Stamp, b: Stamp): boolean =>
  a === null || b === null ? a === b : a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;

export class ConfigSource {
  private applied: GatewayConfig;
  private lastDigest: string;
  private last: Stamp;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  /**
   * `applied` is the config this process is running, `appliedDigest` the
   * digest of the text it came from. The file is not re-read here: the
   * baseline is what is running, not what happens to be on disk now.
   */
  constructor(
    readonly path: string,
    applied: GatewayConfig,
    appliedDigest: string
  ) {
    this.applied = applied;
    this.lastDigest = appliedDigest;
    this.last = stamp(path);
  }

  /** Reads the file once and says what, if anything, should happen. */
  check(): ConfigChange {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      // Gone, mid-rename, unreadable: leave what is running alone.
      return { kind: "invalid", digest: this.lastDigest, error: (err as Error).message };
    }
    const digest = configTextDigest(text);
    if (digest === this.lastDigest) return { kind: "unchanged" };
    this.lastDigest = digest;

    let next: GatewayConfig;
    try {
      next = parseConfigText(text);
    } catch (err) {
      return { kind: "invalid", digest, error: (err as Error).message };
    }

    const fields = nonUpstreamChanges(this.applied, next);
    if (fields.length > 0) {
      const carried: GatewayConfig = { ...this.applied, upstreams: next.upstreams };
      const diff = diffUpstreams(this.applied, carried);
      const moved = diff.added.length + diff.removed.length + diff.changed.length > 0;
      /*
       * Servers are carried past a setting that only waits for a restart (a
       * timeout, the injection handling). Not past one that changes what the
       * servers' tools are called or which rules judge them -- the toolbox's
       * name, `namespace`, the policy file -- since a server carried under the
       * old one would be judged by rules written for the new.
       */
      const live = this.applied.upstream_reload && next.upstream_reload && !fields.some((f) => IDENTITY_FIELDS.has(f));
      const carry = live && moved;
      return {
        kind: "refused",
        digest,
        fields,
        refusal: carry
          ? `gateway.yaml changed ${fields.join(", ")}, which a running gateway cannot pick up. The servers ` +
            `were updated, but that setting waits for a restart of the AI app.`
          : live
            ? `gateway.yaml changed ${fields.join(", ")}, which a running gateway cannot pick up. That setting ` +
              `waits for a restart of the AI app. Server changes are still applied straight away.`
            : `gateway.yaml changed ${fields.join(", ")}, which a running gateway cannot pick up. Nothing in ` +
              `that change was applied, including any change to the servers. Restart the AI app to apply it.`,
        ...(carry ? { upstreams: { config: carried, ...diff } } : {})
      };
    }
    return { kind: "apply", digest, config: next, ...diffUpstreams(this.applied, next) };
  }

  /** Makes `config` the baseline the next change is compared against. */
  accept(config: GatewayConfig): void {
    this.applied = config;
  }

  /**
   * Polls for a change. `onChange` may be async; ticks are skipped while it
   * runs, and the stamp is taken again afterwards, so an edit that lands
   * during a slow reconnect is seen on the next tick rather than lost.
   */
  watch(onChange: (change: ConfigChange) => void | Promise<void>, intervalMs = 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.busy) return;
      const seen = stamp(this.path);
      if (sameStamp(seen, this.last)) return;
      this.last = seen;
      const change = this.check();
      if (change.kind === "unchanged") return;
      this.busy = true;
      void Promise.resolve()
        .then(() => onChange(change))
        .catch(() => undefined)
        .finally(() => {
          this.busy = false;
        });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
