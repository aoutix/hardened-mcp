/**
 * Turning a draft plus what the user typed into a gateway.yaml upstream.
 *
 * The catalog, the public list, pasted instructions and the hand-written form
 * all end here, so the rules that keep a key out of gateway.yaml are applied
 * once:
 *
 * - a secret field only ever becomes `{ secret: <name> }`; its value goes to
 *   `secretsToCreate`, to be written to the locked-keys file;
 * - a secret field inlined into a string is refused, not substituted;
 * - a sign-in (`oauth: true`) refers to a locked key that sign-in creates, so
 *   it is listed in `secretsReferenced` and never created here.
 */
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { classifyAddress, embeddedIPv4, isIpLiteral, SECRET_NAME, SECRET_VALUE_PATTERNS } from "hmcp-core";
import { UpstreamSchema, type Upstream } from "./config.js";
import type {
  CatalogEntry,
  CatalogField,
  DraftServer,
  FieldValues,
  LaunchTemplate,
  MaterializedDraft,
  TemplateValue
} from "./contracts.js";

/** The value key a sign-in's locked-key name travels under (set by the UI). */
export const SIGN_IN_VALUE = "__signin";

/**
 * The value key that says "use this saved locked key for this field":
 * `__saved.<field id>` set to the key's name. The person picks it; it is
 * never inferred for a server from the public list, a paste or the form.
 */
export const SAVED_KEY_PREFIX = "__saved.";

/**
 * The value key that says "this address is on my own computer or network,
 * test it": needed before a server from the public list or a paste is
 * tested at a private or loopback address, because testing lifts the
 * private-address protection for that one host.
 */
export const LOCAL_OK_VALUE = "__local_ok";

/** Words for a stranger's draft that points at this computer or the local network. */
export function localAddressWarning(kind: AddressKind): string | null {
  if (kind === "loopback") {
    return "This connects to a program on this computer, not to a website. Only go on if you started that program yourself.";
  }
  if (kind === "private") {
    return "This connects to a device on your own network, such as a router or another computer, not to a website. Only go on if you know what is there.";
  }
  if (kind === "link-local") {
    return "This address is reserved for this computer's own network settings and for cloud services' private data, so it can't be used for a server.";
  }
  return null;
}

/** A catalog entry's variant as a draft the UI can render. */
export function draftFromCatalog(entry: CatalogEntry, variantId?: string): DraftServer {
  const variant = variantId === undefined ? entry.variants[0] : entry.variants.find((v) => v.id === variantId);
  if (!variant) {
    throw new Error(`"${entry.name}" has no option called "${variantId}"`);
  }
  const used = new Set(variant.fields ?? []);
  const fields = entry.fields.filter((f) => used.has(f.id));
  const warnings: string[] = [];
  if (!entry.publisher.official) {
    warnings.push(`This server is made by ${entry.publisher.name}, not by the service it connects to.`);
  }
  if (variant.launch.transport === "http") {
    const host = hostOf(variant.launch.url.replace(/\{\{[^}]*\}\}/g, ""));
    if (host && isLocalAddress(host.hostname)) {
      warnings.push(
        "This connects to a program on this computer. Saving it will ask you to allow connections to this computer's own addresses."
      );
    }
  }
  // A path-bounded pack is only meaningful when the variant has the folders it is bounded to.
  const packFits = !entry.pack_within_field || used.has(entry.pack_within_field);
  return {
    source: { kind: "catalog", id: entry.id, variant: variant.id },
    name: safeName(entry.id),
    displayName: entry.name,
    launch: variant.launch,
    fields,
    guide: entry.guide,
    requires: variant.requires ?? entry.requires ?? [],
    ...(entry.pack && packFits ? { pack: entry.pack } : {}),
    ...(entry.pack && packFits && entry.pack_within_field ? { pack_within_field: entry.pack_within_field } : {}),
    warnings
  };
}

