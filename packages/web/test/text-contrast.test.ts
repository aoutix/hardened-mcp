import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * UT4: grey text on the sunken background (segmented controls, inactive tabs,
 * the settings file's line numbers) measured 4.31:1 in light mode, and the
 * grey in dark mode fell under 4.5:1 on the raised and green-tinted cards.
 */
const css = readFileSync(join(import.meta.dirname, "..", "ui", "src", "styles.css"), "utf8");
const block = (selector: string) => css.slice(css.indexOf(selector), css.indexOf("}", css.indexOf(selector)));
const token = (text: string, name: string) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i").exec(text)![1]!;

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
};

describe("soft text reaches 4.5:1", () => {
  it("in light mode, on the card, the page and the sunken controls", () => {
    const light = block(".theme-light {");
    for (const bg of ["card", "bg", "sunken"]) expect(ratio(token(light, "soft"), token(light, bg))).toBeGreaterThanOrEqual(4.5);
  });
  it("in dark mode, on the card, the raised card and a green-tinted choice", () => {
    const dark = block(':root[data-theme="dark"]');
    for (const bg of ["card", "raised", "sunken", "bg"]) expect(ratio(token(dark, "soft"), token(dark, bg))).toBeGreaterThanOrEqual(4.5);
    // The selected (green-tinted) option card and the folder picker's raised row, as measured by UT4.
    expect(ratio(token(dark, "soft"), "#393e35")).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(dark, "soft"), "#3a3531")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("green link text reaches 4.5:1 (UT4 N1)", () => {
  it("uses the ok token, which is the mint green on dark cards", () => {
    const dark = block(':root[data-theme="dark"]');
    for (const bg of ["card", "raised", "bg"]) expect(ratio(token(dark, "ok"), token(dark, bg))).toBeGreaterThanOrEqual(4.5);
    const light = block(".theme-light {");
    for (const bg of ["card", "bg"]) expect(ratio(token(light, "ok"), token(light, bg))).toBeGreaterThanOrEqual(4.5);
  });
  it("no text is coloured with the button green, which is 2.9:1 on a dark card", () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith(".tsx") ? [join(d, f)] : []));
    const offenders = walk(join(import.meta.dirname, "..", "ui", "src")).filter((f) => /(^|[\s"'`])text-primary(?=[\s"'`])/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("white text on the primary button reaches 4.5:1, hovered too (UT4 R3-3)", () => {
  it("in both themes", () => {
    for (const theme of [block(".theme-light {"), block(':root[data-theme="dark"]')]) {
      for (const name of ["primary", "primary-hover"]) expect(ratio(token(theme, "on-primary"), token(theme, name))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
