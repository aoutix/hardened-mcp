/**
 * Words for the sign-in callback page, kept apart from the component so the
 * test suite can import them without a DOM.
 */

/**
 * "notion.signin", "notion_oauth" or "notion" -> "Notion". Sign-in keys are
 * saved as `<server>.signin`, so the suffix is dropped first; otherwise the
 * heading would read "Signed in to Notion.signin". The name is a locked-key
 * name, never a value.
 */
export function providerName(secretName: string): string | null {
  const server = secretName.replace(/[-_.](oauth|sign[-_]?in|token)$/i, "").split(".")[0] ?? "";
  // A pasted address on this computer is named the way the rest of the console names it (UT2: "Signed in to Local").
  if (/^local([_-]server)?([_-]\d+)?$/i.test(server)) return "the server on this computer";
  const words = server.replace(/[-_]+/g, " ").trim();
  if (!words) return null;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