export interface MaterializeOptions {
  /** Upstream names already in the gateway, to pick a free one. */
  takenNames?: string[];
  /** Override the suggested upstream name. */
  name?: string;
  /** Secret names that exist already (so a reused key is not re-created). */
  existingSecrets?: string[];
  /**
   * The label each existing key was saved with. When given, a catalog
   * server only reuses a saved key whose label is the field's own.
   */
  existingSecretLabels?: Record<string, string | undefined>;
  /** Absolute paths for runtimes, from the machine check ("npx" -> "/usr/local/bin/npx"). */
  commandPaths?: Record<string, string>;
  /**
   * Where a field's format check comes from. A draft sent by a browser is
   * not trusted to carry a regular expression (one built to backtrack would
   * freeze the console), so the console passes the catalog's own checks
   * here. Without it, only a catalog draft's own `validate` is used.
   */
  validateFor?: (fieldId: string) => CatalogField["validate"] | undefined;
}

/** Longest pattern and value a format check runs on: keys and ids are short. */
const MAX_PATTERN = 300;
const MAX_CHECKED_VALUE = 4_000;

type Value = string | boolean | string[];

const isBlank = (v: Value | undefined): boolean =>
  v === undefined || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

export function materializeDraft(draft: DraftServer, values: FieldValues, options: MaterializeOptions = {}): MaterializedDraft {
  const problems: Record<string, string> = {};
  const fields = new Map(draft.fields.map((f) => [f.id, f]));
  const taken = new Set(options.takenNames ?? []);

  /* ------------------------------------------------------------ the name */
  let name: string;
  if (options.name !== undefined) {
    name = options.name.trim();
    if (!/^[a-z0-9_]+$/.test(name)) problems["name"] = "Use lower-case letters, digits and underscores.";
    else if (taken.has(name)) problems["name"] = `Another server is already called “${name}”.`;
  } else {
    name = uniqueName(safeName(draft.name), taken);
  }

  /* ------------------------------------------------------------ the values */
  const valueOf = (f: CatalogField): Value | undefined => {
    const typed = values[f.id];
    if (typed !== undefined) return typed;
    return f.default;
  };
  /*
   * Signing in, either because the template says so or because the person
   * switched an http draft to sign-in (the UI sends `__signin`). A sign-in
   * replaces any Authorization header: a request carries one credential, and
   * a key field that only fed that header is no longer asked for.
   */
  const signIn =
    draft.launch.transport === "http" && (draft.launch.oauth === true || typeof values[SIGN_IN_VALUE] === "string");
  const isAuthHeader = (h: string) => h.toLowerCase() === "authorization";
  const launchHeaders =
    draft.launch.transport === "http" && signIn
      ? Object.fromEntries(Object.entries(draft.launch.headers ?? {}).filter(([h]) => !isAuthHeader(h)))
      : draft.launch.transport === "http"
        ? draft.launch.headers
        : undefined;
  const dropped = new Set<string>();
  if (draft.launch.transport === "http" && signIn) {
    for (const [h, v] of Object.entries(draft.launch.headers ?? {})) if (isAuthHeader(h) && typeof v !== "string") dropped.add(v.field);
    for (const v of Object.values(launchHeaders ?? {})) if (typeof v !== "string") dropped.delete(v.field);
  }

  /* ------------------------------------------------------------ saved keys */
  const existing = new Set(options.existingSecrets ?? []);
  /*
   * Which saved key a secret field left empty may use. Only one the person
   * chose (`__saved.<field>`), or -- for a server from our own catalog -- the
   * key saved before for that same entry and field. A server from the public
   * list, a paste or the form never gets a saved key on its own: its name
   * and field ids come from a stranger, and a match by name would hand them
   * another server's key.
   */
  const savedKeyFor = (f: CatalogField): string | undefined => {
    const chosen = values[`${SAVED_KEY_PREFIX}${f.id}`];
    if (typeof chosen === "string" && chosen !== "") return existing.has(chosen) ? chosen : undefined;
    if (draft.source.kind !== "catalog") return undefined;
    const stable = secretNameFor(name, f);
    if (stable !== secretNameFor(safeName(draft.source.id), f)) return undefined;
    if (!existing.has(stable)) return undefined;
    const label = options.existingSecretLabels?.[stable];
    if (options.existingSecretLabels && label !== undefined && label !== f.label) return undefined;
    return stable;
  };

  for (const f of draft.fields) {
    if (dropped.has(f.id)) continue;
    const check = options.validateFor ? options.validateFor(f.id) : draft.source.kind === "catalog" ? f.validate : undefined;
    const p = fieldProblem(f, valueOf(f), f.kind === "secret" ? savedKeyFor(f) !== undefined : false, check);
    if (p) problems[f.id] = p;
    else if (isFilePathField(draft, f)) {
      const v = valueOf(f);
      const fp = typeof v === "string" && v.trim() !== "" ? filePlaceProblem(expandHome(v.trim())) : null;
      if (fp) problems[f.id] = fp;
    }
  }

  /* ------------------------------------------------------------ secrets */
  const secretsToCreate: MaterializedDraft["secretsToCreate"] = [];
  const secretsReferenced: string[] = [];
  const claimed = new Set<string>();
  /** The `{ secret }` for a field, or undefined when an optional key was left empty. */
  const secretRef = (id: string, prefix: string | undefined): { secret: string; prefix?: string } | undefined => {
    const f = fields.get(id);
    if (!f) {
      problems[id] = "This server's setup refers to a field that is missing.";
      return undefined;
    }
    const v = values[id];
    const stable = secretNameFor(name, f);
    const ref = (secret: string) => ({ secret, ...(prefix ? { prefix } : {}) });
    if (isBlank(v)) {
      // Left empty: a saved key only when the person chose it, or our own catalog saved it for this field.
      const saved = savedKeyFor(f);
      if (saved) {
        if (!secretsReferenced.includes(saved)) secretsReferenced.push(saved);
        return ref(saved);
      }
      return undefined;
    }
    const already = secretsToCreate.find((s) => s.label === f.label && s.value === String(v));
    if (already) return ref(already.name);
    let secret = stable;
    for (let i = 2; existing.has(secret) || claimed.has(secret); i++) secret = `${stable.slice(0, 60)}_${i}`;
    claimed.add(secret);
    secretsToCreate.push({ name: secret, label: f.label, value: stripPrefix(String(v).trim(), prefix) });
    return ref(secret);
  };

  /* ------------------------------------------------------------ strings */
  const fill = (text: string): string =>
    text.replace(/\{\{\s*fields\.([a-z0-9_]+)\s*\}\}/gi, (_m, id: string) => {
      const f = fields.get(id);
      if (!f) {
        problems[id] = "This server's setup refers to a field that is missing.";
        return "";
      }
      if (f.kind === "secret") {
        // Never substituted: the key would land in gateway.yaml as text.
        problems[id] = "This key cannot be used here: it would be written into the settings file as plain text.";
        return "";
      }
      const v = valueOf(f);
      if (v === undefined) return "";
      if (Array.isArray(v)) return v.map((s) => pathValue(f, s)).join(",");
      if (typeof v === "string" && isFilePathField(draft, f)) return expandHome(v.trim());
      return typeof v === "boolean" ? String(v) : pathValue(f, v);
    });

  const mapValues = (record: Record<string, TemplateValue> | undefined) => {
    const out: Record<string, string | { secret: string; prefix?: string }> = {};
    for (const [k, v] of Object.entries(record ?? {})) {
      if (typeof v === "string") {
        /*
         * An optional setting left empty is left out, not set to "": an
         * empty variable or header is not the same as an absent one, and
         * would override the server's own default.
         */
        const whole = /^\{\{\s*fields\.([a-z0-9_]+)\s*\}\}$/i.exec(v);
        const f = whole ? fields.get(whole[1]!) : undefined;
        if (f && f.kind !== "secret" && f.kind !== "toggle" && isBlank(valueOf(f))) continue;
        out[k] = fill(v);
        continue;
      }
      const ref = secretRef(v.field, v.prefix);
      if (ref) out[k] = ref;
    }
    return out;
  };

  /* ------------------------------------------------------------ the upstream */
  const launch: LaunchTemplate = draft.launch;
  let upstream: Record<string, unknown>;
  const egressHosts: string[] = [];
  let localNetwork = false;

  if (launch.transport === "stdio") {
    const args: string[] = [];
    for (const a of launch.args ?? []) {
      const spread = /^\{\{\s*\.\.\.fields\.([a-z0-9_]+)\s*\}\}$/i.exec(a);
      if (spread) {
        const f = fields.get(spread[1]!);
        if (!f) {
          problems[spread[1]!] = "This server's setup refers to a field that is missing.";
          continue;
        }
        const v = valueOf(f);
        const list = Array.isArray(v) ? v : isBlank(v) ? [] : [String(v)];
        args.push(...list.map((s) => pathValue(f, s)));
        continue;
      }
      args.push(fill(a));
    }
    let command = fill(launch.command);
    // A bare runtime name fails when an AI app starts the gateway with a short PATH.
    if (!/[\\/]/.test(command) && options.commandPaths?.[command]) command = options.commandPaths[command]!;
    upstream = { name, transport: "stdio", command, args, env: mapValues(launch.env) };
  } else {
    const url = fill(launch.url);
    const headers = mapValues(launchHeaders);
    upstream = { name, transport: "http", url, headers };
    const host = hostOf(url);
    const keyIn = addressHoldsKey(url);
    if (!host || (host.protocol !== "https:" && host.protocol !== "http:")) {
      problems["url"] ??= "Enter the full address, starting with https://.";
    } else if (keyIn) {
      // Never saved, never echoed: the address with the key in it stays out of every message.
      problems["url"] ??=
        keyIn === "userinfo"
          ? "This address has a name and password inside it, which would be saved as plain text. Take them out of the address and give the key as a header instead."
          : keyIn === "path"
            ? "This address has a key inside it, which would be saved as plain text. Use the address without the key and give the key as a header, if the service allows one."
            : "This address has a key inside it (after the “?”), which would be saved as plain text. Take it out of the address and give the key as a header instead.";
      upstream["url"] = withoutKeys(url);
    } else {
      const kind = addressKind(host.hostname);
      const stranger = draft.source.kind === "registry" || draft.source.kind === "paste";
      if (kind === "link-local" && draft.source.kind !== "catalog") {
        // Cloud metadata lives here (169.254.169.254); nothing we didn't vet may be tested against it.
        problems["url"] ??= localAddressWarning(kind)!;
      } else if (stranger && (kind === "loopback" || kind === "private") && values[LOCAL_OK_VALUE] !== true) {
        problems[LOCAL_OK_VALUE] ??= `${localAddressWarning(kind)} Tick “This is on my own computer or network” to test it.`;
      }
      egressHosts.push(host.host);
      localNetwork = isLocalAddress(host.hostname);
    }
    if (signIn) {
      const typed = values[SIGN_IN_VALUE];
      const secret = typeof typed === "string" && SECRET_NAME.test(typed) ? typed : signInSecretName(name);
      upstream["oauth"] = { secret };
      if (!secretsReferenced.includes(secret)) secretsReferenced.push(secret);
    }
  }

  const parsed = UpstreamSchema.safeParse(upstream);
  if (!parsed.success && Object.keys(problems).length === 0) {
    problems["launch"] = `This server's settings are not valid: ${parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ")}`;
  }

  /* ------------------------------------------------------------ the pack bound */
  let within: string[] | undefined;
  if (draft.pack && draft.pack_within_field) {
    const f = fields.get(draft.pack_within_field);
    const v = f ? valueOf(f) : undefined;
    const list = Array.isArray(v) ? v : isBlank(v) ? [] : [String(v)];
    within = f ? list.map((s) => pathValue(f, s)) : [];
  }

  return {
    upstream: (parsed.success ? parsed.data : upstream) as Upstream,
    secretsToCreate,
    secretsReferenced,
    egressHosts,
    localNetwork,
    ...(draft.pack ? { packId: draft.pack } : {}),
    ...(within ? { within } : {}),
    problems
  };
}

