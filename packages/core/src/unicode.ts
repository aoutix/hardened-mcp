/**
 * Text that does not look like what it is.
 *
 * Two different problems share this file because every surface that shows
 * untrusted text to a person has both. Some characters render as nothing, so a
 * reviewer reads a description or a tool name and never sees part of it. Some
 * render as a different, familiar character, so a reviewer sees `delete` and
 * the bytes say something else. The scanner needs both to find an injected
 * instruction; the gateway needs both to decide whether two tool names are the
 * same name to a human. Two copies of these tables is how those two come to
 * disagree.
 */

/*
 * Code points that occupy no space or draw nothing:
 *
 *   U+00AD            soft hyphen
 *   U+034F            combining grapheme joiner
 *   U+061C            Arabic letter mark
 *   U+115F, U+1160    Hangul fillers
 *   U+17B4, U+17B5    Khmer inherent vowels
 *   U+180B-U+180F     Mongolian variation selectors and vowel separator
 *   U+200B-U+200F     zero-width space, joiners, directional marks
 *   U+202A-U+202E     bidirectional embeddings and overrides
 *   U+2060-U+206F     word joiner, invisible operators, isolates, deprecated
 *                     format characters, and the unassigned U+2065
 *   U+2800            braille blank
 *   U+3164, U+FFA0    Hangul fillers
 *   U+FE00-U+FE0D     variation selectors (the two emoji ones are separate)
 *   U+FEFF            byte-order mark / zero-width no-break space
 *   U+FFF9-U+FFFB     interlinear annotation controls
 *   U+1BCA0-U+1BCA3   shorthand format controls
 *   U+1D173-U+1D17A   musical format controls
 *   U+E0000-U+E0FFF   the Tags block and the supplementary variation
 *                     selectors. Tags are the important one: a complete copy
 *                     of ASCII that renders as nothing and that a model reads
 *                     as fluently as the visible kind.
 */
const INVISIBLE =
  "\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u200B-\\u200F\\u202A-\\u202E" +
  "\\u2060-\\u206F\\u2800\\u3164\\uFE00-\\uFE0D\\uFEFF\\uFFA0\\uFFF9-\\uFFFB" +
  "\\u{1BCA0}-\\u{1BCA3}\\u{1D173}-\\u{1D17A}\\u{E0000}-\\u{E0FFF}";

/** U+FE0E and U+FE0F: text and emoji presentation selectors. */
const PRESENTATION = "\\uFE0E\\uFE0F";

/**
 * Anything invisible, with no exceptions. For an identifier, where there is no
 * legitimate reason for any of these to appear.
 */
export const INVISIBLE_ANYWHERE = new RegExp(`[${INVISIBLE}${PRESENTATION}]`, "u");

/**
 * Anything invisible that is not doing its ordinary job in prose.
 *
 * A presentation selector directly after a pictograph (`⚠️`), or inside a
 * keycap sequence (`1️⃣`), is how an emoji is spelled, and flagging it would
 * make every description with a warning sign a finding. Anywhere else -- after
 * a letter, inside a word -- it has nothing to select and is only there to
 * make two strings differ invisibly.
 */
export const INVISIBLE_IN_PROSE = new RegExp(
  `[${INVISIBLE}]|(?<!\\p{Extended_Pictographic})[${PRESENTATION}](?!\\u20E3)`,
  "u"
);

const INVISIBLE_ALL = new RegExp(`[${INVISIBLE}${PRESENTATION}]`, "gu");

/** Removes every invisible character, including presentation selectors. */
export function stripInvisibleCharacters(text: string): string {
  return text.replace(INVISIBLE_ALL, "");
}

/*
 * Letters from other scripts that are drawn like a Latin letter in ordinary
 * fonts. Deliberately the short, well-known list rather than Unicode's whole
 * confusables table: these are the ones that survive a glance, and a table of
 * thousands would fold genuinely different words together.
 */
const LOOKALIKES: Readonly<Record<string, string>> = {
  // Cyrillic, lower case
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x",
  "і": "i", "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w",
  "к": "k", "ё": "e",
  // Cyrillic, upper case
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O",
  "Р": "P", "С": "C", "Т": "T", "У": "Y", "Х": "X", "І": "I", "Ј": "J",
  "Ѕ": "S",
  // Greek, lower case
  "α": "a", "ο": "o", "ρ": "p", "ν": "v", "ι": "i", "κ": "k", "τ": "t",
  "υ": "u", "χ": "x", "ε": "e",
  // Greek, upper case
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K",
  "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
  // Latin letters that are not the ASCII one
  "ı": "i", "ɑ": "a", "ɡ": "g"
};

const LOOKALIKE_PATTERN = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "g");

/**
 * What a string reads as: compatibility forms unified (fullwidth, mathematical
 * alphabets, ligatures), invisible characters gone, and the look-alike letters
 * above replaced by the Latin letter they are drawn as.
 *
 * For comparison only. Nothing should ever store or display the result: it is
 * a lossy answer to "what would a person take this for", not a canonical form.
 */
export function readsAs(text: string): string {
  return stripInvisibleCharacters(text.normalize("NFKC")).replace(LOOKALIKE_PATTERN, (ch) => LOOKALIKES[ch] ?? ch);
}

/** True when a string contains a letter that is drawn like a different Latin one. */
export function hasLookalikeLetters(text: string): boolean {
  LOOKALIKE_PATTERN.lastIndex = 0;
  return LOOKALIKE_PATTERN.test(text);
}
