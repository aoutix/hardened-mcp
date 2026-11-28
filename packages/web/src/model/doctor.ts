import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter as hostDelimiter, join, dirname } from "node:path";
import type { DoctorResponse, RuntimeCheck } from "../contracts/onboarding.js";

/**
 * The machine check: which of the programs MCP servers are started with are
 * installed here, where, and which version.
 *
 * Two reasons it is more than `which`:
 *
 * - An AI app started from the Dock or the Start menu does not get the PATH a
 *   terminal has. Claude Desktop on macOS sees roughly /usr/bin:/bin, so `npx`
 *   from Homebrew or nvm is "not found" there even though it works in a
 *   terminal. So this also looks in the places installers put things, and the
 *   answer carries absolute paths -- saved commands use them, and the app's
 *   entry is given `pathDirs` as its PATH.
 * - "Docker is installed" and "Docker is running" are different problems with
 *   different fixes, so `docker info` is asked as well as `--version`.
 *
 * Nothing here runs through a shell: lookups are done in JS and programs are
 * started with execFile.
 */

export type CheckId = RuntimeCheck["id"];

/** What is looked for, in order. `python` tries python3 first. */
const PROGRAMS: { id: CheckId; names: string[] }[] = [
  { id: "node", names: ["node"] },
  { id: "npx", names: ["npx"] },
  { id: "uv", names: ["uv"] },
  { id: "uvx", names: ["uvx"] },
  { id: "docker", names: ["docker"] },
  { id: "python", names: ["python3", "python"] },
  { id: "git", names: ["git"] }
];

const VERSION_TIMEOUT_MS = 3_000;
const CACHE_MS = 60_000;

export interface DoctorEnvironment {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  /** Runs a program and gives its stdout; rejects on failure or timeout. Swapped in tests. */
  readonly run: (file: string, args: string[], timeoutMs: number) => Promise<string>;
  /** Replaces the folders searched. Tests only, so the answer does not depend on this computer. */
  readonly dirs?: readonly string[];
}

function defaultRun(platform: NodeJS.Platform) {
  return (file: string, args: string[], timeoutMs: number): Promise<string> =>
    new Promise((resolvePromise, reject) => {
      /*
       * On Windows a .cmd or .bat (npx.cmd) cannot be started by execFile
       * without a shell any more (Node refuses since the 2024 fix for
       * argument injection). cmd.exe is named explicitly with the path as one
       * argument instead of turning the shell on for everything.
       */
      const viaCmd = platform === "win32" && /\.(cmd|bat)$/i.test(file);
      const [exe, argv] = viaCmd ? ["cmd.exe", ["/d", "/s", "/c", file, ...args]] : [file, args];
      execFile(exe, argv, { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
        if (err) reject(err);
        else resolvePromise(`${stdout}${stdout ? "" : stderr}`);
      });
    });
}

export function hostEnvironment(): DoctorEnvironment {
  return {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    home: homedir(),
    run: defaultRun(process.platform)
  };
}

function pathDelimiter(platform: NodeJS.Platform): string {
  return platform === "win32" ? ";" : platform === process.platform ? hostDelimiter : ":";
}

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? parts.join("\\").replace(/\\+/g, "\\") : join(...parts);
}

/** The folders a system puts on every program's PATH. */
export function systemDefaultDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}): string[] {
  if (platform === "win32") {
    const root = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
    return [`${root}\\System32`, root];
  }
  return ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
}

/** The newest nvm-installed node's bin folder, or the one nvm says is current. */
function nvmBin(home: string, env: NodeJS.ProcessEnv): string[] {
  if (env["NVM_BIN"]) return [env["NVM_BIN"]];
  const versions = join(env["NVM_DIR"] ?? join(home, ".nvm"), "versions", "node");
  try {
    const found = readdirSync(versions)
      .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => {
        const pa = a.slice(1).split(".").map(Number);
        const pb = b.slice(1).split(".").map(Number);
        for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i]! - pa[i]!;
        return 0;
      });
    return found.length > 0 ? [join(versions, found[0]!, "bin")] : [];
  } catch {
    return [];
  }
}

/**
 * Places installers put programs that a GUI app's PATH does not include.
 * Searched after PATH, so what a terminal would run still wins.
 */
export function extraDirs(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const pf = env["ProgramFiles"] ?? "C:\\Program Files";
    const appData = env["APPDATA"] ?? joinFor(platform, home, "AppData", "Roaming");
    const local = env["LOCALAPPDATA"] ?? joinFor(platform, home, "AppData", "Local");
    return [
      joinFor(platform, pf, "nodejs"),
      joinFor(platform, appData, "npm"),
      joinFor(platform, home, ".local", "bin"),
      joinFor(platform, home, ".cargo", "bin"),
      joinFor(platform, local, "Volta", "bin"),
      joinFor(platform, pf, "Docker", "Docker", "resources", "bin"),
      joinFor(platform, pf, "Git", "cmd")
    ];
  }
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".cargo", "bin"),
    ...nvmBin(home, env),
    join(env["VOLTA_HOME"] ?? join(home, ".volta"), "bin"),
    ...(platform === "darwin" ? ["/Applications/Docker.app/Contents/Resources/bin"] : [])
  ];
}

