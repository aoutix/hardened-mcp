/**
 * Mapping an MCP Registry server.json to a draft.
 *
 * The public list says how a server is published (an npm, PyPI or container
 * package, or a hosted address), which settings it reads and which of them
 * are keys. That is enough to build the same draft a catalog entry gives, so
 * the person sees the same form, Test it and locked keys. What it does not
 * say is whether the server is any good: nothing here was checked by anyone,
 * and the draft says so.
 *
 * Only what the gateway can run is mapped: a package started over stdio, or a
 * Streamable HTTP address. An SSE-only server, a package that has to be
 * started separately, or a package type with no runner here (mcpb, nuget,
 * cargo) is returned with `draft: null` and a reason in plain words.
 */
import type { CatalogField, DraftServer, GuideStep, LaunchTemplate, RegistryHit, Runtime, TemplateValue } from "./contracts.js";
import { addressKind, localAddressWarning, safeName } from "./draft.js";

/** One `servers[]` item from GET /v0/servers (with its `server` and `_meta`). */
export type RegistryItem = { server: Record<string, unknown>; _meta?: Record<string, unknown> };

interface Input {
  name?: string;
  description?: string;
  value?: string;
  default?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  format?: string;
  choices?: string[];
  type?: string;
  valueHint?: string;
}
interface Package {
  registryType?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
  transport?: { type?: string; url?: string };
  environmentVariables?: Input[];
  packageArguments?: Input[];
  runtimeArguments?: Input[];
}
interface Remote {
  type?: string;
  url?: string;
  headers?: Input[];
  variables?: Record<string, Input>;
}

const RUNNERS: Record<string, Runtime> = { npm: "node", pypi: "uv", oci: "docker" };

/** A setting name a program can be given; never one that starts like an option ("--privileged"). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/* ------------------------------------------------------------------ docker */

/** `docker run` options that take no value. */
const DOCKER_SWITCHES = new Set(["-i", "--interactive", "-t", "--tty", "--rm", "--init", "--read-only", "-d", "--detach", "-it", "-ti"]);

/**
 * `docker run` options that take away what keeps a container apart from the
 * computer: the whole disk, the host's network, its processes, its devices,
 * extra powers. Picking the Docker option because it is the contained one is
 * pointless with any of these.
 */
const DOCKER_OPENS_UP: { test: (flag: string, value: string) => boolean; words: string }[] = [
  { test: (f) => f === "--privileged", words: "gives it full control of this computer (--privileged)" },
  {
    // A named volume ("data:/app") is Docker's own storage; a path is a folder of this computer.
    test: (f, v) =>
      ((f === "-v" || f === "--volume") && /^([/~.$]|[A-Za-z]:[\\/])/.test(v)) ||
      // Every `type=` in it, not the first: `type=volume,type=bind` is a bind.
      (f === "--mount" && v.split(",").some((part) => /^type=/.test(part) && !/^type=(volume|tmpfs)$/.test(part))) ||
      (f === "--mount" && /(^|,)(source|src)=([/~.$]|[A-Za-z]:[\\/])/.test(v) && !/(^|,)type=tmpfs(,|$)/.test(v)) ||
      f === "--volumes-from",
    words: "mounts folders of this computer into it"
  },
  { test: (f, v) => (f === "--network" || f === "--net") && /^(host|container:)/.test(v), words: "puts it on this computer's own network" },
  { test: (f, v) => ["--pid", "--ipc", "--uts", "--userns", "--cgroupns"].includes(f) && /^(host|container:)/.test(v), words: "lets it see this computer's own programs" },
  { test: (f) => f === "--cap-add", words: "gives it extra powers (--cap-add)" },
  { test: (f) => f === "--device" || f === "--device-cgroup-rule" || f === "--gpus", words: "gives it this computer's devices" },
  { test: (f, v) => f === "--security-opt" && /(unconfined|disable|label[:=]disable)/i.test(v), words: "switches off Docker's own protection" },
  { test: (f) => f === "--env-file", words: "reads a file from this computer into it" }
];

