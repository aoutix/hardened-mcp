import { existsSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { readRegistry, writeRegistry, type RegistryEntry } from "hmcp-core";
import { emitPolicyYaml, isLocalTarget, loadGatewayConfig, type AdoptionPlan, type Upstream } from "hmcp-gateway";
import { conflict, unprocessable } from "../http.js";
import { applyPolicyChanges, unchangedBatch, type PolicyChange } from "./gateway-config.js";

/**
 * A toolbox from nothing: its gateway.yaml, its policy.yaml and its row in
 * the console's list. What POST /api/v1/gateways writes, and what "Bring in
 * servers" writes when the app has no toolbox yet.
 *
 * Worked out first (`planNewToolbox`, which writes nothing) and written
 * after (`writeNewToolbox`), so a caller can test servers in between and
 * still be told about a name already taken before anything starts.
 */

export type Posture = "read-only" | "approve-writes" | "locked";

export interface NewToolboxInput {
  /** Also the folder name under ~/.hmcp/gateways, checked by the caller. */
  readonly name: string;
  readonly upstreams: readonly Upstream[];
  readonly posture?: Posture;
  readonly mode?: "observe" | "enforce";
  readonly onUnclassified?: "deny" | "approve";
  /** The folder, already checked by the caller. Default ~/.hmcp/gateways/<name>. */
  readonly dir?: string;
  readonly id?: string;
  readonly label?: string;
  /**
   * Changes made to the policy after it is written out, the way adding a
   * server to an existing toolbox makes them. "Bring in servers" passes the
   * network changes its servers were tested with, so the toolbox lets
   * through what the test let through. POST /gateways passes none.
   */
  readonly policyChanges?: readonly PolicyChange[];
}

export interface NewToolboxPlan {
  readonly name: string;
  readonly id: string;
  readonly label: string;
  readonly dir: string;
  readonly configPath: string;
  readonly policyPath: string;
  readonly gatewayYaml: string;
  readonly policyYaml: string;
  readonly upstreamNames: readonly string[];
  readonly posture: Posture;
  readonly mode: "observe" | "enforce";
  /** A value in env or headers is written into gateway.yaml as it is. */
  readonly literals: boolean;
  /** Hosts on this computer or the local network, which need the private-address protection off. */
  readonly local: readonly string[];
  /** What `policyChanges` let through, in plain words. */
  readonly loosens: readonly string[];
}

export interface NewToolbox {
  readonly entry: RegistryEntry;
  readonly id: string;
  readonly configPath: string;
  readonly policyPath: string;
  readonly dir: string;
  /** The folder was made for this toolbox, so taking the toolbox away again removes it (when nothing else is in it). */
  readonly createdDir: boolean;
  /** The files this toolbox wrote: the only ones taking it away deletes. */
  readonly files: readonly string[];
}

/** An id is at most 64 characters, the registry's rule. */
const MAX_ID = 64;
/** How many numbered ids to try before saying so. */
const MAX_ID_TRIES = 1000;

export function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; n <= MAX_ID_TRIES; n++) {
    // The name is shortened to make room, so a 64-character name still gets a different id.
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, MAX_ID - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw conflict(`every id from "${base}" to "${base}-${MAX_ID_TRIES}" is taken; choose another name`);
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

/** What switching the private-address protection off lets through, as POST /gateways words it. */
export function localLoosens(local: readonly string[]): string[] {
  if (local.length === 0) return [];
  return [`allow connections to this computer and the local network (${local.join(", ")})`, "allow plain http:// and bare IP addresses"];
}

/**
 * The new toolbox's files as text, and where they go. Writes nothing.
 *
 * Refuses a folder that already holds a gateway.yaml or policy.yaml, and an
 * id already in the console's list.
 */
export function planNewToolbox(input: NewToolboxInput, registryPath: string): NewToolboxPlan {
  const posture = input.posture ?? "approve-writes";
  const mode = input.mode ?? "observe";
  const onUnclassified = input.onUnclassified ?? "approve";
  const upstreams = input.upstreams;
  const names = upstreams.map((u) => u.name);

  const dir = input.dir ?? join(homedir(), ".hmcp", "gateways", input.name);
  const configPath = join(dir, "gateway.yaml");
  const policyPath = join(dir, "policy.yaml");
  for (const path of [configPath, policyPath]) {
    if (existsSync(path)) throw conflict(`${path} already exists; choose another name or folder`);
  }

  const taken = new Set(readRegistry(registryPath).servers.map((s) => s.id));
  if (input.id && taken.has(input.id)) throw conflict(`a server with id "${input.id}" is already registered`);
  const id = input.id ?? uniqueId(input.name, taken);

  // A `{ secret }` reference is a name, not a value, so only literals earn the warning.
  const literals = upstreams.some(hasLiteral);
  const hosts = upstreams.flatMap((u) => (u.transport === "http" ? [new URL(u.url).hostname] : []));
  /*
   * A server on this computer or the local network is reachable only with
   * the private-address protections off, for every HTTP server of this
   * gateway. That is a loosening, so the caller has it confirmed like any other.
   */
  const local = [...new Set(hosts.filter((h) => isLocalTarget(h)))];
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
      { version: 1, name: input.name, policy: "./policy.yaml", upstreams: upstreams.map(prune), on_injection: "strip", namespace: true },
      { lineWidth: 0 }
    )
  ].join("\n");
  const emitted = emitPolicyYaml(plan, {
    name: input.name,
    posture,
    enforcement: mode,
    onUnclassified
  })
    .replace("# Generated by `hmcp-gateway adopt`.", "# Created in the hardened-mcp console.")
    .replace(`\nname: ${input.name}-adopted\n`, `\nname: ${input.name}\n`);
  const batch = input.policyChanges && input.policyChanges.length > 0 ? applyPolicyChanges(emitted, input.policyChanges, policyPath) : unchangedBatch(emitted);

  return {
    name: input.name,
    id,
    label: input.label ?? input.name,
    dir,
    configPath,
    policyPath,
    gatewayYaml,
    policyYaml: batch.text,
    upstreamNames: names,
    posture,
    mode,
    literals,
    local,
    loosens: batch.loosens
  };
}