/** PATH first, then the extra places, then the system defaults, without repeats. */
export function searchDirs(environment: Pick<DoctorEnvironment, "platform" | "env" | "home">): string[] {
  const { platform, env, home } = environment;
  const pathVar = env["PATH"] ?? env["Path"] ?? "";
  const fromPath = pathVar.split(pathDelimiter(platform)).filter((d) => d.length > 0);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...fromPath, ...extraDirs(platform, home, env), ...systemDefaultDirs(platform, env)]) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    return platform === "win32" ? true : (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * A pure-JS `which`. On Windows each PATHEXT extension is tried, because
 * `npx` there is `npx.cmd`.
 */
export function findOnPath(
  name: string,
  dirs: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {}
): string | null {
  const exts =
    platform === "win32"
      ? (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/** "v22.19.0", "uv 0.5.1 (abc 2024-..)", "Docker version 27.3.1, build ..." -> the number. */
export function parseVersion(output: string): string | null {
  const line = output.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  const match = /(\d+\.\d+(?:\.\d+)?)/.exec(line);
  return match ? match[1]! : null;
}

async function check(
  environment: DoctorEnvironment,
  id: CheckId,
  names: string[],
  dirs: readonly string[]
): Promise<RuntimeCheck> {
  let path: string | null = null;
  for (const name of names) {
    path = findOnPath(name, dirs, environment.platform, environment.env);
    if (path) break;
  }
  if (!path) return { id, found: false, path: null, version: null };

  let version: string | null = null;
  let problem: string | undefined;
  try {
    version = parseVersion(await environment.run(path, ["--version"], VERSION_TIMEOUT_MS));
  } catch (err) {
    problem = `found at ${path}, but it did not answer when asked its version (${(err as Error).message.split("\n")[0]})`;
  }
  const out: RuntimeCheck = { id, found: true, path, version, ...(problem ? { problem } : {}) };
  if (id === "docker") {
    try {
      await environment.run(path, ["info", "--format", "{{.ServerVersion}}"], VERSION_TIMEOUT_MS);
      out.running = true;
    } catch {
      out.running = false;
      out.problem ??= "Docker is installed but not running. Open Docker Desktop and wait until it says it is running.";
    }
  }
  return out;
}

/** Runs the whole check. Use `doctor()` from a route; this is uncached. */
export async function runDoctor(environment: DoctorEnvironment = hostEnvironment()): Promise<DoctorResponse> {
  const dirs = environment.dirs ?? searchDirs(environment);
  const checks = await Promise.all(PROGRAMS.map((p) => check(environment, p.id, p.names, dirs)));
  const found = checks.filter((c) => c.found && c.path).map((c) => dirnameFor(environment.platform, c.path!));
  const seen = new Set<string>();
  const pathDirs: string[] = [];
  for (const dir of [...found, ...systemDefaultDirs(environment.platform, environment.env)]) {
    const key = environment.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    pathDirs.push(dir);
  }
  return { platform: environment.platform, arch: environment.arch, checks, pathDirs };
}

function dirnameFor(platform: NodeJS.Platform, path: string): string {
  if (platform !== "win32") return dirname(path);
  const i = path.lastIndexOf("\\");
  return i > 0 ? path.slice(0, i) : path;
}

let cached: { at: number; result: Promise<DoctorResponse> } | null = null;

/**
 * The check, cached for a minute: the start page, Test it and install all ask,
 * and a `docker info` against a stopped daemon takes the whole timeout.
 * `fresh` is the "Check again" button, after someone installed something.
 */
export function doctor(options: { fresh?: boolean; now?: number } = {}): Promise<DoctorResponse> {
  const now = options.now ?? Date.now();
  if (!options.fresh && cached && now - cached.at < CACHE_MS) return cached.result;
  const result = runDoctor();
  cached = { at: now, result };
  // A failed run is not kept, so the next ask tries again.
  result.catch(() => {
    if (cached?.result === result) cached = null;
  });
  return result;
}

/** For tests. */
export function clearDoctorCache(): void {
  cached = null;
}

/**
 * Absolute paths keyed by program name, for `materializeDraft`'s
 * `commandPaths` ("npx" -> "/opt/homebrew/bin/npx"). `python3` and `python`
 * both map to whichever was found.
 */
export function commandPathsFrom(result: DoctorResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of result.checks) {
    if (!c.found || !c.path) continue;
    out[c.id] = c.path;
    if (c.id === "python") {
      out["python3"] = c.path;
    }
  }
  return out;
}


/** The folders an AI app's entry should have on PATH (for connectRoutes' `deps.pathDirs`). */
export async function doctorPathDirs(): Promise<string[]> {
  return (await doctor()).pathDirs;
}
