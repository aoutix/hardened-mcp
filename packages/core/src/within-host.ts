import { isAbsolute, resolve, sep } from "node:path";

/**
 * The two bounds that are worst to write by hand.
 *
 * `within` and `host` exist because the alternative is a regular expression,
 * and the regular expressions people write for these are nearly right. A path
 * bound built on `startsWith` admits `/srv/project-evil` for a bound of
 * `/srv/project`; a host bound built on `includes` admits
 * `api.example.com.evil.test`. Both read as correct and both are open.
 *
 * Kept in a file of its own so the decision engine's import graph stays as it
 * was: `node:path` is pure string work with no filesystem access, which is
 * what lets the engine go on running in a browser.
 */

/**
 * How an absolute path is turned into the one the filesystem really opens.
 *
 * A folder chosen as `/var/folders/x/my files` is `/private/var/folders/x/my
 * files` on macOS, and that second spelling is the one a filesystem server
 * reports and an AI then sends. Compared as strings, every call in the folder
 * is "outside" it (UT4 N8). Compared as real paths, both spellings are the
 * same folder, and a symlink inside the folder that points out of it is
 * outside, as it really is.
 *
 * Kept as a hook so this file needs no filesystem access: the Node side
 * installs one (`within-real.ts`, loaded by the package entry), and without
 * one paths are compared as written.
 */
export type RealPath = (absolute: string) => string;
let realPath: RealPath | null = null;
export function setRealPathResolver(fn: RealPath | null): void {
  realPath = fn;
}

/** Why a value is not inside the bound (one directory, or any of several), or `null` when it is. */
export function pathWithin(value: unknown, within: string | readonly string[]): string | null {
  if (typeof value !== "string") {
    return `must be a string path to be bounded by "within", and is ${value === null ? "null" : typeof value}`;
  }
  /*
   * A NUL byte ends the string inside a C library, so what a filesystem call
   * opens can be a prefix of what was checked here. Nothing legitimate sends
   * one.
   */
  if (value.includes("\u0000")) return `contains a NUL byte, which would truncate the path inside the upstream`;
  /*
   * `file:///etc/shadow` is a path wearing a scheme. Resolving it as a
   * relative path would put it under the bound and let it through, while the
   * upstream may well parse the URL and open the real path.
   */
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[a-zA-Z]:[\\/]/.test(value)) {
    return `looks like a URL rather than a path, and "within" bounds paths`;
  }

  const dirs = typeof within === "string" ? [within] : within;
  const problems: string[] = [];
  for (const dir of dirs) {
    const problem = pathWithinOne(value, dir);
    if (problem === null) return null;
    problems.push(problem);
  }
  return problems.join("; and it ");
}

function pathWithinOne(value: string, within: string): string | null {
  const written = resolve(within);
  /*
   * An absolute value is judged as it is. A relative one is resolved against
   * the bound rather than against the process's working directory, which the
   * caller does not know and which would make the same call mean different
   * things in different places.
   */
  const lexical = isAbsolute(value) ? resolve(value) : resolve(written, value);
  const base = realPath ? realPath(written) : written;
  const target = realPath ? realPath(lexical) : lexical;
  if (target === base) return null;
  // The separator is what makes this different from `startsWith`: without it
  // `/srv/project-evil` is inside `/srv/project`.
  if (target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)) return null;
  return `resolves to ${JSON.stringify(target)}, which is outside ${JSON.stringify(base)}`;
}

/** Why a URL's host is not allowed, or `null` when it is. */
export function urlHostAllowed(value: unknown, hosts: readonly string[]): string | null {
  if (typeof value !== "string") {
    return `must be a URL string to be bounded by "host", and is ${value === null ? "null" : typeof value}`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `is not a URL, so its host cannot be bounded (did you mean to send an absolute URL?)`;
  }
  /*
   * A scheme with no host has nothing for this bound to check, and letting it
   * through would be a bound that is not doing its job: `file:` reads a local
   * path and `javascript:` is not a fetch at all.
   */
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `uses the ${url.protocol} scheme; "host" bounds http and https URLs`;
  }

  // `URL` has already lowercased, punycoded and stripped any userinfo, so
  // `https://api.example.com@evil.test/` arrives here as `evil.test`.
  const host = url.hostname.replace(/\.$/, "");
  for (const allowed of hosts) {
    const want = allowed.toLowerCase().replace(/\.$/, "");
    if (want.startsWith(".")) {
      // ".example.com" is the domain and everything under it.
      const domain = want.slice(1);
      if (host === domain || host.endsWith(`.${domain}`)) return null;
    } else if (host === want) {
      return null;
    }
  }
  return `host ${JSON.stringify(host)} is not one of ${JSON.stringify(hosts)}`;
}
