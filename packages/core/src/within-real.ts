import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setRealPathResolver } from "./within-host.js";

/**
 * The real path of `absolute`, through every symlink on the way to it. A path
 * that doesn't exist yet (a file about to be written) is the real path of its
 * deepest existing ancestor with the rest added back, so `<link>/new.txt` is
 * judged where it will really be created.
 */
export function realPathDeepest(absolute: string): string {
  const rest: string[] = [];
  let at = absolute;
  for (;;) {
    try {
      const real = realpathSync.native(at);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const up = dirname(at);
      // The root itself can't be resolved: compare as written.
      if (up === at) return absolute;
      rest.push(basename(at));
      at = up;
    }
  }
}

setRealPathResolver(realPathDeepest);