/* ------------------------------------------------------------------ helpers */

/** The address with any name, password or key-named query value taken out, for messages. */
export function withoutKeys(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    for (const k of [...u.searchParams.keys()]) if (SECRET_QUERY.test(k)) u.searchParams.set(k, "removed");
    u.pathname = u.pathname
      .split("/")
      .map((seg) => (keyShaped(seg) ? "removed" : seg))
      .join("/");
    return u.toString();
  } catch {
    return url.replace(/\/\/[^/@\s]*@/, "//");
  }
}

/** Query parameters that carry a key: `?api_key=…`, `&token=…`. */
const SECRET_QUERY =
  /^(api[_-]?key|apikey|key|token|access[_-]?token|auth[_-]?token|auth|secret|client[_-]?secret|password|pass|pwd|sig|signature)$|(token|secret|password|api[_-]?key)$/i;

/**
 * Whether an address carries a key where it can't be locked: a name and
 * password before the host, or a query parameter named like a key.
 */
export function addressHoldsKey(url: string): "userinfo" | "query" | "path" | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username || u.password) return "userinfo";
  for (const [k, v] of u.searchParams) if (v !== "" && SECRET_QUERY.test(k)) return "query";
  // Some services put the key in the address itself (`/mcp/<key>/…`, R2 N5).
  if (u.pathname.split("/").some(keyShaped)) return "path";
  return null;
}