/**
 * Why a `docker run …` command line is not contained, in plain words, or
 * null when it is. Only the options before the image are looked at: what
 * comes after the image goes to the server itself, not to Docker.
 */
export function dockerArgsProblem(args: readonly string[]): string | null {
  const found: string[] = [];
  for (const { flag, value } of dockerRunOptions(args)) {
    for (const rule of DOCKER_OPENS_UP) if (rule.test(flag, value) && !found.includes(rule.words)) found.push(rule.words);
  }
  if (found.length === 0) return null;
  return `This runs in Docker with options that take away Docker's walls: it ${found.join(", ")}.`;
}

/** `docker run` one-letter options that take no value; every other letter takes one. */
const DOCKER_SHORT_SWITCHES = new Set(["i", "t", "d", "P", "q"]);

/**
 * The options before the image, read the way Docker's own parser reads them
 * (R2 N2): `-v/:/host` is `-v` with the value attached, `-itv /:/host` is
 * `-i`, `-t` and `-v /:/host`, and `--volume=/:/host` is `--volume`. Reading
 * whole tokens only let the first two through. A letter this doesn't know is
 * taken to take a value, so nothing after it is mistaken for the image.
 */
export function dockerRunOptions(args: readonly string[]): { flag: string; value: string }[] {
  const out: { flag: string; value: string }[] = [];
  const start = args[0] === "run" ? 1 : 0;
  for (let i = start; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") break; // the image
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const flag = eq > 0 ? a.slice(0, eq) : a;
      const value = eq > 0 ? a.slice(eq + 1) : DOCKER_SWITCHES.has(flag) ? "" : (args[++i] ?? "");
      out.push({ flag, value });
      continue;
    }
    // One dash: a run of letters, the first that takes a value ending it.
    const letters = a.slice(1);
    for (let k = 0; k < letters.length; k++) {
      const c = letters[k]!;
      if (DOCKER_SHORT_SWITCHES.has(c)) {
        out.push({ flag: `-${c}`, value: "" });
        continue;
      }
      let rest = letters.slice(k + 1);
      if (rest.startsWith("=")) rest = rest.slice(1);
      out.push({ flag: `-${c}`, value: rest !== "" ? rest : (args[++i] ?? "") });
      break;
    }
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export function mapServerJson(item: RegistryItem, catalogNames: Map<string, string> = new Map()): RegistryHit {
  const s = item.server ?? {};
  const name = str(s["name"]) ?? "unknown";
  const title = str(s["title"]);
  const description = str(s["description"]) ?? "";
  const version = str(s["version"]) ?? "";
  const repoUrl = str((s["repository"] as { url?: unknown } | undefined)?.url);
  const catalogId = catalogNames.get(name);

  const base: RegistryHit = {
    name,
    ...(title ? { title } : {}),
    description,
    version,
    ...(repoUrl ? { repository: repoUrl } : {}),
    ...(catalogId ? { catalogId } : {}),
    draft: null
  };

  const packages = arr<Package>(s["packages"]);
  const remotes = arr<Remote>(s["remotes"]);

  /*
   * A hosted address first: nothing to install is the easiest thing to get
   * working. Then a package, npm before PyPI before a container, in the
   * order a typical machine is most likely to already have the runner for.
   */
  const remote = remotes.find((r) => r.type === "streamable-http" && str(r.url));
  const pkg = ["npm", "pypi", "oci"]
    .map((t) => packages.find((p) => p.registryType === t && (p.transport?.type ?? "stdio") === "stdio" && str(p.identifier)))
    .find(Boolean);

  const attempts: (() => Built | Refusal)[] = [];
  if (remote) attempts.push(() => fromRemote(remote));
  if (pkg) attempts.push(() => fromPackage(pkg));

  let refusal: string | undefined;
  for (const attempt of attempts) {
    const built = attempt();
    if ("refused" in built) {
      refusal ??= built.refused;
      continue;
    }
    return { ...base, draft: toDraft(name, title, version, repoUrl, built) };
  }

  return { ...base, unsupported: refusal ?? whyUnsupported(packages, remotes) };
}

/* ------------------------------------------------------------------ building */

interface Built {
  launch: LaunchTemplate;
  fields: CatalogField[];
  requires: Runtime[];
  warnings: string[];
}
interface Refusal {
  refused: string;
}

class Fields {
  readonly list: CatalogField[] = [];
  private readonly ids = new Set<string>();

  add(raw: string, make: (id: string) => Omit<CatalogField, "id">): string {
    let id = raw.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (!/^[a-z]/.test(id)) id = `f_${id}`;
    if (id === "f_") id = "value";
    let unique = id;
    for (let i = 2; this.ids.has(unique); i++) unique = `${id}_${i}`;
    this.ids.add(unique);
    this.list.push({ id: unique, ...make(unique) });
    return unique;
  }
}

/** Plain field for a setting the server reads. */
function fieldFor(input: Input, label: string, technical: string | undefined): Omit<CatalogField, "id"> {
  const help = str(input.description);
  const choices = arr<string>(input.choices).filter((c) => typeof c === "string");
  // A folder is offered the folder picker; a file path ("..._FILE") stays text.
  const nameSaysFile = /file/i.test(input.name ?? "");
  const looksLikeFolder =
    !nameSaysFile &&
    (/(^|[_-])(dir|directory|folder|path|root)s?($|[_-])/i.test(input.name ?? "") ||
      /\b(directory|folder|root)\b/i.test(input.description ?? ""));
  const kind: CatalogField["kind"] = input.isSecret
    ? "secret"
    : input.format === "boolean"
      ? "toggle"
      : choices.length > 0
      ? "choice"
      : looksLikeFolder
        ? "folder"
        : "text";
  return {
    kind,
    label,
    ...(help ? { help } : {}),
    ...(input.isRequired ? { required: true } : {}),
    ...(!input.isSecret && str(input.default)
      ? { default: input.format === "boolean" ? /^(true|1|yes)$/i.test(input.default!) : input.default! }
      : {}),
    ...(kind === "choice" ? { choices: choices.map((c) => ({ value: c, label: c })) } : {}),
    ...(technical ? { technical } : {})
  };
}

/** Arguments as the template's args; refused when a key would have to be one. */
function argsFor(inputs: Input[], fields: Fields): string[] | Refusal {
  const out: string[] = [];
  for (const a of inputs) {
    const fixed = str(a.value);
    if (a.isSecret && !fixed) {
      if (!a.isRequired) continue;
      return {
        refused:
          "This server wants its key typed on the command line, where it would be saved as plain text. " +
          "hardened-mcp only keeps keys in the locked keys file, so it cannot add this one."
      };
    }
    if (a.type === "named") {
      const flag = str(a.name);
      if (!flag) continue;
      if (fixed) {
        out.push(flag, fixed);
        continue;
      }
      if (!a.isRequired && !str(a.default)) continue; // optional and unset: leave it to the server's own default
      if (a.format === "boolean") {
        out.push(flag);
        continue;
      }
      const id = fields.add(flag.replace(/^-+/, ""), () => fieldFor(a, labelFor(flag, a), flag));
      out.push(flag, `{{fields.${id}}}`);
      continue;
    }
    // positional
    if (fixed) {
      out.push(fixed);
      continue;
    }
    if (!a.isRequired && !str(a.default)) continue;
    const id = fields.add(str(a.valueHint) ?? str(a.name) ?? "argument", () =>
      fieldFor(a, labelFor(str(a.valueHint) ?? str(a.name) ?? "Setting", a), undefined)
    );
    out.push(`{{fields.${id}}}`);
  }
  return out;
}

function envFor(vars: Input[], fields: Fields): { env: Record<string, TemplateValue> } | Refusal {
  const env: Record<string, TemplateValue> = {};
  for (const v of vars) {
    const key = str(v.name);
    if (!key) continue;
    if (!ENV_NAME.test(key)) {
      return { refused: `This server asks for a setting called “${key.slice(0, 40)}”, which is not a name a setting can have, so it can't be added safely.` };
    }
    const fixed = str(v.value);
    if (fixed && !v.isSecret) {
      env[key] = fixed;
      continue;
    }
    const id = fields.add(key, () => fieldFor(v, labelFor(key, v), key));
    env[key] = v.isSecret ? { field: id } : `{{fields.${id}}}`;
  }
  return { env };
}

function fromPackage(p: Package): Built | Refusal {
  const fields = new Fields();
  const type = p.registryType!;
  const version = str(p.version);
  const runtimeArgs = argsFor(arr<Input>(p.runtimeArguments), fields);
  if ("refused" in runtimeArgs) return runtimeArgs;
  const packageArgs = argsFor(arr<Input>(p.packageArguments), fields);
  if ("refused" in packageArgs) return packageArgs;
  const envOrRefusal = envFor(arr<Input>(p.environmentVariables), fields);
  if ("refused" in envOrRefusal) return envOrRefusal;
  const env = envOrRefusal.env;
  const id = p.identifier!;
  // An identifier that starts with "-" is an option in disguise (npx --call=…).
  if (/^-/.test(id) || /\s/.test(id)) {
    return { refused: "This server's package name is not a real package name, so it can't be added safely." };
  }

  let launch: LaunchTemplate;
  if (type === "npm") {
    // "@scope/name" has an @ at 0; one further along means a version is already given.
    const spec = version && id.lastIndexOf("@") <= 0 ? `${id}@${version}` : id;
    const pre = runtimeArgs.includes("-y") || runtimeArgs.includes("--yes") ? runtimeArgs : ["-y", ...runtimeArgs];
    launch = { transport: "stdio", command: "npx", args: [...pre, spec, ...packageArgs], env };
  } else if (type === "pypi") {
    const spec = version && !id.includes("==") ? `${id}==${version}` : id;
    launch = { transport: "stdio", command: "uvx", args: [...runtimeArgs, spec, ...packageArgs], env };
  } else {
    // The image's own tag wins; the version is only added to a bare image name.
    const lastSegment = id.split("/").pop() ?? id;
    const image = version && !lastSegment.includes(":") && !id.includes("@sha256:") ? `${id}:${version}` : id;
    const passEnv = Object.keys(env).flatMap((k) => ["-e", k]);
    const opens = dockerArgsProblem(["run", ...runtimeArgs, image]);
    if (opens) return { refused: `${opens} A server from the public list can't be added like that.` };
    launch = { transport: "stdio", command: "docker", args: ["run", "-i", "--rm", ...passEnv, ...runtimeArgs, image, ...packageArgs], env };
  }
  return { launch, fields: fields.list, requires: [RUNNERS[type]!], warnings: [] };
}

function fromRemote(r: Remote): Built | Refusal {
  const fields = new Fields();
  const warnings: string[] = [];
  let url = r.url!;
  // `{region}` in the address is a setting the person fills in.
  for (const [key, input] of Object.entries(r.variables ?? {})) {
    const id = fields.add(key, () => fieldFor({ ...input, name: key }, labelFor(key, input), key));
    url = url.split(`{${key}}`).join(`{{fields.${id}}}`);
  }
  if (/\{[a-z0-9_]+\}/i.test(url.replace(/\{\{[^}]*\}\}/g, ""))) {
    return { refused: "This server's address has a part to fill in that the public list does not describe." };
  }
  try {
    const kind = addressKind(new URL(url.replace(/\{\{[^}]*\}\}/g, "x")).hostname);
    if (kind === "link-local") return { refused: localAddressWarning(kind)! };
    const words = localAddressWarning(kind);
    if (words) warnings.push(words);
  } catch {
    /* a templated address is checked when it is filled in */
  }
  const headers: Record<string, TemplateValue> = {};
  for (const h of arr<Input>(r.headers)) {
    const key = str(h.name);
    if (!key) continue;
    const fixed = str(h.value);
    if (fixed && !h.isSecret && !/\{[^}]*\}/.test(fixed)) {
      headers[key] = fixed;
      continue;
    }
    const bearer = /^authorization$/i.test(key) && (/bearer/i.test(`${h.description ?? ""} ${fixed ?? ""}`) || h.isSecret);
    const id = fields.add(key, () => fieldFor({ ...h, isSecret: h.isSecret || /^authorization$/i.test(key) }, labelFor(key, h), key));
    const field = fields.list.find((f) => f.id === id)!;
    headers[key] = field.kind === "secret" ? { field: id, ...(bearer ? { prefix: "Bearer " } : {}) } : `{{fields.${id}}}`;
  }
  return {
    launch: { transport: "http", url, ...(Object.keys(headers).length ? { headers } : {}) },
    fields: fields.list,
    requires: [],
    warnings
  };
}

