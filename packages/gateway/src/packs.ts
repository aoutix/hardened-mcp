import { readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { realPathDeepest } from "hmcp-core";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Ready-made classification for the servers people put behind a gateway
 * first.
 *
 * The problem is day one. A tool nothing has classified is either a question
 * or a wall, and a new user meets several of them before they have read
 * anything about policy. A pack answers them in advance for a server whose
 * tools are the same for everybody.
 *
 * Two rules about how they are written, both of which are about not being
 * quietly wrong:
 *
 * - **Exact tool names, never patterns.** A glob matches one naming
 *   convention, so it misses `readFile` where it caught `read_file`, and
 *   where it does match it overrides the gateway's own classification --
 *   including its refusal to believe a server that marks its own delete tool
 *   read-only.
 * - **Checked against what the server actually advertised.** A rule that
 *   matched nothing is reported, not written. A pack written against last
 *   year's release of a server must fail loudly rather than classify nothing
 *   while looking like it did something.
 */

const PackRuleSchema = z
  .object({
    effect: z.enum(["read", "write", "destructive"]),
    decision: z.enum(["allow", "approve", "deny"]),
    on_violation: z.enum(["deny", "approve"]).optional(),
    unknown_args: z.enum(["allow", "deny", "approve"]).optional(),
    /** Arguments to bound to the adopted directory, for a filesystem server. */
    paths: z.array(z.string().min(1)).optional()
  })
  .strict();

const PackSchema = z
  .object({
    name: z.string().min(1),
    label: z.string().min(1),
    /** Substrings of the command or arguments that identify this server. */
    detect: z.array(z.string().min(1)).nonempty(),
    path_bound: z.boolean().optional(),
    tools: z.record(z.string().min(1), PackRuleSchema)
  })
  .strict();

export type Pack = z.infer<typeof PackSchema>;
export type PackRule = z.infer<typeof PackRuleSchema>;

/** Where the packs live, both in this repo and in the published package. */
function packsDir(): string {
  // `dist/packs.js` -> package root -> packs/
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "packs");
}

let cached: Pack[] | undefined;

export function loadPacks(): Pack[] {
  if (cached) return cached;
  const dir = packsDir();
  const packs: Pack[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml")) continue;
    packs.push(PackSchema.parse(parseYaml(readFileSync(join(dir, file), "utf8"))));
  }
  cached = packs;
  return packs;
}

/**
 * The pack for a server, recognised from what the client runs.
 *
 * Matched against the command and its arguments joined together, because the
 * identifying part is as likely to be a package name in `args` (`npx -y
 * @modelcontextprotocol/server-filesystem`) as a container image or a binary.
 */
export function packFor(server: { command: string; args?: readonly string[] }): Pack | undefined {
  const haystack = [server.command, ...(server.args ?? [])].join(" ").toLowerCase();
  return loadPacks().find((pack) => pack.detect.some((needle) => haystack.includes(needle.toLowerCase())));
}

export interface ApplyPackOptions {
  /** The upstream's name in the generated config, for namespacing. */
  readonly upstreamName: string;
  readonly namespace: boolean;
  /** The tool names the server actually advertised, as the gateway serves them. */
  readonly advertised: readonly string[];
  /**
   * The directory (or directories) a filesystem call is bounded to. Undefined
   * or empty means no bound can be stated, and then none is written.
   */
  readonly within: string | readonly string[] | undefined;
}

export interface PackRuleOut {
  readonly id: string;
  readonly match: string;
  readonly effect: string;
  readonly decision: string;
  readonly on_violation?: string;
  readonly unknown_args?: string;
  readonly args?: Record<string, { within: string | string[] }>;
}

export interface AppliedPack {
  readonly rules: readonly PackRuleOut[];
  /** Tools this pack knows that the server did not advertise. */
  readonly unmatched: readonly string[];
  /** Rules written without their path bound, because no directory was given. */
  readonly skippedBounds: readonly string[];
}

/**
 * The folders as the bound is written: each one's real path, so a folder
 * chosen through a symlink (macOS `/var` is `/private/var`) reads in the
 * settings file as the place it really is, the spelling a filesystem server
 * reports and an AI then sends (UT4 N8). The check itself compares real paths
 * too, so either spelling works; this keeps what a reviewer reads honest. One
 * folder stays a plain string, as bounds were always written.
 */
function boundFolders(given: string | readonly string[] | undefined): string | string[] | undefined {
  const list = (typeof given === "string" ? [given] : (given ?? [])).filter((d) => d.length > 0);
  if (list.length === 0) return undefined;
  const real = [...new Set(list.map((d) => (isAbsolute(d) ? realPathDeepest(d) : d)))];
  return real.length === 1 ? real[0] : real;
}

export function applyPack(pack: Pack, options: ApplyPackOptions): AppliedPack {
  const advertised = new Set(options.advertised);
  const rules: PackRuleOut[] = [];
  const unmatched: string[] = [];
  const skippedBounds: string[] = [];
  const within = boundFolders(options.within);

  for (const [remote, rule] of Object.entries(pack.tools)) {
    const local = options.namespace ? `${options.upstreamName}__${remote}` : remote;
    if (!advertised.has(local)) {
      unmatched.push(remote);
      continue;
    }

    let args: Record<string, { within: string | string[] }> | undefined;
    if (rule.paths && rule.paths.length > 0) {
      if (within === undefined) {
        /*
         * A bound nobody can state is left out and said out loud. Guessing a
         * directory would be worse than no bound at all: the wrong one reads
         * as protection and is not.
         */
        skippedBounds.push(local);
      } else {
        args = Object.fromEntries(rule.paths.map((p) => [p, { within }]));
      }
    }

    rules.push({
      id: `pack-${pack.name}-${remote}`,
      match: local,
      effect: rule.effect,
      decision: rule.decision,
      ...(rule.on_violation ? { on_violation: rule.on_violation } : {}),
      ...(rule.unknown_args ? { unknown_args: rule.unknown_args } : {}),
      ...(args ? { args } : {})
    });
  }

  return { rules, unmatched: unmatched.sort(), skippedBounds };
}
