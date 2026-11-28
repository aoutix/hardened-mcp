import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Server } from "node:http";
import { defaultRegistryPath, expandPath } from "hmcp-core";
import { buildRoutes, type ApiOptions } from "./api.js";
import { HEALTH_APP, PING_PATH, consoleId, createConsoleServer, loadOrCreateToken } from "./http.js";
import { closeStores } from "./model/server.js";
import { stopAllManaged } from "./model/process.js";

/**
 * Starting the console the way someone who has never used a terminal before
 * needs it started: one command, and the browser opens already signed in.
 *
 * Shared by `hmcp-web` and `hmcp start` (and plain `hmcp`), so the two can
 * never disagree about where the console is or what it says.
 *
 * - A console already running on the port is reused: the browser is opened
 *   to it rather than a second one started.
 * - When the port is held by something else and no port was asked for, the
 *   next ten are tried. A port asked for with --port is that port or nothing.
 */

export const DEFAULT_PORT = 7777;
const FALLBACK_TRIES = 10;

export interface StartOptions {
  /** 0 picks any free port. */
  readonly port?: number;
  /** Open the browser. Default true. */
  readonly open?: boolean;
  readonly registryPath?: string;
  /** The port was asked for by name: do not try others. */
  readonly strictPort?: boolean;
  readonly allowOrigins?: readonly string[];
  readonly uiDir?: string;
  readonly tokenPath?: string;
  readonly actor?: string;
  /** Where the plain lines go. Default stdout. */
  readonly print?: (line: string) => void;
  /** How the browser is opened. Swapped in tests. */
  readonly opener?: (url: string) => Promise<void>;
  /** Stop managed gateways and close on SIGINT/SIGTERM. Default true. */
  readonly handleSignals?: boolean;
}

export interface StartedConsole {
  readonly url: string;
  readonly port: number;
  /** True when a console was already running and this only opened it. */
  readonly reused: boolean;
  /** Null when reused. */
  readonly server: Server | null;
  close(): Promise<void>;
}

/** Why the console could not start, in words someone can act on. */
export class StartError extends Error {}

const here = dirname(fileURLToPath(import.meta.url));

/** Opens a URL in the default browser, with no shell in between. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [file, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    child.unref();
  });
}

/**
 * Whether the hardened-mcp console answers on this port -- and, given `id`,
 * whether it is this home folder's console. Another one (a demo, another
 * account's, an older build that doesn't say) is treated as the port being in
 * use: reusing it printed an address that could not sign in, or showed the
 * real toolbox under a demo banner (R1).
 */
export async function consoleAnswers(port: number, timeoutMs = 1_500, id?: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${PING_PATH}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = (await res.json()) as { app?: unknown; id?: unknown };
    return body.app === HEALTH_APP && (id === undefined || body.id === id);
  } catch {
    return false;
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    // Loopback only. Anyone who can reach this port and read ~/.hmcp can
    // approve a write, so there is deliberately no option to widen the bind.
    server.listen(port, "127.0.0.1");
  });
}

function portError(port: number, err: NodeJS.ErrnoException, tried: number): StartError {
  if (err.code === "EADDRINUSE") {
    return new StartError(
      tried > 1
        ? `ports ${port} to ${port + tried - 1} are all in use, so the console did not start.\n` +
            `Close whatever is using them, or pick another port:\n  npx hardened-mcp start --port ${port + tried}`
        : `port ${port} is already in use, so the console did not start.\n` +
            `Something else is on it -- another console, or \`npm run demo\`. Pick another:\n  hmcp-web --port ${port + 1}`
    );
  }
  if (err.code === "EACCES") {
    return new StartError(`not allowed to listen on port ${port}. Ports below 1024 need privileges; pass --port with a higher one.`);
  }
  return new StartError(`the console could not listen on port ${port}: ${err.message}`);
}

export async function startConsole(options: StartOptions = {}): Promise<StartedConsole> {
  const print = options.print ?? ((line: string) => process.stdout.write(`${line}\n`));
  const open = options.open ?? true;
  const opener = options.opener ?? ((url: string) => openBrowser(url));
  const first = options.port ?? DEFAULT_PORT;
  const token = loadOrCreateToken(options.tokenPath ?? expandPath("~/.hmcp/web-token"));
  const urlFor = (port: number) => `http://127.0.0.1:${port}/?t=${token}`;

  const openIt = async (url: string) => {
    if (!open) return;
    try {
      await opener(url);
    } catch {
      print("Your browser could not be opened from here. Open the address above in it yourself.");
    }
  };

  const candidates = first === 0 || options.strictPort ? [first] : Array.from({ length: FALLBACK_TRIES + 1 }, (_, i) => first + i);

  // The registry path is read per request; consolePort is set once the port is known.
  const apiOptions: { -readonly [K in keyof ApiOptions]: ApiOptions[K] } = {
    registryPath: options.registryPath ?? defaultRegistryPath()
  };

  let lastError: NodeJS.ErrnoException | null = null;
  for (const candidate of candidates) {
    if (candidate !== 0 && (await consoleAnswers(candidate, 1_500, consoleId(token)))) {
      const url = urlFor(candidate);
      print(`The hardened-mcp console is already running at ${url}`);
      await openIt(url);
      return { url, port: candidate, reused: true, server: null, close: async () => {} };
    }
    const server = createConsoleServer({
      routes: buildRoutes(apiOptions),
      token,
      uiDir: options.uiDir ?? join(here, "../dist-ui"),
      port: candidate,
      actor: options.actor ?? process.env["HMCP_ACTOR"] ?? process.env["USER"] ?? process.env["USERNAME"] ?? "console",
      allowOrigins: options.allowOrigins ?? []
    });
    let port: number;
    try {
      port = await listen(server, candidate);
    } catch (err) {
      lastError = err as NodeJS.ErrnoException;
      if (lastError.code !== "EADDRINUSE") break;
      continue;
    }
    apiOptions.consolePort = port;
    const url = urlFor(port);

    print(`The hardened-mcp console is running at ${url}`);
    if (port !== first && first !== 0) print(`(Port ${first} was busy, so it is using ${port}.)`);
    print("Your AI apps keep working if you close this window.");
    print("Asking you before a change, and signing in to servers, need the console, so keep it open while you use them.");
    print("To stop the console, press Ctrl+C.");
    await openIt(url);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      // Gateways this console started go with it; nothing is left listening.
      stopAllManaged();
      closeStores();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    if (options.handleSignals ?? true) {
      const shutdown = () => void close().then(() => process.exit(0));
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    }
    return { url, port, reused: false, server, close };
  }
  throw portError(first, lastError ?? Object.assign(new Error("no port"), { code: "EADDRINUSE" }), candidates.length);
}
