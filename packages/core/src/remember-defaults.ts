/**
 * Defaults for a remembered approval, in a file of their own because both the
 * approval broker (which names them in its prompt) and the code that builds
 * the grant need them, and those two already depend on each other.
 */

/** How long a remembered approval lasts unless the caller says otherwise. */
export const REMEMBER_DEFAULT_TTL_SECONDS = 60 * 60;

/** How many calls it releases unless the caller says otherwise. */
export const REMEMBER_DEFAULT_USES = 20;
