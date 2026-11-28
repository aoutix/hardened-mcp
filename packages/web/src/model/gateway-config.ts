import { readFileSync } from "node:fs";
import { isMap, isScalar, isSeq, parseDocument, type Document, type Node, type Scalar } from "yaml";
import {
  applyPolicyBatch,
  LIVE_STATE_STALE_MS,
  canonicalJson,
  classifyAddress,
  isIpLiteral,
  isSecretRef,
  parsePolicy,
  sha256,
  writeAtomically,
  type ApprovalStore,
  type LiveConfigStateRow,
  type LiveRequest,
  type SecretValue
} from "hmcp-core";
import { GatewayConfigSchema, type GatewayConfig, type Upstream } from "hmcp-gateway";
import { HttpError, conflict, unprocessable } from "../http.js";

/**
 * Editing `gateway.yaml` from the console.
 *
 * Every write here goes through `commitGatewayText`, which is the whole of the
 * boundary: a digest lock, YAML that parses, a config the gateway's own schema
 * accepts, the two settings that decide whether the console may write policy
 * at all left exactly as they were, the policy itself left alone, and an
 * acknowledgement for any change that widens what reaches the model. Edits are
 * made through the `yaml` Document API, so comments and layout around the
 * edited node survive.
 *
 * A running gateway with `upstream_reload` (the default) applies a change to
 * `upstreams` live; any other change still waits for its next start. Which of
 * the two happened is read from what the running processes report -- see
 * `applyState` in routes/runtime.ts.
 */

/**
 * What the console shows in place of an upstream header or env value.
 *
 * Those two maps are where credentials live in this file, and the console does
 * not echo a credential back over its API. A value left as this marker on a
 * save keeps whatever is on disk for the same upstream and key.
 */
export const KEPT_SECRET = "[kept secret]";

/** The two settings no console write may change. See `assertGuardsUnchanged`. */
export const GUARDED_SETTINGS = ["policy_writes", "policy_overrides"] as const;

export interface GatewayFile {
  readonly path: string;
  readonly text: string;
  readonly digest: string;
  readonly config: GatewayConfig;
}

export function digestText(text: string): string {
  return sha256(text);
}

export function readGatewayFile(path: string): GatewayFile {
  const text = readFileSync(path, "utf8");
  const parsed = GatewayConfigSchema.safeParse(parseDocument(text).toJS());
  if (!parsed.success) throw unprocessable(`${path} is not a valid gateway config: ${issues(parsed.error)}`);
  return { path, text, digest: digestText(text), config: parsed.data };
}

/**
 * A gateway.yaml the schema rejects, read so it can be repaired.
 *
 * `text` is null when the file is not even YAML: the credential markers are
 * found by walking the YAML document, so text that does not parse cannot be
 * redacted, and is never sent to the browser.
 */
export interface BrokenGatewayFile {
  readonly path: string;
  readonly text: string | null;
  readonly digest: string;
  readonly error: string;
}

/** The file when it is valid, or what is wrong with it when it is not. */
export function readGatewayFileOrBroken(path: string): GatewayFile | BrokenGatewayFile {
  const text = readFileSync(path, "utf8");
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    return { path, text: null, digest: digestText(text), error: `not valid YAML: ${doc.errors[0]!.message}` };
  }
  const parsed = GatewayConfigSchema.safeParse(doc.toJS());
  if (!parsed.success) {
    return {
      path,
      text: redactBrokenText(text),
      digest: digestText(text),
      error: `not a valid gateway config: ${issues(parsed.error)}`
    };
  }
  return { path, text, digest: digestText(text), config: parsed.data };
}

export function isBroken(file: GatewayFile | BrokenGatewayFile): file is BrokenGatewayFile {
  return "error" in file;
}

/**
 * Repairs a gateway.yaml the schema rejects.
 *
 * The usual checks compare against the parsed config before the edit, and a
 * broken file has none, so this path holds the line differently:
 *  - the broken text must still be YAML, so the guards' values on disk can be
 *    read from it (a file that is not even YAML is refused: there is nothing
 *    to compare the guards against);
 *  - `policy_writes`, `policy_overrides` and `policy:` must come out exactly as
 *    the broken file has them, reading an absent guard as its schema default;
 *  - the save always counts as loosening, because what it widens cannot be
 *    computed against a file the gateway could not load.
 */
