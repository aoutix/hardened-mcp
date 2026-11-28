/*
 * The add-a-server flow's logic, kept out of the components so it can be
 * tested without a browser: field checks, starting values, turning the manual
 * form into a draft, grouping what Test it found, and reading live status.
 *
 * Imports are types only (plus copy.ts and safety/rule-words.ts, which are
 * plain data), so vitest can load this file under node.
 */
import type {
  CatalogCategory,
  CatalogEntry,
  CatalogField,
  DoctorResponse,
  DraftServer,
  FieldValues,
  LaunchTemplate,
  LiveResponse,
  ProbeOutcome,
  ProbeTool,
  ProbeVerdict,
  Runtime,
  TemplateValue,
  UpstreamLiveState,
  UpstreamProblem
} from "../../api/onboarding";
import type { Upstream } from "../../api/runtime";
import { ruleOfFinding } from "../safety/rule-words";

/* ---------------------------------------------------------------- fields */

/** What a field holds before anyone types: its default, or empty of the right shape. */
export function emptyValue(field: CatalogField): string | boolean | string[] {
  if (field.default !== undefined) {
    if (field.kind === "folders") return Array.isArray(field.default) ? [...field.default] : field.default ? [String(field.default)] : [];
    if (field.kind === "toggle") return field.default === true || field.default === "true";
    return Array.isArray(field.default) ? (field.default[0] ?? "") : String(field.default);
  }
  if (field.kind === "folders") return [];
  if (field.kind === "toggle") return false;
  if (field.kind === "choice") return field.choices?.[0]?.value ?? "";
  return "";
}

/**
 * Starting values for a draft: anything already known (a pasted key, values
 * carried over from another variant) wins over the field's default.
 */
export function initialValues(draft: DraftServer, known: FieldValues = {}): FieldValues {
  const out: FieldValues = {};
  for (const f of draft.fields) {
    const k = known[f.id];
    out[f.id] = k !== undefined && sameShape(f, k) ? k : emptyValue(f);
  }
  return out;
}

function sameShape(f: CatalogField, v: string | boolean | string[]): boolean {
  if (f.kind === "folders") return Array.isArray(v);
  if (f.kind === "toggle") return typeof v === "boolean";
  return typeof v === "string";
}

const isBlank = (v: string | boolean | string[] | undefined) =>
  v === undefined || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

/** One field's problem in plain words, or null when it is fine. */
export function validateField(field: CatalogField, value: string | boolean | string[] | undefined): string | null {
  if (field.kind === "toggle") return null;
  if (isBlank(value)) {
    if (!field.required) return null;
    if (field.kind === "secret") return "Paste the key here.";
    if (field.kind === "folder") return "Choose a folder.";
    if (field.kind === "folders") return "Choose at least one folder.";
    if (field.kind === "choice") return "Pick one.";
    return "Fill this in.";
  }
  const items = Array.isArray(value) ? value : [String(value)];
  if (field.kind === "url") {
    for (const item of items) {
      let u: URL;
      try {
        u = new URL(item.trim());
      } catch {
        return "Enter the full address, starting with https://.";
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") return "Enter the full address, starting with https://.";
    }
  }
  if (field.kind === "choice" && field.choices && !field.choices.some((c) => c.value === value)) return "Pick one of the choices.";
  if (field.validate) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(field.validate.pattern);
    } catch {
      re = null; // A bad pattern in a catalog file must not stop anyone; the server checks again.
    }
    if (re) for (const item of items) if (!re.test(item.trim())) return field.validate.message;
  }
  return null;
}

/** Every field's problem, keyed by field id; empty when all is well. */
export function validateAll(draft: DraftServer, values: FieldValues): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of draft.fields) {
    if (f.kind === "secret" && isBlank(values[f.id]) && typeof values[`${SAVED_KEY_PREFIX}${f.id}`] === "string") continue;
    const p = validateField(f, values[f.id]);
    if (p) out[f.id] = p;
  }
  return out;
}

