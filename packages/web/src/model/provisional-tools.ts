import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { sha256 } from "hmcp-core";
import type { ProbeTool } from "hmcp-gateway";
import type { LoadedServer } from "./server.js";
import { upstreamDigest } from "./import-record.js";

/**
 * The tools a server offered when it was tested on the way into a toolbox,
 * kept so the console can show them before the toolbox has ever run.
 *
 * A toolbox's real tool list is the one its running process publishes, and
 * only that list is trusted for a switch or a rule. This list is not that: it
 * is what a test saw, read-only, and shown only until the toolbox is live. It
 * never joins `entries`, so nothing that writes protection can name a tool
 * from it.
 *
 * Each server's list carries what the server ran as it was tested
 * (`upstreamDigest`), and is dropped the moment gateway.yaml says something
 * else: a list for a server changed since is a list for a server that isn't
 * there. Names only: no settings, keys, command lines or addresses.
 */

/** A server's own text, so a server offering huge names or thousands of tools can't make the note, or the page, unbounded. */
export const MAX_NAME = 200;
export const MAX_TOOLS_PER_SERVER = 500;
export const MAX_SERVERS = 100;
const MAX_WITHHELD = 500;

export const ProvisionalToolSchema = z
  .object({
    /** As the AI app will see it: <upstream>__<tool>. */
    name: z.string().min(1).max(MAX_NAME),
    upstream: z.string().min(1).max(MAX_NAME),
    effect: z.enum(["read", "write", "destructive", "unknown"]),
    verdict: z.enum(["run", "ask", "blocked"]),
    withheld: z.string().max(MAX_WITHHELD).optional()
  })
  .strict();
export type ProvisionalTool = z.infer<typeof ProvisionalToolSchema>;

const ProvisionalUpstreamSchema = z
  .object({
    upstream: z.string().min(1).max(MAX_NAME),
    digest: z.string().min(1),
    tools: z.array(ProvisionalToolSchema).max(MAX_TOOLS_PER_SERVER),
    probed_at: z.string()
  })
  .strict();

const ProvisionalFileSchema = z
  .object({
    version: z.literal(1),
    gateway_id: z.string().min(1),
    upstreams: z.array(ProvisionalUpstreamSchema).max(MAX_SERVERS)
  })
  .strict();
type ProvisionalFile = z.infer<typeof ProvisionalFileSchema>;

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** `<registry folder>/provisional/<toolbox id>.json`; an id that isn't plain is hashed, so no id becomes a path. */
export function provisionalPath(registryPath: string, gatewayId: string): string {
  const file = SAFE_ID.test(gatewayId) ? gatewayId : `id-${sha256(gatewayId).slice(0, 32)}`;
  return join(dirname(registryPath), "provisional", `${file}.json`);
}

function readFile(registryPath: string, gatewayId: string): ProvisionalFile | undefined {
  const path = provisionalPath(registryPath, gatewayId);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = ProvisionalFileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success && parsed.data.gateway_id === gatewayId ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Atomic and 0600, like the console's other notes. An empty list deletes the file. */
function writeFile(registryPath: string, file: ProvisionalFile): void {
  const path = provisionalPath(registryPath, file.gateway_id);
  if (file.upstreams.length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort: Windows has no such modes */
  }
  renameSync(tmp, path);
}

/** Keeps what these servers offered when tested; a server listed before is replaced. */
export function saveProvisional(
  registryPath: string,
  gatewayId: string,
  probed: readonly { upstream: string; digest: string; tools: readonly ProbeTool[] }[],
  now: Date = new Date()
): void {
  if (probed.length === 0) return;
  const before = readFile(registryPath, gatewayId)?.upstreams ?? [];
  const names = new Set(probed.map((p) => p.upstream));
  const added = probed
    .filter((p) => p.upstream.length <= MAX_NAME)
    .map((p) => ({
      upstream: p.upstream,
      digest: p.digest,
      // A name too long to show is left out rather than cut, so no row names a tool that isn't there.
      tools: p.tools
        .filter((t) => t.exposedName.length > 0 && t.exposedName.length <= MAX_NAME)
        .slice(0, MAX_TOOLS_PER_SERVER)
        .map((t) => ({
          name: t.exposedName,
          upstream: p.upstream,
          effect: t.effect,
          verdict: t.verdict,
          ...(t.withheld !== undefined ? { withheld: t.withheld.slice(0, MAX_WITHHELD) } : {})
        })),
      probed_at: now.toISOString()
    }));
  const upstreams = [...before.filter((u) => !names.has(u.upstream)), ...added].slice(-MAX_SERVERS);
  writeFile(registryPath, { version: 1, gateway_id: gatewayId, upstreams });
}

/** Drops these servers' lists, or the whole file when `upstreams` is left out. */
export function removeProvisional(registryPath: string, gatewayId: string, upstreams?: readonly string[]): void {
  const file = readFile(registryPath, gatewayId);
  if (!file) {
    const path = provisionalPath(registryPath, gatewayId);
    // One that can't be read is dropped as well when the whole list goes.
    if (upstreams === undefined && existsSync(path)) unlinkSync(path);
    return;
  }
  const gone = upstreams === undefined ? null : new Set(upstreams);
  writeFile(registryPath, { ...file, upstreams: gone === null ? [] : file.upstreams.filter((u) => !gone.has(u.upstream)) });
}

/**
 * The tools to show for a toolbox that isn't live, each only while
 * gateway.yaml still has its server exactly as it was tested, and only when
 * the test is newer than the last list the toolbox published (`publishedAt`,
 * null when it never published): an older test says less than that list.
 */
export function provisionalFor(registryPath: string, server: LoadedServer, publishedAt: number | null = null): ProvisionalTool[] {
  const file = readFile(registryPath, server.entry.id);
  if (!file) return [];
  const now = server.gateway.config.upstreams;
  return file.upstreams.flatMap((p) => {
    if (publishedAt !== null && !(Date.parse(p.probed_at) > publishedAt)) return [];
    const u = now.find((x) => x.name === p.upstream);
    return u && upstreamDigest(u) === p.digest ? p.tools : [];
  });
}