export function repairGatewayText(args: {
  file: BrokenGatewayFile;
  text: string;
  expectedDigest: string;
  acknowledgedLoosens: boolean;
}): { after: GatewayConfig; previousDigest: string; digest: string } {
  const { file } = args;
  if (args.expectedDigest !== file.digest) {
    throw conflict(
      "gateway.yaml changed since it was read. Reload it and make the change again, so nothing written in " +
        "the meantime is overwritten."
    );
  }
  const current = readFileSync(file.path, "utf8");
  const doc = parseDocument(current);
  if (doc.errors.length > 0) {
    throw unprocessable(
      "gateway.yaml is not valid YAML, so the console cannot tell what its write permissions were. Fix the " +
        "file in a text editor."
    );
  }
  const raw = (doc.toJS() ?? {}) as Record<string, unknown>;
  const after = parseGatewayText(args.text);
  for (const key of GUARDED_SETTINGS) {
    const before = raw[key] === undefined ? GatewayConfigSchema.shape[key].parse(undefined) : raw[key];
    if (before !== after[key]) {
      throw new HttpError(
        403,
        "forbidden",
        `${key} cannot be changed from the console. It decides whether the console may change policy at ` +
          `all, so a console that could change it would be giving itself permission. Edit gateway.yaml directly.`
      );
    }
  }
  if (canonicalJson(raw["policy"] ?? null) !== canonicalJson(after.policy)) {
    throw unprocessable(
      `this repair would change the policy (the "policy:" entry), which is not edited here. Change rules and ` +
        `settings on the Protection settings page, where each change is checked.`
    );
  }
  if (!args.acknowledgedLoosens) {
    throw unprocessable(
      "this file could not be loaded, so what a repair lets through cannot be compared with what was there. " +
        "Confirm the repair to save it.",
      { needs: "loosens", loosens: ["repairing a gateway.yaml that could not be loaded"] }
    );
  }
  writeAtomically(file.path, args.text);
  return { after, previousDigest: file.digest, digest: digestText(args.text) };
}

/* ------------------------------------------------------------- secrets */

interface SecretSite {
  readonly upstream: string;
  readonly field: "headers" | "env";
  readonly key: string;
  readonly node: Scalar;
}

/** Every header value of an HTTP upstream and env value of a stdio one. */
function secretSites(doc: Document): SecretSite[] {
  const out: SecretSite[] = [];
  const upstreams = doc.get("upstreams", true);
  if (!isSeq(upstreams)) return out;
  for (const item of upstreams.items) {
    if (!isMap(item)) continue;
    const name = String(item.get("name") ?? "");
    for (const field of ["headers", "env"] as const) {
      const map = item.get(field, true);
      if (!isMap(map)) continue;
      for (const pair of map.items) {
        if (isScalar(pair.key) && isScalar(pair.value)) {
          out.push({ upstream: name, field, key: String(pair.key.value), node: pair.value });
        }
      }
    }
  }
  return out;
}

/** Replaces source ranges back to front, so earlier offsets stay valid. */
function spliceRanges(text: string, edits: { start: number; end: number; with: string }[]): string {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.with + out.slice(edit.end);
  }
  return out;
}

/**
 * The file as the console shows it: byte for byte, except that each credential
 * value is replaced in place by the marker. Done on source ranges rather than
 * by re-serialising, so what the editor shows is the file's own layout.
 */
export function redactText(text: string): string {
  const doc = parseDocument(text);
  const edits = secretSites(doc)
    .filter((s) => s.node.range)
    .map((s) => ({ start: s.node.range![0], end: s.node.range![1], with: JSON.stringify(KEPT_SECRET) }));
  return spliceRanges(text, edits);
}

/** A key whose value is treated as a credential in a file whose shape cannot be trusted. */
const CREDENTIAL_KEY = /(token|secret|key|password|passw|auth|authorization|bearer|cookie|credential|api[-_]?key)/i;
/** Maps whose every value is treated as a credential, at any depth. `header` is the likely typo. */
const CREDENTIAL_MAPS = new Set(["headers", "header", "env"]);

interface PathSite {
  readonly path: string;
  readonly node: Scalar;
}

/**
 * Every scalar a broken file might hold a credential in, keyed by its document
 * path.
 *
 * `secretSites` knows where credentials live only when the file has the shape
 * the schema expects; a file the schema rejects may have upstreams as a map,
 * a `header:` typo, or a token at the top level. So this walks the whole
 * document and takes everything under a credential-looking key, and
 * everything under a `headers`, `header` or `env` map, however deep.
 */
function conservativeSites(doc: Document): PathSite[] {
  const out: PathSite[] = [];
  const walk = (node: unknown, path: readonly (string | number)[], secret: boolean) => {
    if (isScalar(node)) {
      if (secret) out.push({ path: JSON.stringify(path), node });
    } else if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : "";
        walk(pair.value, [...path, key], secret || CREDENTIAL_KEY.test(key) || CREDENTIAL_MAPS.has(key));
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, i) => walk(item, [...path, i], secret));
    }
  };
  walk(doc.contents, [], false);
  return out;
}