/** `{{fields.<id>}}` filled in from the values, for showing an address or signing in. */
export function fillTemplate(text: string, values: FieldValues): string {
  return text.replace(/\{\{\s*fields\.([\w-]+)\s*\}\}/g, (_m, id: string) => {
    const v = values[id];
    return Array.isArray(v) ? v.join(",") : v === undefined ? "" : String(v);
  });
}

/* ---------------------------------------------------------------- local addresses */

/** The value key for "this is on my own computer or network" (the server checks it too). */
export const LOCAL_OK_VALUE = "__local_ok";

/**
 * Whether a server from the public list or a paste points at this computer or
 * the local network, so Test it needs the person's say-so first: testing
 * lifts the private-address protection for that one address.
 */
export function strangerLocalAddress(draft: DraftServer, values: FieldValues): "loopback" | "private" | null {
  if (draft.launch.transport !== "http") return null;
  if (draft.source.kind !== "registry" && draft.source.kind !== "paste") return null;
  let host: string;
  try {
    host = new URL(fillTemplate(draft.launch.url, values)).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
  if (host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "::1") return "loopback";
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "private";
    return null;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host) || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal")) return "private";
  return null;
}

/* ---------------------------------------------------------------- sign-in */

/** The launch signs in with the provider rather than taking a key. */
export function usesSignIn(draft: DraftServer): boolean {
  return draft.launch.transport === "http" && !!draft.launch.oauth;
}

/**
 * The same server, signed in to instead of given a key. Used when Test it
 * finds the server offers sign-in (a public-list or pasted server does not say
 * so in advance). The Authorization header goes -- sign-in supplies it -- and
 * so does any field that only fed it, so the form stops asking for a key.
 */
export function withSignIn(draft: DraftServer): DraftServer {
  if (draft.launch.transport !== "http") return draft;
  const headers: Record<string, TemplateValue> = {};
  const authFields = new Set<string>();
  for (const [name, value] of Object.entries(draft.launch.headers ?? {})) {
    if (name.toLowerCase() === "authorization") {
      if (typeof value === "string") for (const m of value.matchAll(/\{\{\s*fields\.([a-z0-9_]+)\s*\}\}/gi)) authFields.add(m[1]!);
      else authFields.add(value.field);
    } else headers[name] = value;
  }
  const usedElsewhere = (id: string) =>
    draft.launch.transport === "http" &&
    (draft.launch.url.includes(`fields.${id}`) ||
      Object.values(headers).some((v) => (typeof v === "string" ? v.includes(`fields.${id}`) : v.field === id)));
  return {
    ...draft,
    launch: { ...draft.launch, headers, oauth: true },
    fields: draft.fields.filter((f) => !authFields.has(f.id) || usedElsewhere(f.id))
  };
}

/**
 * The locked-key name a sign-in is stored under. Derived from the server name
 * so the test, the install and the gateway all agree on it without being told.
 */
export function signInSecretName(serverName: string): string {
  const base = serverName.toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").replace(/^[^a-z0-9]+/, "") || "server";
  return `${base.slice(0, 56)}.signin`;
}

/** The value key the sign-in name travels under in Test it / install. */
export const SIGN_IN_VALUE = "__signin";

/* ---------------------------------------------------------------- names */

export const NAME_RE = /^[a-z0-9_]+$/;

/** Plain-words problem with a server name, or null. */
export function nameProblem(name: string, taken: string[] = []): string | null {
  const n = name.trim();
  if (!NAME_RE.test(n)) return "Use lower-case letters, digits and underscores.";
  if (taken.includes(n)) return `Another server is already called “${n}”.`;
  return null;
}

/** A server name as a person reads it: "brave_search" -> "Brave search". */
export function displayName(name: string): string {
  const t = name.replace(/[_-]+/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : name;
}

/* ---------------------------------------------------------------- manual */

/** Value names that hold a key, so a typed value goes to the locked keys instead of the gateway file. */
/** `PAT` only as a word of its own, so `MEMORY_FILE_PATH` is not taken for a key. */
export const SECRET_NAME_RE = /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|(^|[_-])PAT($|[_-]))/i;

