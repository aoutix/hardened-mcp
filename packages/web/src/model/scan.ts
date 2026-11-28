import { scan, type Finding, type ScanTool } from "hmcp-scanner";

import type { LoadedServer } from "./server.js";
import { toolSurfaceFor } from "./tools.js";

/**
 * Runs the scanner rules over the surface a gateway published.
 *
 * The gateway has its own `scanUpstreams()` (gateway.ts) which builds a
 * `ScanTarget` from the tools it holds in memory. This builds the same target
 * from the inventory that gateway *published*, so the console reports what
 * `hmcp-gateway scan` reports rather than a second, differently-shaped answer.
 * Two scanners that disagree about one gateway would be worse than one.
 *
 * Two things are deliberate:
 *
 * **It scans `rawDescription`, not `description`.** The rewritten text is what
 * the model is told, and it is clean precisely because injection was found in
 * the original. Scanning it would mean HMCP004 and HMCP005 reporting nothing on
 * exactly the surfaces they exist for — a scanner that passes because something
 * else already caught the problem.
 *
 * **It scans the whole published surface, not one tenant's view of it.** A tool
 * one tenant switched off is still advertised to the others, and a credential in
 * its description is disclosed either way. The tenant subtracts rows from what a
 * *caller* can reach; it does not subtract them from what is true about the
 * gateway.
 */

/** A `ScanTool` field the console cannot fill, and what that costs. */
export interface ScanGap {
  readonly field: string;
  readonly rules: readonly string[];
  readonly why: string;
}

/**
 * What the published inventory cannot say.
 *
 * The gateway's own scan does not fill these either — it passes exactly `name`,
 * `description`, `effect`, `inputSchema` and `server` — so this is not the
 * console being a degraded client. It is the honest statement that an upstream
 * MCP server advertises a tool's name, description and schema, and nothing
 * about HTTP verbs, pagination or which argument carries a tenant. Those rules
 * have something to say only about a surface generated from an API spec.
 */
const GAPS: readonly ScanGap[] = [
  {
    field: "hasPaginationCap",
    rules: ["HMCP003"],
    why: "An MCP tool does not declare whether it caps a collection read. Nothing in tools/list carries it, so the pagination-ceiling rule has no input and stays quiet."
  },
  {
    field: "tenantParams",
    rules: ["HMCP002"],
    why: "Which argument carries a tenant is known for a surface generated from an API spec, not for one discovered over MCP. The tenant policy half of HMCP002 still runs; the agent-settable-boundary half needs this."
  },
  {
    field: "method / path",
    rules: ["HMCP007", "HMCP008"],
    why: "An MCP tool has no HTTP verb or path of its own. Upstream and egress checks still run from the policy's egress block; the per-operation authentication rule needs a spec."
  }
];

export interface ScanReport {
  readonly findings: readonly Finding[];
  readonly counts: Readonly<Record<string, number>>;
  readonly ok: boolean;
  /** Tools actually scanned. Zero means the surface, not the scanner, is empty. */
  readonly scanned: number;
  /** Where the surface came from, so a clean report cannot be mistaken for a confirmed one. */
  readonly surface: { readonly live: boolean; readonly stale: boolean; readonly neverPublished: boolean; readonly publishedAt: number | null };
  readonly policyPath: string;
  readonly gaps: readonly ScanGap[];
}

export function buildScan(server: LoadedServer, tenant: string): ScanReport {
  const surface = toolSurfaceFor(server, tenant);

  const tools: ScanTool[] = surface.entries.map((entry) => ({
    name: entry.name,
    description: entry.rawDescription,
    ...(entry.effect !== null ? { effect: entry.effect } : {}),
    inputSchema: entry.inputSchema,
    server: entry.upstream
  }));

  const file = server.policyPath;
  // `upstream`, matching the gateway: these tools were discovered over MCP from
  // a server we did not write, not assembled from a surface we declared. The
  // rules gated on `generated` are the ones that need a spec to say anything,
  // and claiming otherwise would turn their silence into a false pass.
  const result = scan({ kind: "upstream", file, policy: server.policy, tools });

  return {
    findings: result.findings,
    counts: result.counts,
    ok: result.ok,
    scanned: tools.length,
    surface: {
      live: surface.live,
      stale: surface.stale,
      neverPublished: surface.neverPublished,
      publishedAt: surface.publishedAt
    },
    policyPath: server.policyPath,
    gaps: GAPS
  };
}