/**
 * The redaction for a file the schema rejects: everything `conservativeSites`
 * finds, as well as everything `redactText` would.
 */
export function redactBrokenText(text: string): string {
  const doc = parseDocument(text);
  const nodes = new Set<Node>([...secretSites(doc).map((s) => s.node), ...conservativeSites(doc).map((s) => s.node)]);
  const edits = [...nodes]
    .filter((n) => n.range)
    .map((n) => ({ start: n.range![0], end: n.range![1], with: JSON.stringify(KEPT_SECRET) }));
  return spliceRanges(text, edits);
}

/**
 * A value as the browser may see it. A `{ secret: name }` reference is shown
 * as itself -- it names a locked key, it does not contain one, and the page
 * needs it to say "uses your GitHub key". A literal is a credential as far as
 * anyone can tell, and is replaced by the marker.
 */
function redactValue(value: SecretValue): SecretValue {
  return isSecretRef(value) ? value : KEPT_SECRET;
}

export function redactUpstream(upstream: Upstream): Upstream {
  if (upstream.transport === "http") {
    return { ...upstream, headers: Object.fromEntries(Object.entries(upstream.headers).map(([k, v]) => [k, redactValue(v)])) };
  }
  return { ...upstream, env: Object.fromEntries(Object.entries(upstream.env).map(([k, v]) => [k, redactValue(v)])) };
}

export function redactConfig(config: GatewayConfig): GatewayConfig {
  return { ...config, upstreams: config.upstreams.map(redactUpstream) };
}

/**
 * Puts the real values back wherever the marker was left in a submitted text.
 *
 * Copied from the current file's own source, so a credential never passes
 * through the browser in either direction. A marker with nothing to keep -- an
 * upstream or key that does not exist on disk -- is refused, rather than
 * written as the literal word.
 */
export function restoreSecretsInText(submitted: string, current: string): string {
  const currentDoc = parseDocument(current);
  const submittedDoc = parseDocument(submitted);
  const now = secretSites(currentDoc);
  const edits: { start: number; end: number; with: string }[] = [];
  const handled = new Set<Node>();
  for (const site of secretSites(submittedDoc)) {
    if (site.node.value !== KEPT_SECRET || !site.node.range) continue;
    handled.add(site.node);
    const original = now.find((s) => s.upstream === site.upstream && s.field === site.field && s.key === site.key);
    if (!original?.node.range) {
      throw unprocessable(
        `${site.field}.${site.key} on "${site.upstream}" is marked ${KEPT_SECRET}, but there is no saved value ` +
          `to keep. Type the value.`
      );
    }
    edits.push({
      start: site.node.range[0],
      end: site.node.range[1],
      with: current.slice(original.node.range[0], original.node.range[1])
    });
  }
  /*
   * Any other marker is one a broken file's redaction left (`redactBrokenText`).
   * It is restored from the same document path, and only from a value that
   * redaction would itself have hidden; anything else is refused rather than
   * written as the literal word.
   */
  const byPath = new Map(conservativeSites(currentDoc).map((s) => [s.path, s.node]));
  for (const site of conservativeSites(submittedDoc)) {
    if (site.node.value !== KEPT_SECRET || !site.node.range || handled.has(site.node)) continue;
    handled.add(site.node);
    const original = byPath.get(site.path);
    if (!original?.range) {
      throw unprocessable(`${site.path} is marked ${KEPT_SECRET}, but there is no saved value there to keep. Type the value.`);
    }
    edits.push({ start: site.node.range[0], end: site.node.range[1], with: current.slice(original.range[0], original.range[1]) });
  }
  let stray: string | null = null;
  const find = (node: unknown, path: readonly (string | number)[]) => {
    if (stray) return;
    if (isScalar(node) && node.value === KEPT_SECRET && !handled.has(node)) stray = JSON.stringify(path);
    else if (isMap(node)) for (const pair of node.items) find(pair.value, [...path, isScalar(pair.key) ? String(pair.key.value) : ""]);
    else if (isSeq(node)) node.items.forEach((item, i) => find(item, [...path, i]));
  };
  find(submittedDoc.contents, []);
  if (stray) {
    throw unprocessable(`${stray} is marked ${KEPT_SECRET}, but nothing saved there is kept secret. Type the value.`);
  }
  return spliceRanges(submitted, edits);
}

