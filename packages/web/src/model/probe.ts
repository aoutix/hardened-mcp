import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore, isSecretRef, type Policy, type SecretEntry } from "hmcp-core";
import {
  applyPack,
  classifyUpstreamError,
  discover,
  type FetchLike,
  loadPacks,
  probeUpstream,
  type PackRuleOut,
  type DraftServer,
  type FieldValues,
  type MaterializedDraft,
  type ProbeOutcome,
  type Upstream
} from "hmcp-gateway";
import { HttpError } from "../http.js";
import { egressChangesFor, type PolicyChange } from "./gateway-config.js";

/**
 * "Test it": the machinery behind POST /test-server, and what install reads
 * back from it.
 *
 * A test runs the real server, with the real keys, before anything is saved.
 * So nothing it does may touch the files a saved server lives in:
 *
 * - keys typed into the form go to a scratch locked-keys file in a fresh
 *   private temp folder, deleted when the test ends -- never the real one;
 * - the policy is a copy in memory, with the server's address allowed only
 *   for the test;
 * - what install needs afterwards (including the typed keys) is kept in this
 *   process's memory for 15 minutes under a random id, and nowhere else.
 */

export const PROBE_TTL_MS = 15 * 60_000;
export const PROBE_TIMEOUT_MS = 20_000;
export const MAX_CONCURRENT_PROBES = 2;

export interface CachedProbe {
  readonly probeId: string;
  /** The gateway it was tested against, or null when none existed yet. */
  readonly gatewayId: string | null;
  readonly draft: DraftServer;
  /** As typed, secret values included. Memory only; dropped on install or expiry. */
  readonly values: FieldValues;
  readonly materialized: MaterializedDraft;
  readonly outcome: ProbeOutcome;
  /** The server this test sets up again, by name (install puts it in that one's place). */
  readonly replacing?: string;
  /**
   * Locked keys this setup gives a new value in place: a key the server being
   * set up again already had, used by no other server. Install overwrites
   * them under the same name rather than saving a second key and leaving
   * the turned-down one behind (UT5 round 4).
   */
  readonly replacesSecrets?: readonly string[];
  readonly expiresAt: number;
}

const cache = new Map<string, CachedProbe>();

/**
 * At most this many test results are kept. Each holds what was typed (keys
 * included), so a page clicking Test it in a loop must not grow memory for
 * 15 minutes; the oldest goes first.
 */
export const MAX_CACHED_PROBES = 50;

function sweep(now: number): void {
  for (const [id, entry] of cache) if (entry.expiresAt <= now) cache.delete(id);
}

export function rememberProbe(entry: Omit<CachedProbe, "probeId" | "expiresAt">, now = Date.now()): CachedProbe {
  sweep(now);
  // A Map keeps insertion order, so the first key is the oldest result.
  while (cache.size >= MAX_CACHED_PROBES) cache.delete(cache.keys().next().value!);
  const probeId = randomBytes(18).toString("base64url");
  const full: CachedProbe = { ...entry, probeId, expiresAt: now + PROBE_TTL_MS };
  cache.set(probeId, full);
  return full;
}

export function recallProbe(probeId: string, now = Date.now()): CachedProbe | undefined {
  sweep(now);
  return cache.get(probeId);
}

export function forgetProbe(probeId: string): void {
  cache.delete(probeId);
}

/** For tests. */
export function clearProbes(): void {
  cache.clear();
}

/* -------------------------------------------------------------- concurrency */

let running = 0;

/**
 * At most two tests at once: each starts a real program or opens a real
 * connection, and a page that is clicked repeatedly should not start a dozen.
 * A third is refused in plain words rather than queued behind a 20s wait the
 * person cannot see.
 */
export async function withProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_PROBES) {
    throw new HttpError(
      429,
      "busy",
      "Two servers are already being tested. Wait for one to finish, then press Test it again."
    );
  }
  running++;
  try {
    return await fn();
  } finally {
    running--;
  }
}

/* ------------------------------------------------------------- scratch files */

/**
 * A locked-keys file for one test: the keys just typed, plus copies of the
 * existing keys the server refers to. In a fresh temp folder (0700 from
 * mkdtemp) that `dispose` deletes.
 */