/**
 * The hand-written form (Advanced) as a draft, so it is tested and saved the
 * same way as a catalog entry. Values whose names look like keys become secret
 * fields: what was typed goes to the locked-keys file, never into YAML.
 */
export function manualDraft(up: Upstream): { draft: DraftServer; values: FieldValues } {
  const fields: CatalogField[] = [];
  const values: FieldValues = {};
  const map = (pairs: Record<string, unknown> | undefined, kind: "env" | "header") => {
    const out: Record<string, TemplateValue> = {};
    for (const [k, v] of Object.entries(pairs ?? {})) {
      if (typeof v !== "string") continue; // an existing locked-key reference cannot be typed here
      const secret = kind === "header" ? /^(authorization|x-api-key|api-key)$/i.test(k) || SECRET_NAME_RE.test(k) : SECRET_NAME_RE.test(k);
      if (!secret) {
        out[k] = v;
        continue;
      }
      const id = `${kind}_${k.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
      const bearer = kind === "header" && /^bearer\s+/i.test(v);
      fields.push({ id, kind: "secret", label: `Value for ${k}`, required: true, technical: k });
      values[id] = bearer ? v.replace(/^bearer\s+/i, "") : v;
      out[k] = bearer ? { field: id, prefix: "Bearer " } : { field: id };
    }
    return out;
  };
  let launch: LaunchTemplate;
  if (up.transport === "stdio") {
    const env = map(up.env as Record<string, unknown> | undefined, "env");
    launch = {
      transport: "stdio",
      command: up.command,
      ...(up.args?.length ? { args: up.args } : {}),
      ...(Object.keys(env).length ? { env } : {})
    };
  } else {
    const headers = map(up.headers as Record<string, unknown> | undefined, "header");
    launch = { transport: "http", url: up.url, ...(Object.keys(headers).length ? { headers } : {}) };
  }
  return {
    draft: {
      source: { kind: "manual" },
      name: up.name,
      displayName: displayName(up.name),
      launch,
      fields,
      guide: [],
      requires: [],
      warnings: []
    },
    values
  };
}

/* ---------------------------------------------------------------- setting a saved server up again */

/** The value key that says "use this saved locked key for this field" (see gateway draft.ts). */
export const SAVED_KEY_PREFIX = "__saved.";

/** An argument that names a folder on disk (not a flag, a package or a file). */
const looksLikeFolderArg = (a: string) =>
  (a.startsWith("/") || a.startsWith("~/") || a === "~" || /^[A-Za-z]:[\\/]/.test(a)) && !/\.[A-Za-z0-9]{1,6}$/.test(a.split(/[\\/]/).pop() ?? "");

/** The literal words of a catalog launch's arguments: the package, not a field or a flag. */
const literalArgs = (launch: LaunchTemplate) =>
  launch.transport === "stdio" ? (launch.args ?? []).filter((a) => !a.includes("{{") && !a.startsWith("-")) : [];

/**
 * The catalog entry and option a saved server was made from, by the package
 * it runs (or the address it reaches). Null for a server added any other way.
 */
export function catalogMatch(up: Upstream, entries: CatalogEntry[]): { entry: CatalogEntry; variant: string } | null {
  for (const entry of entries) {
    for (const v of entry.variants) {
      const l = v.launch;
      if (l.transport === "http" && up.transport === "http") {
        if (!l.url.includes("{{") && l.url === up.url) return { entry, variant: v.id };
        continue;
      }
      if (l.transport !== "stdio" || up.transport !== "stdio") continue;
      const base = (c: string) => (c.split(/[\\/]/).pop() ?? c).toLowerCase();
      if (base(l.command) !== base(up.command)) continue;
      const lit = literalArgs(l);
      if (lit.length > 0 && lit.every((a) => (up.args ?? []).includes(a))) return { entry, variant: v.id };
    }
  }
  return null;
}

/**
 * Values for a draft, read back from the server it is setting up again:
 * its folders (minus one that no longer exists), and its locked keys chosen
 * by name so nobody has to paste them again.
 */
export function valuesFromUpstream(draft: DraftServer, up: Upstream, missingPath?: string): FieldValues {
  const out: FieldValues = {};
  const l = draft.launch;
  if (l.transport === "stdio" && up.transport === "stdio") {
    const folders = (up.args ?? []).filter((a) => looksLikeFolderArg(a) && a !== missingPath);
    for (const a of l.args ?? []) {
      const spread = /^\{\{\s*\.\.\.fields\.([a-z0-9_]+)\s*\}\}$/i.exec(a);
      const f = spread ? draft.fields.find((x) => x.id === spread[1]) : undefined;
      if (f && (f.kind === "folders" || f.kind === "folder")) out[f.id] = f.kind === "folders" ? folders : (folders[0] ?? "");
    }
  }
  const tmpl = l.transport === "stdio" ? l.env : l.headers;
  const saved = up.transport === "stdio" ? up.env : up.headers;
  for (const [k, t] of Object.entries(tmpl ?? {})) {
    const v = saved?.[k];
    if (v === undefined) continue;
    if (typeof t !== "string") {
      if (typeof v !== "string") out[`${SAVED_KEY_PREFIX}${t.field}`] = v.secret;
      continue;
    }
    const whole = /^\{\{\s*fields\.([a-z0-9_]+)\s*\}\}$/i.exec(t);
    const f = whole ? draft.fields.find((x) => x.id === whole[1]) : undefined;
    if (f && typeof v === "string" && !v.startsWith("[kept")) out[f.id] = v;
  }
  return out;
}

/**
 * A saved server not from the catalog as a draft to set up again: its folders
 * become one folder choice, its locked keys stay chosen, and everything else
 * is kept as it is (the console puts back what the page can't see).
 */
export function draftFromUpstream(up: Upstream, missingPath?: string): { draft: DraftServer; values: FieldValues } {
  const fields: CatalogField[] = [];
  const values: FieldValues = {};
  const pairs = (rec: Record<string, string | { secret: string; prefix?: string }> | undefined) => {
    const out: Record<string, TemplateValue> = {};
    for (const [k, v] of Object.entries(rec ?? {})) {
      if (typeof v === "string") {
        out[k] = v;
        continue;
      }
      const id = `key_${k.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`.slice(0, 60);
      fields.push({ id, kind: "secret", label: `Value for ${k}`, required: true, technical: k });
      values[`${SAVED_KEY_PREFIX}${id}`] = v.secret;
      out[k] = v.prefix ? { field: id, prefix: v.prefix } : { field: id };
    }
    return out;
  };
  let launch: LaunchTemplate;
  if (up.transport === "stdio") {
    const args: string[] = [];
    const folders: string[] = [];
    let placed = false;
    for (const a of up.args ?? []) {
      if (looksLikeFolderArg(a)) {
        if (a !== missingPath) folders.push(a);
        if (!placed) args.push("{{...fields.folders}}");
        placed = true;
        continue;
      }
      args.push(a);
    }
    if (placed) {
      fields.push({ id: "folders", kind: "folders", label: "Folders the server may use", required: true });
      values["folders"] = folders;
    }
    const env = pairs(up.env);
    launch = { transport: "stdio", command: up.command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}) };
  } else {
    const headers = pairs(up.headers);
    launch = { transport: "http", url: up.url, ...(Object.keys(headers).length ? { headers } : {}), ...(up.oauth ? { oauth: true } : {}) };
  }
  return {
    draft: { source: { kind: "manual" }, name: up.name, displayName: displayName(up.name), launch, fields, guide: [], requires: [], warnings: [] },
    values
  };
}

/* ---------------------------------------------------------------- catalog */

export const CATEGORY_LABEL: Record<CatalogCategory, string> = {
  files: "Files",
  developer: "Developer",
  productivity: "Work apps",
  data: "Data",
  web: "Web",
  knowledge: "Knowledge",
  design: "Design"
};

export const RUNTIME_LABEL: Record<Runtime, string> = { node: "Node.js", uv: "uv", docker: "Docker", python: "Python", git: "Git" };

/**
 * The runtimes with no click-through installer for most people (uv is a
 * Terminal line on a Mac, Docker a large app with its own sign-up). A card
 * that needs one says "Needs a little setup" rather than a name nobody knows.
 */
const SETUP_RUNTIMES: readonly Runtime[] = ["uv", "docker"];

/** What a catalog card shows about runtimes: one quiet setup chip, and plain "Needs X" for the rest. */
export function runtimeChips(requires: readonly Runtime[] | undefined): { setup: Runtime[]; needs: string[] } {
  const all = requires ?? [];
  return {
    setup: all.filter((r) => SETUP_RUNTIMES.includes(r)),
    needs: all.filter((r) => !SETUP_RUNTIMES.includes(r)).map((r) => `Needs ${RUNTIME_LABEL[r] ?? r}`)
  };
}

/** Entries matching the words and category, best matches first. */
export function searchCatalog(entries: CatalogEntry[], q: string, category: CatalogCategory | "all" = "all"): CatalogEntry[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = entries
    .filter((e) => category === "all" || e.category === category)
    .map((e) => {
      if (!words.length) return { e, score: 1 };
      // The display name and the id people know it by ("Step-by-step thinking" is "sequential-thinking").
      const name = `${e.name} ${e.id.replace(/-/g, " ")}`.toLowerCase();
      // Packages it runs, so "server-filesystem" or "@playwright/mcp" find it too.
      const packages = e.variants.flatMap((v) => (v.launch.transport === "stdio" ? (v.launch.args ?? []).filter((a) => !a.startsWith("-") && !a.includes("{{")) : [v.launch.url]));
      const hay = [e.summary, e.description ?? "", e.publisher.name, ...(e.keywords ?? []), e.category, e.id, e.registry_name ?? "", ...packages].join(" ").toLowerCase();
      let score = 0;
      for (const w of words) {
        if (name.startsWith(w) || name.split(" ").includes(w)) score += 4;
        else if (name.includes(w)) score += 3;
        else if (hay.includes(w)) score += 1;
        else return { e, score: 0 };
      }
      return { e, score };
    })
    .filter((x) => x.score > 0);
  // Stable sort keeps the catalog's own order (top picks first) among equals.
  return scored.sort((a, b) => b.score - a.score).map((x) => x.e);
}

/* ---------------------------------------------------------------- machine check */

export interface MissingRuntime {
  runtime: Runtime;
  /** Installed but not running (Docker Desktop closed). */
  notRunning: boolean;
}

/** Which of the runtimes a server needs this computer lacks. Unknown runtimes are assumed present. */
export function missingRuntimes(requires: Runtime[], doctor: DoctorResponse | null): MissingRuntime[] {
  if (!doctor) return [];
  const out: MissingRuntime[] = [];
  for (const r of requires) {
    const check = doctor.checks.find((c) => c.id === r);
    if (!check) continue;
    if (!check.found) out.push({ runtime: r, notRunning: false });
    else if (check.running === false) out.push({ runtime: r, notRunning: true });
  }
  return out;
}

/** The install-steps key for this computer. */
export function osKey(platform: string | undefined): "darwin" | "win32" | "linux" {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

/* ---------------------------------------------------------------- Test it */

/** Words shown while Test it runs, changing as the seconds pass. */
export function testProgressWords(seconds: number, transport: "stdio" | "http"): string {
  if (seconds < 3) return transport === "http" ? "Reaching the server…" : "Starting the server…";
  if (seconds < 8) return "Asking what it can do…";
  if (seconds < 14) return "Checking each tool…";
  return transport === "http" ? "Still waiting for an answer…" : "Still starting. The first time can be slow while it downloads…";
}

export const VERDICT_DECISION: Record<ProbeVerdict, "allow" | "approve" | "deny"> = { run: "allow", ask: "approve", blocked: "deny" };

export interface ToolGroups {
  run: ProbeTool[];
  ask: ProbeTool[];
  blocked: ProbeTool[];
  /** Not offered to the AI app at all, with the reason on each tool. */
  withheld: ProbeTool[];
  /** Offered tools, all groups. */
  offered: number;
}

/** What Test it found, grouped the way the screen shows it. */
export function groupTools(outcome: Pick<ProbeOutcome, "tools">): ToolGroups {
  const g: ToolGroups = { run: [], ask: [], blocked: [], withheld: [], offered: 0 };
  for (const t of outcome.tools) {
    if (t.withheld) g.withheld.push(t);
    else g[t.verdict].push(t);
  }
  g.offered = g.run.length + g.ask.length + g.blocked.length;
  return g;
}

export interface LookLine {
  tone: "warn" | "neutral";
  text: string;
  tool?: string;
  /** The scanner's rule id and own words, for a Details line. */
  technical?: string;
}

export interface WorthALook {
  /** Shown as they are: high and medium findings in amber, then withheld tools. */
  lines: LookLine[];
  /** Everything about the shape of inputs (and any low finding), as one collapsed line. */
  quiet: { text: string; details: { tool?: string; text: string }[] } | null;
}

/**
 * "Worth a look". The scanner flags every input that takes text with no
 * length limit, which for a server like Filesystem is nearly every input:
 * 29 lines that all say the same normal thing buried anything that mattered.
 * Those, and anything low, become one quiet line; the rest are shown in plain
 * words, worst first, with the scanner's own text kept for Details.
 */
export function worthALook(outcome: ProbeOutcome): WorthALook {
  const rank = { high: 0, medium: 1, low: 2 } as const;
  const lines: LookLine[] = [];
  const quietFindings: { tool?: string; text: string }[] = [];
  const quietTools = new Set<string>();
  let shapeOnly = true;
  for (const f of [...outcome.findings].sort((a, b) => rank[a.severity] - rank[b.severity])) {
    const { rule, technical } = ruleOfFinding(f.message);
    const tech = rule ? `${rule.id} · ${technical}` : undefined;
    if (rule?.quiet || f.severity === "low") {
      if (!rule?.quiet) shapeOnly = false;
      if (f.tool) quietTools.add(f.tool);
      quietFindings.push({ ...(f.tool ? { tool: f.tool } : {}), text: tech ?? f.message });
      continue;
    }
    lines.push({ tone: "warn", text: rule?.plain ?? f.message, ...(f.tool ? { tool: f.tool } : {}), ...(tech ? { technical: tech } : {}) });
  }
  for (const t of outcome.tools) if (t.withheld) lines.push({ tone: "neutral", text: `Won't be offered: ${t.withheld}`, tool: t.name });

  let quiet: WorthALook["quiet"] = null;
  if (quietFindings.length) {
    const n = quietTools.size || quietFindings.length;
    const text =
      shapeOnly && quietTools.size
        ? `Nothing here needs you. (${n} ${n === 1 ? "tool accepts" : "tools accept"} text of any length, which is normal.)`
        : `${quietFindings.length} small ${quietFindings.length === 1 ? "note" : "notes"} about how this server describes its tools. Nothing to do now.`;
    quiet = { text, details: quietFindings };
  }
  return { lines, quiet };
}

/** The one-line summary after a successful test. */
export function testSummary(outcome: ProbeOutcome): string {
  const g = groupTools(outcome);
  const n = g.offered;
  const parts = [`It offers ${n} ${n === 1 ? "tool" : "tools"} your AI can use`];
  if (outcome.prompts) parts.push(`${outcome.prompts} ready-made ${outcome.prompts === 1 ? "prompt" : "prompts"}`);
  return parts.join(", and ") + ".";
}

/* ---------------------------------------------------------------- after saving */

export type LiveOutcome =
  | { kind: "live"; tools: number }
  | { kind: "problem"; problem: UpstreamProblem }
  | { kind: "needs-sign-in" }
  /** The running toolbox refused the whole change (another setting needs a restart), so this server can't come on until then. */
  | { kind: "needs-restart"; why?: string }
  | { kind: "waiting" };

/**
 * A running toolbox's refusal, in the person's words. The same reading as
 * the console's server side (model/gateway-config.ts plainRefusal), which
 * this page can't import; /live passes the refusal on as the toolbox wrote it.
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

/** Why the running toolbox needs a restart, if one of its copies has said. */
export function restartReason(live: LiveResponse | null): string | undefined {
  const r = live?.processes.find((p) => p.refusal && !/^gateway\.yaml could not be used/.test(p.refusal))?.refusal;
  return r ? plainRefusal(r) : undefined;
}

/** Whether a running toolbox's refusal also holds back server changes (an older toolbox's, or one about its name or rules). */
function refusalHoldsServers(refusal: string): boolean {
  return !/^gateway\.yaml could not be used/.test(refusal) && !/The servers were updated|Server changes are still applied/.test(refusal);
}

/**
 * Where one server stands in a live answer. `savedAt` is when the save came
 * back: a failure the toolbox recorded before it is about the server as it
 * was (the folder that was missing), not as it is now, so it is waited past
 * rather than shown as "isn't working yet" (UT3).
 */
export function liveOutcome(live: LiveResponse | null, upstream: string, savedAt?: number): LiveOutcome {
  const u = live?.upstreams.find((x) => x.name === upstream);
  if (u && savedAt !== undefined && u.state !== "connected" && u.state !== "connecting") {
    const since = Date.parse(u.since);
    if (Number.isFinite(since) && since < savedAt) return { kind: "waiting" };
  }
  if (!u) {
    // Every running copy said no to the new file: it is not coming on by itself (R3).
    const procs = live?.processes ?? [];
    if (live?.running && !live.applied && procs.length > 0 && procs.every((p) => !!p.refusal && refusalHoldsServers(p.refusal))) {
      const why = restartReason(live);
      return why ? { kind: "needs-restart", why } : { kind: "needs-restart" };
    }
    return { kind: "waiting" };
  }
  if (u.state === "connected") return { kind: "live", tools: u.tool_count };
  if (u.state === "needs-sign-in") return { kind: "needs-sign-in" };
  if (u.state === "failed" && u.problem) return { kind: "problem", problem: u.problem };
  return { kind: "waiting" };
}

/** Stop polling: it has settled one way or the other, or 15 seconds have passed. */
export function liveSettled(o: LiveOutcome, elapsedMs: number): boolean {
  return o.kind !== "waiting" || elapsedMs >= 15_000;
}

/**
 * One look at /live after saving. A save the install already said needs a
 * restart is settled on the first answer, with the reason the toolbox gave
 * when it has given one -- not left on "Turning on…" for 15 seconds -- unless
 * the server came on after all.
 */
export function nextLive(
  live: LiveResponse,
  upstream: string,
  apply: "live" | "pending" | "not-running" | "needs-restart",
  elapsedMs: number,
  savedAt?: number
): { live: LiveOutcome; settled: boolean } {
  const o = liveOutcome(live, upstream, savedAt);
  if (apply === "needs-restart" && o.kind === "waiting") {
    const why = restartReason(live);
    return { live: why ? { kind: "needs-restart", why } : { kind: "needs-restart" }, settled: true };
  }
  return { live: o, settled: apply === "needs-restart" ? true : liveSettled(o, elapsedMs) };
}

/** Servers that are not working, worst first, for "Fix GitHub". */
export function brokenServers(ups: UpstreamLiveState[]): UpstreamLiveState[] {
  const order = { failed: 0, "needs-sign-in": 1, stopped: 2, connecting: 3, connected: 4 } as const;
  return ups.filter((u) => u.state === "failed" || u.state === "needs-sign-in").sort((a, b) => order[a.state] - order[b.state]);
}