/** The same, for an upstream submitted as an object. */
export function restoreSecretsInUpstream(submitted: Upstream, current: Upstream | undefined): Upstream {
  const field = submitted.transport === "http" ? "headers" : "env";
  // A `{ secret }` reference is not the marker, so it passes through as written.
  const values = (submitted as Record<string, unknown>)[field] as Record<string, SecretValue>;
  const kept = current && current.transport === submitted.transport
    ? ((current as Record<string, unknown>)[field] as Record<string, SecretValue>)
    : {};
  const out: Record<string, SecretValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== KEPT_SECRET) {
      out[key] = value;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(kept, key)) {
      throw unprocessable(`${field}.${key} is marked ${KEPT_SECRET}, but there is no saved value to keep. Type the value.`);
    }
    out[key] = kept[key]!;
  }
  return { ...submitted, [field]: out } as Upstream;
}

/* ------------------------------------------------------------ loosening */

const STRENGTH: Record<string, number> = { deny: 3, strip: 2, annotate: 1, accept: 0 };

/** Which way a tool-level override falls back, when it is removed. */
function fallbackFor(config: GatewayConfig, tool: string): string {
  if (config.namespace) {
    const upstream = config.upstreams.find((u) => tool.startsWith(`${u.name}__`));
    if (upstream?.on_injection) return upstream.on_injection;
  }
  return config.on_injection;
}

/**
 * Every way a change widens what this gateway lets through, in plain words.
 *
 * Each one needs `acknowledged.loosens`. They are the changes where a person
 * clicking through a form could make the gateway quietly protect less: a
 * weaker answer to a poisoned description, a renamed gateway or tool set that
 * strands every switch and pin stored under the old names, and credentials or
 * environment handed to a server that did not have them.
 */
export function gatewayLoosens(before: GatewayConfig, after: GatewayConfig): string[] {
  const out: string[] = [];
  const weaker = (a: string, b: string) => (STRENGTH[b] ?? 0) < (STRENGTH[a] ?? 0);

  if (weaker(before.on_injection, after.on_injection)) {
    out.push(`hidden instructions in a tool description are handled with "${after.on_injection}" instead of "${before.on_injection}"`);
  }
  for (const u of after.upstreams) {
    const was = before.upstreams.find((b) => b.name === u.name);
    if (!was) {
      // A new server is graded against the gateway-wide setting it would otherwise have had.
      const b = u.on_injection ?? after.on_injection;
      if (weaker(after.on_injection, b)) {
        out.push(`new server "${u.name}" handles hidden instructions with "${b}" instead of "${after.on_injection}"`);
      }
      continue;
    }
    const a = was.on_injection ?? before.on_injection;
    const b = u.on_injection ?? after.on_injection;
    if (weaker(a, b) && (was.on_injection !== undefined || u.on_injection !== undefined)) {
      out.push(`"${u.name}" handles hidden instructions with "${b}" instead of "${a}"`);
    }
  }
  const tools = new Set([...Object.keys(before.injection_overrides), ...Object.keys(after.injection_overrides)]);
  for (const tool of tools) {
    const a = before.injection_overrides[tool] ?? fallbackFor(before, tool);
    const b = after.injection_overrides[tool] ?? fallbackFor(after, tool);
    if (weaker(a, b)) {
      out.push(
        b === "accept"
          ? `"${tool}" keeps its description exactly as written, even where it looks like hidden instructions`
          : `"${tool}" handles hidden instructions with "${b}" instead of "${a}"`
      );
    }
  }
  if (before.name !== after.name) {
    out.push(
      `renaming the gateway moves it to a new identity: tools switched off, pre-approvals and reviewed tool ` +
        `changes are stored under the old name and stop applying`
    );
  }
  if (before.namespace !== after.namespace) {
    out.push(
      `every tool is renamed, so tools switched off, rules naming a tool and reviewed tool changes stop applying`
    );
  }
  for (const u of after.upstreams) {
    const was = before.upstreams.find((b) => b.name === u.name);
    /*
     * Compared by name, so a raw edit that reuses a server's name for a new
     * destination lands here too: its kept-secret values are restored by name,
     * and would otherwise follow it there unremarked.
     */
    const destination = (x: Upstream) =>
      canonicalJson(x.transport === "http" ? { t: x.transport, url: x.url } : { t: x.transport, command: x.command, args: x.args });
    const carries =
      u.transport === "http" ? Object.keys(u.headers).length > 0 : Object.keys(u.env).length > 0 || u.pass_env.length > 0;
    if (was && carries && destination(was) !== destination(u)) {
      out.push(`server "${u.name}" now points somewhere else and keeps its saved credentials`);
    }
    if (u.transport === "http" && u.credential_passthrough.enabled) {
      const had = was?.transport === "http" && was.credential_passthrough.enabled;
      if (!had) out.push(`"${u.name}" is sent each caller's own credential (${u.credential_passthrough.header})`);
    }
    if (u.transport === "stdio") {
      const had = new Set(was?.transport === "stdio" ? was.pass_env : []);
      const added = u.pass_env.filter((n) => !had.has(n));
      if (added.length > 0) out.push(`"${u.name}" is given ${added.join(", ")} from the gateway's environment`);
    }
  }
  return out;
}

