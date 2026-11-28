import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

/**
 * Gateways this console started, and nothing else.
 *
 * Only HTTP mode is offered. A stdio gateway is spawned by the AI app that
 * talks to it -- its stdin and stdout *are* the conversation -- so one started
 * here would have nobody on the other end. The console can see such a gateway
 * (it announces itself in `runtime_state`) but cannot own it, and says so.
 *
 * One process per registered server. A second start for the same id is a
 * conflict rather than a second process, because two gateways with one
 * component write the same `runtime_state` and inventory rows and a reader can
 * no longer tell which one it is looking at.
 */

export type ProcessState = "stopped" | "starting" | "running" | "exited";

export interface HttpOptions {
  readonly port: number;
  readonly host: "127.0.0.1" | "::1" | "localhost";
  readonly allowHosts: readonly string[];
  readonly allowOrigins: readonly string[];
  /** Require callers to present a bearer token, generated here. */
  readonly requireToken: boolean;
}

export interface ProcessView {
  readonly managed: boolean;
  readonly state: ProcessState;
  readonly pid: number | null;
  readonly startedAt: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly mode: "http";
  readonly http: { host: string; port: number; url: string | null; tokenRequired: boolean } | null;
  readonly log: string[];
}

interface Managed {
  child: ChildProcess | null;
  state: ProcessState;
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  options: HttpOptions;
  configPath: string;
  /** The port actually bound, read from the gateway's own startup line. */
  boundPort: number | null;
  log: string[];
  /**
   * Kept so a restart from the console keeps the token the user already
   * pasted into their AI app. Held in memory only, never logged and never
   * returned after the start that created it.
   */
  token: string | null;
  stopping: Promise<void> | null;
}

const LOG_LINES = 300;
const STOP_GRACE_MS = 5000;
/** How long `start` waits for the gateway to say it is listening. */
const START_WAIT_MS = 15_000;

/**
 * The gateway's CLI, resolved through the package the console already depends
 * on. The same file `scripts/demo.mjs` runs, found the way an installed console
 * would find it rather than by a path into this repository.
 */
export function gatewayCliPath(): string {
  const index = createRequire(import.meta.url).resolve("hmcp-gateway");
  return join(dirname(index), "cli.js");
}

export class ProcessManager {
  private readonly managed = new Map<string, Managed>();
  /** Every pid started here, so a row one of them left behind is not taken for someone else's. */
  private readonly spawned = new Set<number>();
  private exitHookInstalled = false;

  constructor(
    /** The command to run; replaced in tests. */
    private readonly command: () => { file: string; args: string[] } = () => ({
      file: process.execPath,
      args: [gatewayCliPath()]
    })
  ) {}

  view(id: string): ProcessView {
    const m = this.managed.get(id);
    if (!m) {
      return {
        managed: false,
        state: "stopped",
        pid: null,
        startedAt: null,
        exitCode: null,
        signal: null,
        mode: "http",
        http: null,
        log: []
      };
    }
    const port = m.boundPort ?? m.options.port;
    const hostForUrl = m.options.host === "::1" ? "[::1]" : m.options.host;
    return {
      managed: true,
      state: m.state,
      pid: m.pid,
      startedAt: m.startedAt,
      exitCode: m.exitCode,
      signal: m.signal,
      mode: "http",
      http: {
        host: m.options.host,
        port,
        url: m.boundPort !== null ? `http://${hostForUrl}:${port}/mcp` : null,
        tokenRequired: m.token !== null
      },
      log: [...m.log]
    };
  }

  /** The pid of a gateway this console owns and that is still alive. */
  livePid(id: string): number | null {
    const m = this.managed.get(id);
    return m && (m.state === "running" || m.state === "starting") ? m.pid : null;
  }

  /** What the last start was asked for, so a restart can repeat it. */
  optionsFor(id: string): HttpOptions | undefined {
    return this.managed.get(id)?.options;
  }