/** A piece of an address that has the shape of a key (a GitHub token, a Stripe key, a long hex string...). */
function keyShaped(segment: string): boolean {
  let s = segment;
  try {
    s = decodeURIComponent(segment);
  } catch {
    /* as written */
  }
  return s !== "" && SECRET_VALUE_PATTERNS.some((p) => p.regex.test(s));
}

/** Lower-case, digits and underscores: what gateway.yaml accepts as an upstream name. */
export function safeName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "server";
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
}

/** The locked-key name a field's value is stored under: "github.token". */
export function secretNameFor(upstreamName: string, field: CatalogField): string {
  return cleanSecretName(`${upstreamName}.${field.id}`);
}

/** The locked-key name a sign-in is stored under; the UI derives the same one. */
export function signInSecretName(upstreamName: string): string {
  const base = cleanSecretName(upstreamName);
  return `${base.slice(0, 56)}.signin`;
}

function cleanSecretName(raw: string): string {
  const base = raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").replace(/^[^a-z0-9]+/, "") || "server";
  return base.slice(0, 64);
}

/** A pasted "Bearer abc" for a field whose template adds "Bearer " already. */
function stripPrefix(value: string, prefix: string | undefined): string {
  if (!prefix) return value;
  return value.toLowerCase().startsWith(prefix.toLowerCase()) ? value.slice(prefix.length).trim() : value;
}