/* --------------------------------------------------------------- commit */

export interface CommitResult {
  readonly before: GatewayConfig;
  readonly after: GatewayConfig;
  readonly previousDigest: string;
  readonly digest: string;
  readonly loosens: string[];
}

function issues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`).join("; ");
}

/** Parses and validates text as a gateway config, or says why it is not one. */
export function parseGatewayText(text: string): GatewayConfig {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw unprocessable(`not valid YAML: ${doc.errors[0]!.message}`);
  const parsed = GatewayConfigSchema.safeParse(doc.toJS());
  if (!parsed.success) throw unprocessable(`not a valid gateway config: ${issues(parsed.error)}`);
  return parsed.data;
}

/**
 * The guard on the guard.
 *
 * `policy_writes` and `policy_overrides` decide whether this console may write
 * policy at all. A console that could change them would be granting itself
 * permission, so no write from here may, in either direction -- tightening
 * them is a reviewed edit to the file too.
 */
export function assertGuardsUnchanged(before: GatewayConfig, after: GatewayConfig): void {
  for (const key of GUARDED_SETTINGS) {
    if (before[key] !== after[key]) {
      throw new HttpError(
        403,
        "forbidden",
        `${key} cannot be changed from the console. It decides whether the console may change policy at ` +
          `all, so a console that could change it would be giving itself permission. Edit gateway.yaml directly.`
      );
    }
  }
  if (canonicalJson(before.policy) !== canonicalJson(after.policy)) {
    throw unprocessable(
      `this edit would change the policy (the "policy:" entry), which is not edited here. Change rules and ` +
        `settings on the Protection settings page, where each change is checked.`
    );
  }
}

/**
 * The one place a gateway.yaml is written from the console.
 *
 * `intended` is the caller's own assertion that nothing outside the part it
 * meant to change has changed: a check on the parsed result rather than on the
 * edit, so a Document API surprise cannot widen a write.
 */
export function commitGatewayText(args: {
  file: GatewayFile;
  text: string;
  expectedDigest: string;
  acknowledgedLoosens: boolean;
  intended?: (before: GatewayConfig, after: GatewayConfig) => string | null;
}): CommitResult {
  const { file } = args;
  if (args.expectedDigest !== file.digest) {
    throw conflict(
      "gateway.yaml changed since it was read. Reload it and make the change again, so nothing written in " +
        "the meantime is overwritten."
    );
  }
  const after = parseGatewayText(args.text);
  assertGuardsUnchanged(file.config, after);
  const stray = args.intended?.(file.config, after) ?? null;
  if (stray) throw unprocessable(`refused: ${stray}`);

  const loosens = gatewayLoosens(file.config, after);
  if (loosens.length > 0 && !args.acknowledgedLoosens) {
    throw unprocessable(`this change lets more through and needs confirming: ${loosens.join("; ")}`, { needs: "loosens", loosens });
  }

  writeAtomically(file.path, args.text);
  return { before: file.config, after, previousDigest: file.digest, digest: digestText(args.text), loosens };
}

/** Every top-level key but these, canonicalised, for an "only this changed" check. */
export function sameExcept(before: GatewayConfig, after: GatewayConfig, keys: readonly string[]): boolean {
  const strip = (c: GatewayConfig) =>
    canonicalJson(Object.fromEntries(Object.entries(c).filter(([k]) => !keys.includes(k))));
  return strip(before) === strip(after);
}

/* ------------------------------------------------------------------ diff */

export interface DiffLine {
  readonly op: " " | "+" | "-";
  readonly line: string;
}

/**
 * A line diff, for a preview, as a flat op/line list: the gateway editor's
 * shape. The policy editor's diff is hunked instead -- see `lineDiff` in
 * routes/policy.ts. Longest common subsequence, which is quadratic,
 * so a pair of files too large for it falls back to "all removed, all added" --
 * still correct, just less helpful.
 */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split("\n");
  const y = b.split("\n");
  if (x.length * y.length > 4_000_000) {
    return [...x.map((line) => ({ op: "-" as const, line })), ...y.map((line) => ({ op: "+" as const, line }))];
  }
  const n = x.length;
  const m = y.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: " ", line: x[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: "-", line: x[i++]! });
    else out.push({ op: "+", line: y[j++]! });
  }
  while (i < n) out.push({ op: "-", line: x[i++]! });
  while (j < m) out.push({ op: "+", line: y[j++]! });
  return out;
}

/* ------------------------------------------------- policy changes for a server */

/**
 * What adding a server needs from the policy beside it: its address allowed,
 * POST allowed (opening a Streamable HTTP session is a POST), private
 * addresses allowed for a server on this computer, and the ready-made rules
 * for it.
 */
export type PolicyChange =
  | { readonly kind: "egress-allow"; readonly host: string }
  | { readonly kind: "egress-method"; readonly method: string }
  | { readonly kind: "egress-local-network" }
  /** Plain http:// to a public host: only `allow_http`, private addresses stay refused. */
  | { readonly kind: "egress-plain-http" }
  | {
      readonly kind: "rule";
      readonly rule: { readonly id: string; readonly match: string; readonly effect?: string; readonly decision: string } & Record<
        string,
        unknown
      >;
    };

export interface PolicyBatchResult {
  readonly text: string;
  /** Plain words, one per change that lets more through. */
  readonly loosens: string[];
  /** False when every change was already in the file. */
  readonly changed: boolean;
  /** Rule ids written new, written over an older copy, and left out (with why). */
  readonly rulesAdded: readonly string[];
  readonly rulesReplaced: readonly string[];
  readonly rulesSkipped: readonly { readonly id: string; readonly why: string }[];
}

/** A batch that changed nothing, for a policy that was not edited at all. */
export function unchangedBatch(text: string): PolicyBatchResult {
  return { text, loosens: [], changed: false, rulesAdded: [], rulesReplaced: [], rulesSkipped: [] };
}

/**
 * ADAPTER for core's `applyPolicyBatch(policyText, changes)` (workstream A,
 * core/src/policy-batch.ts). Until that lands this applies the changes itself
 * through the yaml Document API, so comments and layout around them survive;
 * at merge this body becomes a one-line call (translating `PolicyChange` if
 * A's shape differs).
 */
export function applyPolicyChanges(policyText: string, changes: readonly PolicyChange[], source = "policy.yaml"): PolicyBatchResult {
  /*
   * Core's batch edit does the work (comments survive; each rule is checked
   * like any other console write; a rule a person wrote for the same tool
   * wins over a pack's, and a new rule goes above the first rule that would
   * otherwise catch its tool). This only maps the console's change list onto it.
   */
  const egressAllowAdd: string[] = [];
  const egressMethodsAdd: string[] = [];
  const rules: unknown[] = [];
  let localNetwork = false;
  let plainHttp = false;
  for (const change of changes) {
    if (change.kind === "egress-allow") egressAllowAdd.push(change.host);
    else if (change.kind === "egress-method") egressMethodsAdd.push(change.method.toUpperCase());
    else if (change.kind === "egress-local-network") localNetwork = true;
    else if (change.kind === "egress-plain-http") plainHttp = true;
    else rules.push(change.rule);
  }
  try {
    const result = applyPolicyBatch(policyText, {
      egressAllowAdd,
      egressMethodsAdd,
      ...(localNetwork
        ? { egress: { block_private_ips: false, allow_http: true, allow_ip_literals: true } }
        : plainHttp
          ? { egress: { allow_http: true } }
          : {}),
      rules
    });
    /*
     * Core names a rule by its id ("pack-filesystem-write_file"), twice; a
     * person deciding whether to confirm needs the tool it lets through. Keep
     * core's sentences for the network, and say the rule ones by tool.
     */
    const added = new Set([...result.rulesAdded, ...result.rulesReplaced]);
    const loosens = result.loosens.filter((line) => !/^(new )?rule "/.test(line));
    for (const rule of rules as { id: string; match: string; effect?: string; decision: string }[]) {
      if (added.has(rule.id) && rule.decision === "allow" && rule.effect !== "read") {
        // The match is "<server>__<tool>"; the person knows the tool by its own name.
        const sep = rule.match.indexOf("__");
        const tool = sep >= 0 ? rule.match.slice(sep + 2) : rule.match;
        loosens.push(`“${tool}” runs without asking you, even when protection is on`);
      }
    }
    if ((localNetwork || plainHttp) && result.changed) {
      loosens.push("This applies to every server your toolbox reaches over the network, not only this one");
    }
    return {
      text: result.text,
      loosens,
      changed: result.changed,
      rulesAdded: result.rulesAdded,
      rulesReplaced: result.rulesReplaced,
      rulesSkipped: result.rulesSkipped
    };
  } catch (err) {
    throw unprocessable(`the policy changes for this server could not be made to ${source}: ${(err as Error).message}`);
  }
}

/**
 * The refusal for a toolbox with `policy_overrides: false`, which lets the
 * console tighten its policy but never loosen it -- the same line core's
 * `writePolicyBatch` holds. Acknowledging would not change the answer, so
 * this carries no `needs: "loosens"`: the page must not offer a confirm
 * button that can only fail. Throws when `loosens` is not empty.
 */
export function refuseIfOverridesOff(config: GatewayConfig, loosens: readonly string[]): void {
  if (config.policy_overrides !== false || loosens.length === 0) return;
  throw unprocessable(
    "This toolbox is set so the console can't loosen its protection, and this would: " +
      `${loosens.join("; ")}. Nothing was saved. Whoever looks after this toolbox can make the change in its ` +
      "policy.yaml (it has policy_overrides: false in its gateway.yaml), or you can add the server to another toolbox.",
    { problem: "overrides-off", loosens: [...loosens] }
  );
}

/**
 * policy.yaml without the rules the console or a pack wrote for one server:
 * ids starting `pack-` or `console-` whose `match` names a tool of that
 * server (`<upstream>__...`). Removing a server otherwise leaves them behind,
 * deciding tools that no longer exist -- and deciding them again, unseen, for
 * a different server later added under the same name.
 *
 * A rule a person wrote is never touched, and neither is `egress`: another
 * server may share an address. Edited through the Document API so comments
 * survive, and checked to have removed exactly those rules.
 */
export function removeRulesWrittenFor(policyText: string, upstream: string): { text: string; removed: string[] } {
  const doc = parseDocument(policyText);
  if (doc.errors.length > 0) throw new Error(`the policy is not valid YAML: ${doc.errors[0]!.message}`);
  const seq = doc.get("rules", true);
  if (!isSeq(seq)) return { text: policyText, removed: [] };
  const removed: string[] = [];
  for (let i = seq.items.length - 1; i >= 0; i--) {
    const item = seq.items[i];
    if (!isMap(item)) continue;
    const id = item.get("id");
    const match = item.get("match");
    if (typeof id !== "string" || typeof match !== "string") continue;
    if (!(id.startsWith("pack-") || id.startsWith("console-")) || !match.startsWith(`${upstream}__`)) continue;
    /*
     * The note written above a console rule ("Set from the console by ...:
     * run it without asking") goes with it. Left behind, it reads as a live
     * allow rule with nothing under it. The first item's note is parsed onto
     * the list itself; anything there not written by the console stays.
     */
    if (i === 0 && seq.commentBefore && /Set from the console|ready-made/i.test(seq.commentBefore)) seq.commentBefore = undefined;
    seq.items.splice(i, 1);
    removed.unshift(id);
  }
  if (removed.length === 0) return { text: policyText, removed };
  const text = doc.toString({ lineWidth: 0 });
  const before = parsePolicy(parseDocument(policyText).toJS(), "policy.yaml");
  const after = parsePolicy(parseDocument(text).toJS(), "the edited policy");
  const gone = new Set(removed);
  if (canonicalJson({ ...before, rules: before.rules.filter((r) => !gone.has(r.id)) }) !== canonicalJson(after)) {
    throw new Error("the edit changed something other than those rules");
  }
  return { text, removed };
}

/**
 * Whether the egress guard refuses this host unless private addresses are
 * allowed: `localhost`, and any literal in loopback, link-local or private
 * space. The same test adopt-plan.ts makes.
 */
export function isLocalHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (!isIpLiteral(bare)) return false;
  return classifyAddress(bare).blocked;
}

/**
 * The allow-list entry for one server: its host, with its port when the
 * address names one, so allowing a server on :3845 does not open every other
 * port on that host. An IPv6 literal stays bare -- `::1:3845` cannot be told
 * apart from an address -- which is the old, wider behaviour for that case only.
 */
function allowEntryFor(url: URL): string {
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  return url.port && !bare.includes(":") ? `${bare}:${url.port}` : bare;
}

/**
 * The changes an upstream needs for its own address, before any rule pack.
 *
 * The one place this is worked out: Test it's scratch policy and install both
 * call it, so what is saved is what was tested. A server on this computer or
 * the local network needs the guard's private-address, bare-IP and plain-http
 * protections off; one on a public host reached over plain http needs only
 * plain http. `localNetwork` is what the draft found (a private address);
 * it can only add to what the address itself says, never take it away.
 */
export function egressChangesFor(upstream: Upstream, options: { localNetwork?: boolean } = {}): PolicyChange[] {
  if (upstream.transport !== "http") return [];
  const url = new URL(upstream.url);
  const out: PolicyChange[] = [
    { kind: "egress-allow", host: allowEntryFor(url) },
    { kind: "egress-method", method: "POST" }
  ];
  if (options.localNetwork === true || isLocalHost(url.hostname)) out.push({ kind: "egress-local-network" });
  else if (url.protocol === "http:") out.push({ kind: "egress-plain-http" });
  return out;
}

/* ------------------------------------------------------------- live state */

/**
 * ADAPTER for the live-state methods workstream A adds to `ApprovalStore`
 * (`readLiveState`, `requestLive`). Called through here so a store without
 * them yet (phase 0) reads as "nothing reports live state", and the merge is a
 * one-line change at most.
 */
interface LiveStateMethods {
  readLiveState?(component: string): LiveConfigStateRow[];
  requestLive?(component: string, upstream: string, kind: LiveRequest["kind"]): unknown;
}

/** The rows of gateway processes still beating, newest heartbeat first. */
export function liveRows(store: ApprovalStore, component: string, now = Date.now()): LiveConfigStateRow[] {
  const read = (store as unknown as LiveStateMethods).readLiveState;
  if (typeof read !== "function") return [];
  return read
    .call(store, component)
    .filter((r) => now - Date.parse(r.heartbeat_at) <= LIVE_STATE_STALE_MS)
    .sort((a, b) => Date.parse(b.heartbeat_at) - Date.parse(a.heartbeat_at));
}

/** Asks running gateways to retry one server now. False when the store cannot take requests. */
export function requestRetry(store: ApprovalStore, component: string, upstream: string): boolean {
  const request = (store as unknown as LiveStateMethods).requestLive;
  if (typeof request !== "function") return false;
  request.call(store, component, upstream, "retry");
  return true;
}

export type ApplyState = "live" | "pending" | "not-running" | "needs-restart";

/**
 * A gateway's refusal in words a person can act on. The gateway writes for a
 * log ("gateway.yaml changed connect_timeout_ms, which a running gateway cannot
 * pick up..."); the console shows this instead, with the setting's own name
 * kept in brackets for whoever wants to look it up.
 */
export function plainRefusal(refusal: string): string {
  const changed = /^gateway\.yaml changed (.+?), which a running gateway cannot pick up/.exec(refusal);
  if (changed) {
    const serversMove = /The servers were updated|Server changes are still applied/.test(refusal);
    return (
      `Your AI app is still using the toolbox as it was before a setting changed (${changed[1]}). ` +
      `That setting only takes effect when the app starts` +
      (serversMove ? `. Servers you add or change still reach the app straight away. ` : `, and nothing else you change reaches the app until then. `) +
      `Quit the app completely and open it again.`
    );
  }
  const broken = /^gateway\.yaml could not be used[^:]*: (.*)$/s.exec(refusal);
  if (broken) {
    return `The toolbox's settings file has a mistake in it, so your AI app kept using the settings from before. Fix the file and save it again. (${broken[1]})`;
  }
  return refusal;
}

