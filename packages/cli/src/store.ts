import { existsSync } from "node:fs";
import { ApprovalStore, expandPath } from "hmcp-core";

/** A problem to report as a message, not as a stack trace. */
export class StoreNotFound extends Error {}

/**
 * Opens an approvals database.
 *
 * `explicit` is the difference between a path somebody typed and a path a
 * policy supplied. Opening a database creates it, which is right for a
 * gateway starting for the first time and wrong for a reviewer who has
 * mistyped `--store`: the typo became an empty database, and the answer came
 * back "Nothing is waiting for approval". That reads as all clear and means
 * "I looked in the wrong place", from the one command somebody runs before
 * deciding nothing needs their attention.
 */
export function storeAt(path: string, explicit: boolean): ApprovalStore {
  const full = expandPath(path);
  if (explicit && !existsSync(full)) {
    throw new StoreNotFound(
      `no approvals database at ${full}. Nothing was created, because a path given on the command ` +
        `line that does not exist is more likely a typo than a new store -- and an empty store ` +
        `answers every question with "nothing".`
    );
  }
  return new ApprovalStore(full);
}