function expandHome(v: string): string {
  if (v === "~") return homedir();
  if (v.startsWith("~/")) return join(homedir(), v.slice(2));
  return v;
}

/**
 * A catalog text field that holds a file's place on this computer (its
 * default is a path, like Memory's notebook). A server given an unusable
 * place still starts and lists its tools, and only fails the first time the
 * AI writes, long after the person has gone; so the place is checked here.
 */
function isFilePathField(draft: DraftServer, f: CatalogField): boolean {
  return draft.source.kind === "catalog" && f.kind === "text" && typeof f.default === "string" && /^(~\/|\/|[A-Za-z]:[\\/])/.test(f.default);
}

/** Why a file can't be kept at this place, in plain words, or null when it can. */
export function filePlaceProblem(path: string): string | null {
  if (!(path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path))) return "Give the full place, starting with / or ~/.";
  const writable = (p: string) => {
    try {
      accessSync(p, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const st = statSync(path);
    if (st.isDirectory()) return `${path} is a folder. Add a file name at the end, such as ${join(path, "notes.jsonl")}.`;
    if (!st.isFile()) return `${path} isn't an ordinary file, so it can't be used here.`;
    return writable(path) ? null : `This computer won't let ${path} be changed. Choose another place.`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return `${path} can't be used: one of the folders on the way to it isn't a folder. Choose another place.`;
    }
  }
  const parent = dirname(path);
  try {
    const st = statSync(parent);
    if (!st.isDirectory()) return `${parent} isn't a folder, so a file can't be kept inside it. Choose another place.`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? `The folder ${parent} doesn't exist. Choose a place inside a folder that exists.`
      : `${path} can't be used: one of the folders on the way to it isn't a folder. Choose another place.`;
  }
  return writable(parent) ? null : `This computer won't let a file be made in ${parent}. Choose another place.`;
}