/**
 * Whether a gateway's published refusal can only be cleared by a restart.
 * A file that did not parse ("could not be used") is cleared by the next good
 * write, so it does not count; a change outside `upstreams` does.
 */
export function refusalNeedsRestart(refusal: string | null | undefined): boolean {
  if (!refusal) return false;
  return !/^gateway\.yaml could not be used/.test(refusal);
}

/**
 * Whether that refusal also holds back changes to the servers. A gateway that
 * carries server changes past a standing refusal says so ("The servers were
 * updated"); one that does not refuses the whole file.
 */
export function refusalBlocksServers(refusal: string | null | undefined): boolean {
  return refusalNeedsRestart(refusal) && !/The servers were updated|Server changes are still applied/.test(refusal!);
}

/**
 * What a write to gateway.yaml means for what is running.
 *
 * Only `upstreams` changes are applied live, and only by a gateway with
 * `upstream_reload` on; anything else waits for its next start. `running`
 * covers a gateway from before live state existed, which announces itself but
 * writes no live rows: it can only pick the change up by restarting.
 */
export function applyStateFor(args: {
  rows: readonly LiveConfigStateRow[];
  running: boolean;
  upstreamsOnly: boolean;
  upstreamReload: boolean;
  digest: string;
}): ApplyState {
  if (args.rows.length === 0) return args.running ? "needs-restart" : "not-running";
  if (!args.upstreamsOnly || !args.upstreamReload) return "needs-restart";
  /*
   * A running gateway already refused an earlier change it can only take at
   * start (a timeout, the namespace...). Until it restarts, the file it is
   * handed still differs from what it runs outside `upstreams`, so this
   * write, however small, is refused with it: answering "pending" would
   * leave the person waiting for a server that never appears.
   */
  if (args.rows.some((r) => r.config_digest !== args.digest && refusalBlocksServers(r.refusal))) return "needs-restart";
  if (args.rows.every((r) => r.config_digest === args.digest)) return "live";
  return "pending";
}
