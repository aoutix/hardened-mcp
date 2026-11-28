import { INVISIBLE_ANYWHERE, hasLookalikeLetters, readsAs } from "hmcp-core";

/**
 * Whether an upstream's name for a tool can be used safely.
 *
 * A tool name is not just text on a screen. It is the key the exposure switch,
 * every approval row and `bindingHash` are stored under, and it is the thing an
 * operator reads when deciding what to switch off. So two names that a human
 * cannot tell apart, but the database can, break the one promise the kill
 * switch makes: an upstream advertising both `delete_note` and
 * `delete_note​` shows a reviewer two identical rows, and switching one
 * off leaves the other live, callable, and reported as off.
 *
 * `normalizeTenantKey` already refuses this class of thing for tenants, with
 * the reasoning that "a key that can be spelled two ways is a key that can be
 * made to collide or to split". Tool names arrive from a server we do not
 * control, so they need it more, not less.
 *
 * The name is *refused* rather than normalised. Normalising would fold two
 * genuinely distinct upstream tools onto one key, which trades a visible
 * problem for a silent one — and an upstream whose tool cannot be named
 * unambiguously is in the same position as one whose tool cannot be
 * classified, which this gateway already declines to expose.
 */

/** Generous for a tool name, short of being a payload. */
const MAX_TOOL_NAME = 128;

/*
 * Control codes: C0, DEL and C1. These are the ones that can drive a terminal
 * -- clear a screen, move a cursor -- as well as being unreadable.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/*
 * Space characters other than the ordinary one. A reader cannot tell a
 * no-break or ideographic space from a plain space, or a thin one from none.
 */
const ODD_SPACE = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/;

/** A run of letters: the unit a reader takes in at once. */
const WORD = /\p{L}+/gu;

/**
 * Why this name cannot be used, or `undefined` if it can.
 *
 * Deliberately not an allowlist of characters. Tool names in the wild are
 * snake_case, kebab-case, camelCase, dotted and occasionally non-Latin, and
 * refusing a legitimate Japanese tool name would be a bug rather than a
 * safeguard. What is refused is text that cannot be *read*: anything invisible,
 * anything that reorders what follows it, and anything that is not already in
 * its composed form.
 */
export function toolNameProblem(name: string): string | undefined {
  if (name.length === 0) return "it is empty";
  if (name.length > MAX_TOOL_NAME) {
    return `it is ${name.length} characters; the maximum is ${MAX_TOOL_NAME}`;
  }
  /*
   * Anything that draws nothing. The list is shared with the scanner's
   * description check (`unicode.ts` in core) and has no exceptions here: an
   * emoji's presentation selector is ordinary in prose and has no business in
   * an identifier, where all it can do is make two names differ invisibly.
   */
  const bad = CONTROL.exec(name) ?? INVISIBLE_ANYWHERE.exec(name) ?? ODD_SPACE.exec(name);
  if (bad) {
    const code = bad[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return (
      `it contains U+${code} at offset ${bad.index}, which a reviewer cannot see. ` +
      `A name that renders identically to another one is a kill switch that appears to work and does not`
    );
  }
  if (name !== name.normalize("NFC")) {
    return (
      "it is not in Unicode composed (NFC) form, so the same name could be written a second way " +
      "and stored under a different key"
    );
  }
  if (name.trim() !== name) return "it begins or ends with whitespace, which is invisible in a listing";

  /*
   * A compatibility form of an ASCII character: fullwidth `ｄ`, mathematical
   * bold `𝐝`, a circled digit. It is drawn as the plain character and is a
   * different code point, so `ｄelete_note` is `delete_note` to a reader and
   * to nothing else -- not to a policy rule, and not to the verb list that
   * decides whether a claim to be read-only is believed.
   */
  for (const ch of name) {
    if (ch.codePointAt(0)! < 0x80) continue;
    if (/^[\x21-\x7e]+$/.test(ch.normalize("NFKC"))) {
      const code = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      return (
        `it contains U+${code}, a compatibility form that is drawn as "${ch.normalize("NFKC")}" ` +
        `and is not that character, so the name reads as one thing and is stored as another`
      );
    }
  }

  /*
   * A word that mixes Latin letters with letters from another script that are
   * drawn the same way: `dеlete` with a Cyrillic `е`. A name wholly in another
   * script is fine and so is `get_заметку`, where each word keeps to one
   * script; what is refused is a single word a reader takes for Latin and the
   * bytes say is not. (A word that is *entirely* look-alikes is caught the
   * other way, by `displayKey`, when it collides with the name it imitates.)
   */
  for (const [word] of name.matchAll(WORD)) {
    if (/[A-Za-z]/.test(word) && hasLookalikeLetters(word)) {
      return (
        `"${word}" mixes Latin letters with look-alike letters from another script, ` +
        `so it reads as a different name from the one it is stored under`
      );
    }
  }
  return undefined;
}

/**
 * What two names have to differ in for a human to be able to tell them apart.
 *
 * Case is folded and separators are dropped, so `delete_note`, `delete-note`
 * and `DeleteNote` share a key. That is deliberately more aggressive than
 * `toolNameProblem`: those three are each perfectly readable on their own, and
 * a reviewer scanning a list of forty tools should still never have to notice
 * that two rows differ only by a hyphen before switching the right one off.
 */
export function displayKey(name: string): string {
  // `readsAs` folds compatibility forms and look-alike letters, so a name
  // spelled wholly in Cyrillic or fullwidth collides with the Latin name it
  // is drawn as.
  return readsAs(name).toLowerCase().replace(/[-._\s]+/g, "");
}

/**
 * The longest tool name a model API accepts.
 *
 * Anthropic's and OpenAI's tool-calling APIs both cap a tool name at 64
 * characters, and reject the whole request -- every tool, not the one long
 * name -- when a name is over. In practice that ends the session.
 */
export const CLIENT_TOOL_NAME_LIMIT = 64;

/**
 * The name a client sends the model for one of a gateway's tools.
 *
 * Claude Code's scheme, `mcp__<server>__<tool>`, where the server is the name
 * the gateway's entry has in the client's config. Other clients prefix
 * differently or not at all; this is the longest of the common ones, so a name
 * that fits here fits elsewhere.
 */
export function clientToolName(entryName: string, localName: string): string {
  return `mcp__${entryName}__${localName}`;
}

/**
 * How long one of the gateway's own tool names may be and still fit.
 *
 * Wrapping a server makes every name longer: `mcp__github__<tool>` becomes
 * `mcp__hmcp__github__<tool>`. A tool that fitted when the server was used
 * directly can stop fitting, so the room left is worked out from the entry's
 * name and handed to the gateway as `max_tool_name_length`.
 */
export function toolNameBudget(entryName: string): number {
  return CLIENT_TOOL_NAME_LIMIT - clientToolName(entryName, "").length;
}
