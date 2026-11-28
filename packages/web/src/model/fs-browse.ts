import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { HttpError, notFound, unprocessable } from "../http.js";
import type { DirListing } from "../contracts/onboarding.js";

/**
 * The folder picker's view of the disk: folder names, and nothing else.
 *
 * A server like Filesystem is given folders, and typing a path is where a
 * non-technical person gets stuck. This lets the browser walk folders without
 * the console ever sending a file name or a byte of content -- the picker
 * does not need them, and the console is not a file browser.
 *
 * Hidden folders (".git", ".ssh") are left out: nobody choosing "my
 * documents" means them, and `.ssh` is the last thing to hand a server.
 */

const MAX_ENTRIES = 500;

/** Windows folders that are not really anyone's. */
const WINDOWS_SYSTEM = new Set(["$recycle.bin", "system volume information", "$windows.~bt", "$windows.~ws", "config.msi"]);

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function within(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = platform === "win32" ? child.toLowerCase() : child;
  const p = platform === "win32" ? parent.toLowerCase() : parent;
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** Hidden folders in a home folder that hold sign-in keys, by name. */
const KEY_FOLDERS: Record<string, string> = {
  ".ssh": "the keys this computer uses to sign in to other computers (SSH)",
  ".aws": "your Amazon Web Services keys",
  ".gnupg": "your encryption keys",
  ".kube": "the keys to your Kubernetes clusters",
  ".docker": "your Docker sign-ins",
  ".azure": "your Microsoft Azure sign-ins",
  ".config": "many programs' settings, often with their sign-ins",
  ".gcloud": "your Google Cloud keys",
  ".npmrc": "your npm sign-in"
};

/** Folders that belong to the computer itself, not to any one person. */
const SYSTEM_POSIX = ["/etc", "/private/etc", "/System", "/usr", "/bin", "/sbin", "/var", "/private/var", "/Library", "/opt", "/boot", "/proc", "/sys", "/root"];

/** Plain words when choosing this folder gives a server more than anyone means to. */
export function folderWarning(path: string, home: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const candidates = [path];
  try {
    // A link ("Documents/ssh-link" -> ~/.ssh) is judged by where it really goes, too.
    const real = realpathSync(path);
    if (!samePath(real, path, platform)) candidates.push(real);
  } catch {
    /* a folder that cannot be resolved is judged by its name */
  }
  const homes = [home];
  try {
    homes.push(realpathSync(home));
  } catch {
    /* judged by its name */
  }
  for (const p of candidates) {
    if (parse(p).root === p) {
      return "This is the top of your computer's disk: a server given it can reach every file on this computer.";
    }
    for (const h of homes) {
      if (samePath(p, h, platform)) {
        return "This is your whole home folder: every file you have, including private ones. Choose a folder inside it instead.";
      }
      if (within(p, join(h, ".hmcp"), platform)) {
        return "This is hardened-mcp's own folder, where your locked keys and settings live. A server given it could read or change them.";
      }
      if (within(p, h, platform)) {
        const first = p.slice(h.length).split(/[\\/]+/).filter(Boolean)[0] ?? "";
        const keys = KEY_FOLDERS[platform === "win32" ? first.toLowerCase() : first];
        if (keys) return `This folder holds ${keys}. A server given it could use them to act as you. Choose another folder.`;
        if (first.startsWith(".")) {
          return "This is a hidden folder, where programs keep their own settings and sometimes their keys. Choose one of your own folders instead.";
        }
        if (platform === "darwin" && first === "Library") {
          return "This is where your apps keep their own data, including saved sign-ins and browser data. Choose one of your own folders instead.";
        }
        if (platform === "win32" && first.toLowerCase() === "appdata") {
          return "This is where your apps keep their own data, including saved sign-ins and browser data. Choose one of your own folders instead.";
        }
      }
    }
    // Inside your own home folder, the checks above are the ones that matter.
    if (homes.some((h) => within(p, h, platform))) continue;
    const homesRoot = dirname(home);
    const isHomesRoot = /^(\/Users|\/home|[A-Za-z]:\\Users)$/i.test(homesRoot);
    if (isHomesRoot && samePath(p, homesRoot, platform)) {
      return "This folder holds the home folder of everyone who uses this computer. Choose one of your own folders instead.";
    }
    if (isHomesRoot && within(p, homesRoot, platform) && !within(p, join(homesRoot, "Shared"), platform)) {
      return "This is another person's home folder on this computer. Choose one of your own folders instead.";
    }
    if (platform === "win32") {
      if (/^[A-Za-z]:\\(windows|program files( \(x86\))?|programdata)(\\|$)/i.test(p)) {
        return "This is one of the computer's own system folders. A server given it could change how this computer works. Choose one of your own folders instead.";
      }
    } else if (SYSTEM_POSIX.some((s) => within(p, s, platform))) {
      return "This is one of the computer's own system folders. A server given it could read its settings or change how it works. Choose one of your own folders instead.";
    }
  }
  return undefined;
}

export function shortcuts(home: string, platform: NodeJS.Platform = process.platform): DirListing["shortcuts"] {
  const out: DirListing["shortcuts"] = [{ label: "Home", path: home }];
  for (const name of ["Desktop", "Documents", "Downloads"]) {
    const path = join(home, name);
    if (existsSync(path)) out.push({ label: name, path });
  }
  if (platform === "win32") {
    for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
      const drive = `${letter}:\\`;
      if (existsSync(drive)) out.push({ label: `${letter}: drive`, path: drive });
    }
  }
  return out;
}

/** One folder's sub-folders. `raw` empty means the home folder. */
export function listDirs(raw: string | null, options: { home?: string; platform?: NodeJS.Platform } = {}): DirListing {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const requested = raw && raw.trim() ? raw.trim() : home;
  if (requested.includes("\0") || !isAbsolute(requested)) {
    throw unprocessable("A folder has to be given as a full path, starting from the top of the disk.");
  }
  const path = resolve(requested);

  let entries;
  try {
    if (!statSync(path).isDirectory()) throw unprocessable(`${path} is a file, not a folder.`);
    entries = readdirSync(path, { withFileTypes: true });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notFound(`There is no folder at ${path}.`);
    if (code === "EACCES" || code === "EPERM") {
      throw new HttpError(403, "forbidden", `This computer does not let the console look inside ${path}. Choose another folder.`);
    }
    throw unprocessable(`${path} could not be opened: ${(err as Error).message}`);
  }

  const dirs: DirListing["dirs"] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (platform === "win32" && WINDOWS_SYSTEM.has(entry.name.toLowerCase())) continue;
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      dirs.push({ name: entry.name, path: full });
    } else if (entry.isSymbolicLink()) {
      // Shown with where it really goes, so "Documents" pointing at a cloud drive is not a surprise.
      try {
        if (!statSync(full).isDirectory()) continue;
        dirs.push({ name: entry.name, path: full, symlinkTo: realpathSync(full) });
      } catch {
        /* a broken link is not a folder anyone can pick */
      }
    }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const parent = dirname(path);
  const warning = folderWarning(path, home, platform);
  return {
    path,
    parent: parent === path ? null : parent,
    dirs: dirs.slice(0, MAX_ENTRIES),
    truncated: dirs.length > MAX_ENTRIES,
    shortcuts: shortcuts(home, platform),
    ...(warning ? { warning } : {})
  };
}
