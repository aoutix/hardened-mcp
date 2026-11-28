import { describe, expect, it } from "vitest";
import { displayKey, toolNameProblem } from "../src/toolname.js";

/**
 * The promise is that no two tools a reviewer cannot tell apart are both
 * exposed, because the kill switch, every approval and every rule is keyed by
 * the name. The check knew the zero-width and bidirectional controls and not
 * the other characters that draw nothing, and it compared names byte for byte
 * where a reader compares shapes.
 */
describe("a tool name carrying something a reviewer cannot see", () => {
  it.each([
    ["a trailing variation selector", "delete_note️"],
    ["a tag character", "delete_note\u{E0061}"],
    ["a supplementary variation selector", "delete_note\u{E0100}"],
    ["a Hangul filler", "delete_noteㅤ"],
    ["a halfwidth Hangul filler", "delete_noteﾠ"],
    ["a braille blank", "delete_note⠀"],
    ["a Mongolian vowel separator", "delete_note᠎"],
    ["an unassigned format character", "delete_note⁥"],
    ["a no-break space", "delete note"],
    ["an ideographic space", "delete　note"]
  ])("is refused: %s", (_label, name) => {
    expect(toolNameProblem(name)).toBeDefined();
  });

  it("names the code point, so the operator can find it", () => {
    expect(toolNameProblem("delete_note\u{E0061}")).toMatch(/U\+E0061/);
    expect(toolNameProblem("delete_note️")).toMatch(/U\+FE0F/);
  });
});

describe("a tool name written in letters that only look like the ones it shows", () => {
  it.each([
    ["a Cyrillic e inside a Latin word", "dеlete_note"],
    ["a Greek omicron inside a Latin word", "delete_nοte"],
    ["a fullwidth letter", "ｄelete_note"],
    ["a mathematical bold letter", "\u{1D41D}elete_note"],
    ["a dotless i", "delıte_note"]
  ])("is refused: %s", (_label, name) => {
    expect(toolNameProblem(name)).toBeDefined();
  });

  it("treats a whole-word look-alike as the name it reads as", () => {
    // Every letter here is Cyrillic, so no single word mixes scripts -- but it
    // is drawn exactly like the Latin one, and the gateway refuses the second
    // of two names that share a display key.
    expect(displayKey("ехо")).toBe(displayKey("exo"));
    expect(displayKey("get_nоte")).toBe(displayKey("get_note"));
    expect(displayKey("ｇｅｔ＿ｎｏｔｅ")).toBe(displayKey("get_note"));
  });
});

describe("names that are merely not English", () => {
  it.each([
    ["Japanese", "ノート取得"],
    ["Russian", "получить_заметку"],
    ["Greek", "λήψη_σημείωσης"],
    ["a Latin verb with a Cyrillic noun", "get_заметку"],
    ["accented Latin", "créer_note"],
    ["German", "notiz_löschen"]
  ])("are still accepted: %s", (_label, name) => {
    expect(toolNameProblem(name)).toBeUndefined();
  });

  it("still accepts every ordinary convention", () => {
    for (const name of ["get_note", "get-note", "getNote", "Get.Note", "notes:get", "v2_get_note"]) {
      expect(toolNameProblem(name)).toBeUndefined();
    }
  });
});