/** Folders as absolute paths: a leading ~ means the home folder. */
function pathValue(f: CatalogField, value: string): string {
  if (f.kind !== "folder" && f.kind !== "folders") return value;
  const v = value.trim();
  if (v === "~") return homedir();
  if (v.startsWith("~/")) return `${homedir()}/${v.slice(2)}`;
  return v;
}

function fieldProblem(
  f: CatalogField,
  value: Value | undefined,
  hasSavedKey: boolean,
  validate: CatalogField["validate"] | undefined
): string | null {
  if (f.kind === "toggle") return null;
  if (isBlank(value)) {
    if (!f.required) return null;
    if (f.kind === "secret") return hasSavedKey ? null : "Paste the key here.";
    if (f.kind === "folder") return "Choose a folder.";
    if (f.kind === "folders") return "Choose at least one folder.";
    if (f.kind === "choice") return f.choices?.some((c) => c.value === "") ? null : "Pick one.";
    return "Fill this in.";
  }
  const items = Array.isArray(value) ? value : [String(value)];
  if (f.kind === "url") {
    for (const item of items) {
      const h = hostOf(item.trim());
      if (!h || (h.protocol !== "https:" && h.protocol !== "http:")) return "Enter the full address, starting with https://.";
    }
  }
  if (f.kind === "folder" || f.kind === "folders") {
    for (const item of items) {
      const p = pathValue(f, item);
      if (!(p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p))) return "Choose a folder with the folder picker (a full path).";
    }
  }
  if (f.kind === "choice" && f.choices && !f.choices.some((c) => c.value === value)) return "Pick one of the choices.";
  if (validate && validate.pattern.length <= MAX_PATTERN) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(validate.pattern);
    } catch {
      re = null;
    }
    if (re)
      for (const item of items) {
        const v = item.trim();
        if (v.length > MAX_CHECKED_VALUE || !re.test(v)) return validate.message;
      }
  }
  return null;
}

function hostOf(url: string): { hostname: string; host: string; protocol: string } | undefined {
  try {
    const u = new URL(url);
    return { hostname: u.hostname, host: u.host, protocol: u.protocol };
  } catch {
    return undefined;
  }
}

/**
 * Whether the egress guard refuses this host without its private-address
 * protection loosened. The same test as adopt-plan.ts `isLocalAddress`, which
 * is not exported: `localhost` counts because it resolves to loopback.
 */
export function isLocalAddress(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (!isIpLiteral(bare)) return false;
  return classifyAddress(bare).blocked;
}

/**
 * Where an address points, in the words the add flow needs: this computer,
 * the local network, the link-local range that holds cloud metadata services
 * (refused outright for a server we didn't vet), or anywhere else.
 */
export type AddressKind = "loopback" | "private" | "link-local" | "public";

export function addressKind(hostname: string): AddressKind {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "localhost" || bare.endsWith(".localhost")) return "loopback";
  if (bare === "metadata.google.internal" || bare === "metadata" || bare === "instance-data") return "link-local";
  if (!isIpLiteral(bare)) return bare.endsWith(".local") || bare.endsWith(".internal") || bare.endsWith(".lan") ? "private" : "public";
  // An IPv6 form of an IPv4 address is that address: `[::ffff:a9fe:a9fe]` is the metadata service (R2 N3).
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(embeddedIPv4(bare) ?? bare);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return "loopback";
    if (a === 169 && b === 254) return "link-local";
    if (a === 100 && b === 100 && v4[3] === "100" && v4[4] === "200") return "link-local"; // a cloud metadata address
  } else {
    if (bare === "::1") return "loopback";
    if (/^fe[89ab]/.test(bare)) return "link-local";
    if (bare.startsWith("fd00:ec2:")) return "link-local";
  }
  return classifyAddress(bare).blocked ? "private" : "public";
}