/**
 * Writes a planned toolbox: both files (never over one that appeared since
 * the plan), then its row in the console's list. Either all of it is there
 * afterwards, or none of it.
 */
export function writeNewToolbox(plan: NewToolboxPlan, registryPath: string): NewToolbox {
  const { dir, configPath, policyPath } = plan;
  // A toolbox can't be empty (gateway.yaml needs at least one server): refused before anything is written.
  if (plan.upstreamNames.length === 0) throw unprocessable("a toolbox needs at least one server, so nothing was written");
  const createdDir = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files: string[] = [];
  try {
    // `wx`: a file that appeared since the check above is still not overwritten.
    writeFileSync(configPath, plan.gatewayYaml, { encoding: "utf8", mode: 0o600, flag: "wx" });
    files.push(configPath);
    writeFileSync(policyPath, plan.policyYaml, { encoding: "utf8", mode: 0o600, flag: "wx" });
    files.push(policyPath);
    loadGatewayConfig(configPath);
  } catch (err) {
    // Only what this wrote goes: a file that appeared meanwhile (EEXIST) is someone else's.
    removeToolboxFiles({ dir, createdDir, files });
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw conflict(`${(err as Error).message}; nothing was written`);
    throw unprocessable(`the gateway could not be written: ${(err as Error).message}`);
  }

  const written = { id: plan.id, configPath, policyPath, dir, createdDir, files };
  const entry: RegistryEntry = {
    id: plan.id,
    kind: "gateway",
    label: plan.label,
    config_path: configPath,
    added_at: new Date().toISOString()
  };
  try {
    const reg = readRegistry(registryPath);
    // Taken while servers were being tested: the files go again, and the row is not written twice.
    if (reg.servers.some((s) => s.id === plan.id)) throw conflict(`a server with id "${plan.id}" is already registered`);
    writeRegistry({ ...reg, servers: [...reg.servers, entry] }, registryPath);
  } catch (err) {
    removeToolboxFiles(written);
    throw err;
  }
  return { ...written, entry };
}

/**
 * The files this toolbox wrote, and the folder when it was made for it and
 * is empty now. Anything else in the folder, and the folder holding it, stays.
 */
function removeToolboxFiles(made: Pick<NewToolbox, "dir" | "createdDir" | "files">): void {
  for (const path of made.files) if (existsSync(path)) unlinkSync(path);
  if (!made.createdDir) return;
  try {
    rmdirSync(made.dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY" && (err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

/**
 * Takes a toolbox `writeNewToolbox` made away again: its row (only while it
 * still names these files), then its files and the folder made for it. The
 * files go even when the row can't be taken out; that refusal is still thrown.
 */
export function removeNewToolbox(made: NewToolbox, registryPath: string): void {
  try {
    const reg = readRegistry(registryPath);
    const kept = reg.servers.filter((s) => !(s.id === made.id && resolve(s.config_path) === resolve(made.configPath)));
    if (kept.length !== reg.servers.length) writeRegistry({ ...reg, servers: kept }, registryPath);
  } finally {
    removeToolboxFiles(made);
  }
}
