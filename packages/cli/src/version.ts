import { createRequire } from "node:module";

/**
 * This package's version, read from its own `package.json`.
 *
 * It used to be typed out wherever it was needed, which is five places that
 * each go on saying 0.1.0 after the first release that is not 0.1.0.
 * `package.json` sits one level above both `src/` and `dist/`, and npm always
 * ships it, so the same relative path works from a checkout and from an
 * installed package.
 */
export const VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