  /**
   * Whether a pid announcing itself is someone else's gateway: not one this
   * console started, and actually alive. A gateway's `runtime_state` row stays
   * fresh for a few seconds after it exits, which without this would make a
   * gateway stopped here look like one an AI app is running.
   */
  isForeign(pid: number): boolean {
    if (this.spawned.has(pid)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM: alive, owned by another user.
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  isActive(id: string): boolean {
    return this.livePid(id) !== null;
  }

  /**
   * Starts a gateway and waits until it is listening, or has failed.
   *
   * Returns the token once, when one was generated for this start. A restart
   * reuses the previous token and returns null, so the value is shown to the
   * user exactly once.
   */
  async start(
    id: string,
    configPath: string,
    options: HttpOptions,
    reuseToken = false
  ): Promise<{ view: ProcessView; token: string | null }> {
    const existing = this.managed.get(id);
    if (existing && (existing.state === "running" || existing.state === "starting")) {
      throw new Error("already running");
    }

    let token: string | null = null;
    let fresh = false;
    if (options.requireToken) {
      if (reuseToken && existing?.token) token = existing.token;
      else {
        // 32 bytes, well over the gateway's 16-character floor.
        token = randomBytes(32).toString("base64url");
        fresh = true;
      }
    }

    const { file, args } = this.command();
    const argv = [
      ...args,
      "serve",
      "-c",
      configPath,
      "--http",
      String(options.port),
      "--host",
      options.host,
      ...options.allowHosts.flatMap((h) => ["--allow-host", h]),
      ...options.allowOrigins.flatMap((o) => ["--allow-origin", o])
    ];

    /*
     * The token travels in the environment, which is how the gateway reads it
     * (a flag would be visible in the process list). An inherited one is
     * removed when none was asked for, or the gateway would demand a token
     * nobody was shown.
     */
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env["HMCP_GATEWAY_TOKEN"];
    if (token) env["HMCP_GATEWAY_TOKEN"] = token;

    const child = spawn(file, argv, { cwd: dirname(configPath), env, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid !== undefined) this.spawned.add(child.pid);
    const m: Managed = {
      child,
      state: "starting",
      pid: child.pid ?? null,
      startedAt: Date.now(),
      exitCode: null,
      signal: null,
      options,
      configPath,
      boundPort: null,
      log: existing ? existing.log : [],
      token,
      stopping: null
    };
    if (existing) this.push(m, `--- started again at ${new Date().toISOString()} ---`);
    this.managed.set(id, m);
    this.installExitHook();

    const ready = new Promise<void>((resolve) => {
      const onLine = (line: string) => {
        this.push(m, line);
        const listening = /listening on http:\/\/.*:(\d+)\/mcp/.exec(line);
        if (listening && m.state === "starting") {
          m.boundPort = Number(listening[1]);
          m.state = "running";
          resolve();
        }
      };
      lines(child.stdout!, onLine);
      lines(child.stderr!, onLine);
      child.on("error", (err) => {
        this.push(m, `could not start the gateway: ${err.message}`);
        m.state = "exited";
        resolve();
      });
      child.on("exit", (code, signal) => {
        m.exitCode = code;
        m.signal = signal;
        m.child = null;
        // Stopped on purpose reads as stopped; anything else is an exit to explain.
        m.state = m.stopping ? "stopped" : "exited";
        resolve();
      });
      setTimeout(resolve, START_WAIT_MS).unref();
    });
    await ready;
    return { view: this.view(id), token: fresh ? token : null };
  }

  /** SIGTERM, then SIGKILL if it has not gone within five seconds. */
  async stop(id: string): Promise<ProcessView> {
    const m = this.managed.get(id);
    if (!m || !m.child) return this.view(id);
    if (!m.stopping) {
      const child = m.child;
      m.stopping = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.push(m, "the gateway did not stop within 5 seconds; killing it");
          child.kill("SIGKILL");
        }, STOP_GRACE_MS);
        timer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
    await m.stopping;
    m.stopping = null;
    m.state = "stopped";
    return this.view(id);
  }

  /** Forgets a process that is no longer running, e.g. when its server is removed. */
  forget(id: string): void {
    if (!this.isActive(id)) this.managed.delete(id);
  }

  /**
   * Sends every child SIGTERM, synchronously.
   *
   * Synchronous because it runs from an `exit` handler, where nothing
   * asynchronous gets to happen. Each gateway handles SIGTERM by closing its
   * upstreams, so this is enough to leave nothing behind.
   */
  killAll(): void {
    for (const m of this.managed.values()) {
      try {
        m.child?.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => this.killAll());
  }

  private push(m: Managed, line: string): void {
    m.log.push(line);
    if (m.log.length > LOG_LINES) m.log.splice(0, m.log.length - LOG_LINES);
  }
}

function lines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    let index: number;
    while ((index = buffered.indexOf("\n")) !== -1) {
      onLine(buffered.slice(0, index).replace(/\r$/, ""));
      buffered = buffered.slice(index + 1);
    }
    // A runaway line without a newline is cut rather than held for ever.
    if (buffered.length > 8192) {
      onLine(buffered);
      buffered = "";
    }
  });
  stream.on("end", () => {
    if (buffered) onLine(buffered);
  });
}

/** The console's one manager. Process-wide, like the store cache. */
export const processes = new ProcessManager();

/** For the console's shutdown path. */
export function stopAllManaged(): void {
  processes.killAll();
}