export function scratchSecretStore(
  materialized: MaterializedDraft,
  real: SecretStore
): { store: SecretStore; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "hmcp-test-it-"));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    writeFileSync(join(dir, "owner"), String(process.pid), { mode: 0o600 });
    const store = new SecretStore(join(dir, "secrets.json"));
    const now = new Date().toISOString();
    const up = materialized.upstream;
    const referenced = new Set([
      ...materialized.secretsReferenced,
      ...Object.values(up.transport === "http" ? up.headers : up.env).filter(isSecretRef).map((r) => r.secret),
      ...(up.transport === "http" && up.oauth ? [up.oauth.secret] : [])
    ]);
    for (const name of referenced) {
      const existing = real.get(name);
      if (existing) store.set(name, existing);
    }
    for (const s of materialized.secretsToCreate) {
      const entry: SecretEntry = { kind: "value", value: s.value, label: s.label, created_at: now, updated_at: now };
      store.set(s.name, entry);
    }
    return { store, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

/* ------------------------------------------------------------ crash leftovers */

/** Older than this, a scratch folder is from a test that can't still be running. */
const LEFTOVER_AGE_MS = PROBE_TIMEOUT_MS * 3;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * What a console killed mid-test (a crash, an out-of-memory kill, a laptop
 * losing power) leaves behind: a scratch locked-keys file holding a typed key,
 * and the server it was testing, still running. Run once when the console
 * starts. Only this user's folders are touched, only when the console that
 * made them is gone (or they are too old to belong to a running test), and a
 * server is stopped only if it is still orphaned and is the very process the
 * test recorded (same start time, so a reused pid is left alone).
 */
export function sweepTestLeftovers(options: { dir?: string; now?: number } = {}): { removed: string[]; stopped: number[] } {
  const base = options.dir ?? tmpdir();
  const now = options.now ?? Date.now();
  const removed: string[] = [];
  const stopped: number[] = [];
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return { removed, stopped };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (const name of names) {
    if (!/^hmcp-(test-it|probe)-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = join(base, name);
    try {
      const st = statSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      let owner: number | null = null;
      try {
        owner = Number(readFileSync(join(dir, "owner"), "utf8").trim()) || null;
      } catch {
        owner = null;
      }
      const ownerGone = owner !== null && owner !== process.pid && !alive(owner);
      const old = now - st.mtimeMs > LEFTOVER_AGE_MS;
      if (owner === process.pid || !(ownerGone || old)) continue;
      stopped.push(...stopRecordedChildren(dir));
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      /* a folder that vanished or can't be read is not ours to worry about */
    }
  }
  return { removed, stopped };
}

function stopRecordedChildren(dir: string): number[] {
  let text: string;
  try {
    text = readFileSync(join(dir, "children"), "utf8");
  } catch {
    return [];
  }
  // What each recorded process is now: its parent, and whether it is still the same process.
  const now = new Map<number, number>();
  for (const line of text.split("\n")) {
    const [pidText, lstart] = line.split("\t");
    const pid = Number(pidText);
    if (!pid || !lstart) continue;
    try {
      const ps = execFileSync("ps", ["-o", "ppid=,lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      const m = /^(\d+)\s+(.*)$/.exec(ps);
      if (m && m[2]!.trim() === lstart.trim()) now.set(pid, Number(m[1]));
    } catch {
      /* gone already */
    }
  }
  /*
   * Stopped: one still orphaned (adopted by init), and any recorded process
   * whose parent is one being stopped -- the real server under a wrapper
   * command (R2 N1, round 3). Nothing whose parent is a live, unrecorded
   * process is touched.
   */
  const stop = new Set<number>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of now) {
      if (!stop.has(pid) && (ppid === 1 || stop.has(ppid))) {
        stop.add(pid);
        grew = true;
      }
    }
  }
  const out: number[] = [];
  for (const pid of stop) {
    try {
      process.kill(pid, "SIGTERM");
      out.push(pid);
    } catch {
      /* gone already */
    }
  }
  return out;
}

/**
 * The gateway's policy as the test runs it: its own (or a new gateway's
 * default), with this server's address allowed. In memory only.
 */
export function scratchPolicy(base: Policy, upstream: Upstream, localNetwork: boolean, extraHosts: readonly string[] = []): Policy {
  const policy = structuredClone(base);
  const changes: PolicyChange[] = [
    ...egressChangesFor(upstream, { localNetwork }),
    ...extraHosts.map((host): PolicyChange => ({ kind: "egress-allow", host }))
  ];
  for (const change of changes) {
    if (change.kind === "egress-allow" && !policy.egress.allow.includes(change.host)) policy.egress.allow.push(change.host);
    if (change.kind === "egress-method" && !policy.egress.methods.map((m) => m.toUpperCase()).includes(change.method)) {
      policy.egress.methods.push(change.method);
    }
    if (change.kind === "egress-plain-http") policy.egress.allow_http = true;
    if (change.kind === "egress-local-network") {
      policy.egress.block_private_ips = false;
      policy.egress.allow_http = true;
      policy.egress.allow_ip_literals = true;
    }
  }
  return policy;
}

/* -------------------------------------------------------------------- probe */

/** How long a stopped test may take to finish stopping before its slot is given back anyway. */
export const PROBE_STOP_GRACE_MS = PROBE_TIMEOUT_MS;

/**
 * Runs `probeUpstream` (workstream F) with the limit and a hard stop a little
 * after its own timeout, and turns a throw into a failed outcome with a
 * problem code -- a test that crashes is still an answer for the page.
 *
 * The hard stop stops the test, not just the wait for it: it aborts the probe,
 * which closes the gateway it built and so the server it started, and then
 * waits for the probe to finish stopping. Until then this has not returned,
 * so the caller still holds the test's slot and its scratch locked-keys file;
 * a server left running in the background would be a third test the limit of
 * two cannot see, holding keys in a file about to be deleted. If stopping
 * itself hangs, the slot is given back after `PROBE_STOP_GRACE_MS`.
 */
export async function runProbe(
  spec: Upstream,
  options: {
    policy: Policy;
    secrets: SecretStore;
    cwd: string;
    packId?: string;
    within?: string[];
    /** Our own catalog's harmless first call (see probeUpstream). */
    checkCall?: { tool: string; args: Record<string, unknown> };
    /** Tests only: the probe's own limit and the hard stop, in place of the defaults. */
    timeoutMs?: number;
    hardStopMs?: number;
  }
): Promise<ProbeOutcome> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const failed = (err: unknown): ProbeOutcome => ({
    ok: false,
    problem: classifyUpstreamError(err, spec),
    tools: [],
    resources: 0,
    prompts: 0,
    findings: [],
    elapsedMs: Date.now() - started
  });
  const controller = new AbortController();
  let inner: Promise<{ outcome: ProbeOutcome } | { error: unknown }>;
  try {
    inner = probeUpstream(spec, {
      policy: options.policy,
      secrets: options.secrets,
      cwd: options.cwd,
      timeoutMs,
      signal: controller.signal,
      ...(options.packId ? { packId: options.packId } : {}),
      ...(options.within ? { within: options.within } : {}),
      ...(options.checkCall ? { checkCall: options.checkCall } : {})
    }).then(
      (outcome) => ({ outcome }),
      (error: unknown) => ({ error })
    );
  } catch (err) {
    return failed(err);
  }

  let timer: NodeJS.Timeout | undefined;
  const stop = new Promise<"stop">((done) => {
    timer = setTimeout(() => done("stop"), options.hardStopMs ?? timeoutMs + 5_000);
  });
  const first = await Promise.race([inner, stop]);
  clearTimeout(timer);
  if (first !== "stop") return "outcome" in first ? first.outcome : failed(first.error);

  const timedOut = Object.assign(new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`), { code: "ETIMEDOUT" });
  controller.abort(timedOut);
  let grace: NodeJS.Timeout | undefined;
  await Promise.race([
    inner,
    new Promise<void>((done) => {
      grace = setTimeout(done, PROBE_STOP_GRACE_MS);
    })
  ]);
  clearTimeout(grace);
  return failed(timedOut);
}

/**
 * Removes every typed key from something about to be sent to the browser.
 *
 * Belt and braces: the probe already keeps secrets out of what it reports,
 * but a server that prints its own key in an error message would otherwise
 * put it on the page. Values shorter than 4 characters are left alone; they
 * would match ordinary text and are not keys anyone types.
 */
export function scrubSecrets<T>(value: T, secrets: readonly string[]): T {
  const needles = secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  if (needles.length === 0) return value;
  let text = JSON.stringify(value);
  for (const needle of needles) {
    const encoded = JSON.stringify(needle).slice(1, -1);
    text = text.split(encoded).join("[locked key]");
  }
  return JSON.parse(text) as T;
}

/* -------------------------------------------------------------------- packs */

/**
 * Rule packs, from the gateway package: the same loader and applier Test it's
 * preview (probeUpstream) uses, so what is saved is what was shown.
 */
export type PackRuleShape = PackRuleOut;

export interface PackRules {
  readonly label: string;
  readonly rules: readonly PackRuleShape[];
  readonly skippedBounds: readonly string[];
}

/** The pack's rules for the tools the test actually saw, or null when there is no such pack. */
export async function packRulesFor(args: {
  packId: string | undefined;
  upstreamName: string;
  namespace: boolean;
  toolNames: readonly string[];
  within: readonly string[] | undefined;
}): Promise<PackRules | null> {
  if (!args.packId) return null;
  const pack = loadPacks().find((p) => p.name === args.packId);
  if (!pack) return null;
  const advertised = args.toolNames.map((t) => (args.namespace ? `${args.upstreamName}__${t}` : t));
  /*
   * A pack bounds paths to the folders chosen, all of them, exactly as Test
   * it's preview (probeUpstream) bounds them, so what is saved is what was shown.
   */
  const within = args.within;
  const applied = applyPack(pack, { upstreamName: args.upstreamName, namespace: args.namespace, advertised, within });
  return { label: pack.label, rules: applied.rules, skippedBounds: applied.skippedBounds };
}

/* -------------------------------------------------------------- sign-in */

/**
 * Whether an http server that refused the test offers a sign-in.
 *
 * The public list and a pasted address say nothing about sign-in, so a server
 * like Notion is first tried without one and answers 401. Asking its
 * well-known addresses (OAuth discovery, through a guard limited to the hosts
 * it names) tells "needs a key we do not have" from "sign in instead". A
 * server that does not answer within a few seconds is taken as no, and so is
 * one whose sign-in can't register this console by itself (UT2: GitHub).
 */
export async function offersSignIn(url: string, fetchFn: FetchLike, timeoutMs = 5_000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      // Only a sign-in a person can finish: without dynamic registration (github.com) it needs a developer's app ID, a dead end here.
      discover(url, fetchFn).then((d) => !!d.metadata.registration_endpoint),
      new Promise<boolean>((done) => {
        timer = setTimeout(() => done(false), timeoutMs);
      })
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