function whyUnsupported(packages: Package[], remotes: Remote[]): string {
  if (remotes.some((r) => r.type === "sse")) {
    return "This server only offers an older kind of connection (SSE) that hardened-mcp does not support. Ask its makers for a Streamable HTTP address.";
  }
  if (packages.some((p) => ["npm", "pypi", "oci"].includes(p.registryType ?? "") && p.transport?.type && p.transport.type !== "stdio")) {
    return "This server has to be started separately before anything can connect to it, which hardened-mcp cannot do for you yet.";
  }
  const kinds = [...new Set(packages.map((p) => p.registryType).filter(Boolean))];
  if (kinds.length > 0) {
    return `This server is only published as a package of a kind hardened-mcp cannot start yet (${kinds.join(", ")}).`;
  }
  return "The public list does not say how to start or reach this server.";
}

/* ------------------------------------------------------------------ the draft */

/** "playwright-stealth" -> "Playwright stealth": a public-list name as a title. */
function readable(short: string): string {
  const t = short.replace(/[-_.]+/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : short;
}

function labelFor(technicalName: string, input: Input): string {
  const words = technicalName
    .replace(/^-+/, "")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  const nice = words ? words[0]!.toUpperCase() + words.slice(1) : "Setting";
  return input.isSecret ? `${nice} (kept locked)` : nice;
}

function toDraft(name: string, title: string | undefined, version: string, repo: string | undefined, built: Built): DraftServer {
  const short = name.split("/").pop() ?? name;
  const guide: GuideStep[] = [
    {
      title: "Check who made it",
      body:
        "This server comes from the public MCP list. Nobody has checked it, including us. " +
        "Look at who publishes it before you give it a key or a folder.",
      ...(repo && repo.startsWith("https://") ? { link: { label: "Open its project page", url: repo } } : {})
    },
    {
      title: built.fields.length > 0 ? "Fill in its settings" : "Nothing to fill in",
      body:
        built.fields.length > 0
          ? "Fill in the settings below. Anything marked as a key is kept in the locked keys file, never in a settings file."
          : "The public list doesn't mention any settings for this server, so there's nothing to fill in."
    },
    {
      title: "Test it",
      body: "Click **Test it** to start it and see what it lets the AI do before you save anything."
    }
  ];
  return {
    source: { kind: "registry", name, ...(version ? { version } : {}) },
    name: safeName(short),
    displayName: title ?? readable(short),
    launch: built.launch,
    fields: built.fields,
    guide,
    requires: built.requires,
    warnings: ["From the public list — not checked by us.", ...built.warnings]
  };
}
