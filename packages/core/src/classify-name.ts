import type { Effect } from "./policy.js";

/**
 * What a tool's own name says it does.
 *
 * This lives in `core` rather than beside the gateway's `classify()` because
 * two things now ask the question and they must not answer it differently.
 * The gateway uses it as the last resort when nothing else classified a tool,
 * and as the thing that *contradicts* a dishonest `readOnlyHint`. The console
 * uses it to warn a reviewer who is about to mark a tool whose name begins
 * with `delete` as a read -- the same dishonest-annotation move, made by a
 * human instead of an upstream. Two copies of these verb lists is how the two
 * come to disagree about what `purge_all` is.
 *
 * It is a heuristic and is only ever used as one: the gateway treats it as the
 * weakest source of a classification, and the console as a warning a person
 * may override.
 */

/**
 * Leading verbs that indicate what an upstream tool does, used only as a last
 * resort. Anything these do not match stays unclassified, which under the
 * default posture means denied - a new upstream tool is not reachable until
 * someone classifies it.
 *
 * Matched as the first *word* of a name, not as a literal prefix, because MCP
 * servers in the wild name tools every way at once: `delete_note`,
 * `delete-note`, `deleteNote`, `delete.note`. These were `delete_`-style
 * prefixes, which meant a server using any convention but snake_case got no
 * classification from its name at all -- and that is not merely a missed hint.
 * The name is what contradicts a `readOnlyHint`, so a kebab-case `delete-note`
 * claiming to be read-only was believed, which is exactly the thing this
 * function exists to refuse.
 */
export const DESTRUCTIVE_VERBS = [
  "delete",
  "remove",
  "destroy",
  "purge",
  "drop",
  "truncate",
  "revoke",
  "wipe",
  "erase",
  "nuke",
  "unlink",
  "rm",
  "del",
  "clear",
  "flush",
  "kill",
  "terminate",
  "shutdown",
  "uninstall",
  "prune"
];
const WRITE_VERBS = [
  "create",
  "update",
  "insert",
  "add",
  "set",
  "put",
  "patch",
  "post",
  "write",
  "send",
  "publish",
  "upload",
  "move",
  "rename",
  "assign",
  "approve",
  "cancel",
  "execute",
  "run",
  "invoke",
  "trigger",
  "toggle",
  "enable",
  "disable",
  "start",
  "stop",
  "reset",
  "edit",
  "modify",
  "change",
  "replace",
  "append",
  "overwrite",
  "save",
  "store",
  "commit",
  "push",
  "merge",
  "deploy",
  "install",
  "apply",
  "submit",
  "exec",
  "eval",
  "shell",
  "restart",
  "pay",
  "transfer",
  "charge",
  "refund",
  "buy",
  "sell",
  "order",
  "book",
  "schedule",
  "register",
  "import",
  "sync",
  "grant",
  "invite",
  "share",
  "copy",
  "clone",
  "archive",
  "restore",
  "lock",
  "unlock",
  "notify",
  "email",
  "reply",
  "comment"
];
const READ_VERBS = [
  "get",
  "list",
  "read",
  "fetch",
  "search",
  "find",
  "query",
  "describe",
  "show",
  "count",
  "echo",
  "preview"
];

/**
 * Words that agree with a `readOnlyHint` without being enough on their own.
 *
 * A hint is believed only when the name says the same thing, and plenty of
 * honest read tools are not named verb-first: `git_status`, `directory_tree`,
 * `check_health`. Requiring one of the dozen verbs above would refuse all of
 * them, and a gateway that refuses most of what it is put in front of gets
 * switched off. So with the hint present this wider vocabulary counts too.
 *
 * It is deliberately kept out of `classifyByName`. There, one word decides the
 * classification with nothing to corroborate it, so the list has to be short
 * and unambiguous. Here two independent signals have to line up.
 */
const READ_WORDS_WITH_HINT = [
  "check",
  "view",
  "lookup",
  "retrieve",
  "inspect",
  "status",
  "stat",
  "info",
  "ping",
  "whoami",
  "exists",
  "validate",
  "verify",
  "summarize",
  "analyze",
  "analyse",
  "compare",
  "diff",
  "calculate",
  "compute",
  "convert",
  "translate",
  "parse",
  "explain",
  "help",
  "version",
  "browse",
  "peek",
  "tail",
  "head",
  "cat",
  "ls",
  "tree",
  "grep",
  "select",
  "resolve",
  "estimate",
  "measure",
  "history",
  "log",
  "blame"
];

export interface NameOptions {
  /**
   * Whether the name may carry the gateway's own `<upstream>__` prefix.
   *
   * True for a name as the agent sees it. False for the name exactly as the
   * upstream advertised it, where a `__` is the upstream's own choice and
   * nothing in front of it may be discarded.
   */
  readonly namespaced?: boolean;
}

export function classifyByName(name: string, options: NameOptions = {}): Effect | undefined {
  const first = firstWord(name, options);
  if (first === undefined) return undefined;
  if (DESTRUCTIVE_VERBS.includes(first)) return "destructive";
  if (WRITE_VERBS.includes(first)) return "write";
  if (READ_VERBS.includes(first)) return "read";
  return undefined;
}

/**
 * Whether a tool's name supports its own claim to be read-only.
 *
 * True when some word of the name says "read" and no word says otherwise.
 * Every word is weighed, not only the first: `status_then_delete` has a read
 * word in front and a destructive one behind it, and the one behind it is the
 * one that matters.
 */
export function nameAgreesWithReadOnlyHint(name: string, options: NameOptions = {}): boolean {
  const all = words(name, options);
  if (all.some((w) => DESTRUCTIVE_VERBS.includes(w) || WRITE_VERBS.includes(w))) return false;
  return all.some((w) => READ_VERBS.includes(w) || READ_WORDS_WITH_HINT.includes(w));
}

/**
 * The words of a tool name, under any of the conventions upstreams use.
 *
 * Separators and camelCase boundaries both become word breaks, so
 * `delete_note`, `delete-note`, `deleteNote` and `Delete.Note` all yield
 * `delete`, `note`.
 *
 * A `<server>__` namespace is dropped first. It is the gateway's own prefix,
 * not part of what the upstream called the tool, and reading a verb out of it
 * would let an upstream *named* `delete` turn every one of its reads
 * destructive. Only the first `__` is treated that way: the gateway adds
 * exactly one prefix, so anything after it -- including a second `__` -- is
 * the upstream's own text. Cutting at the *last* one instead let an upstream
 * hide its verb, with `purge__records` reading as `records`.
 */
function words(name: string, options: NameOptions = {}): string[] {
  const namespaced = options.namespaced ?? true;
  const local = namespaced && name.includes("__") ? name.slice(name.indexOf("__") + 2) : name;
  return local
    .replace(/[-._:\s]+/g, " ")
    // lower→upper and acronym→word boundaries, so `deleteNote` and `HTTPGet`
    // both split where a reader would split them.
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim()
    .toLowerCase()
    .split(" ")
    .filter((w) => w.length > 0);
}

/** The first word of a tool name. See `words`. */
export function firstWord(name: string, options: NameOptions = {}): string | undefined {
  return words(name, options)[0];
}
