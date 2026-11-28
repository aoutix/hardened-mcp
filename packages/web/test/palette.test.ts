import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The console's chart palette, checked rather than trusted.
 *
 * These values were not picked by eye. The first attempt put amber at hue 68
 * and red at hue 28, which looked fine and was not: ΔE 11.3 for *normal*
 * vision, under the floor of 15, which would have made "held for approval" and
 * "refused" hard to separate on a stacked bar — the one distinction this
 * product exists to draw.
 *
 * Catching that needed a calculation, so keeping it caught needs one too. A
 * palette validated once and then nudged is a palette that is not validated,
 * and a hue is exactly the kind of value somebody adjusts by half a degree to
 * make a screenshot look better.
 *
 * The bands and floors here are the dataviz method's, restated:
 *  - mark lightness: OKLCH L within 0.43–0.77 light, 0.48–0.67 dark
 *  - chroma floor 0.1, or the mark reads as grey
 *  - adjacent-pair separation >= 15 (OKLab ΔE x100) for normal vision
 */

const CSS = readFileSync(join(import.meta.dirname, "../ui/src/styles.css"), "utf8");

/**
 * The stylesheet with its comments removed.
 *
 * Needed because the file *explains* why the frosted-glass layer was taken out,
 * and that explanation names `backdrop-filter` and the 3D transforms. Asserting
 * over the raw text would fail on the prose describing the absence of the thing
 * — which is exactly the kind of check that gets deleted rather than fixed.
 */
const DECLS = CSS.replace(/\/\*[\s\S]*?\*\//g, "");

const BAND = { light: [0.43, 0.77], dark: [0.48, 0.67] } as const;
const CHROMA_FLOOR = 0.1;
const NORMAL_FLOOR = 15;

type Oklch = { L: number; C: number; h: number };

/**
 * Reads a token out of the stylesheet.
 *
 * `dark` picks the `:root[data-theme="dark"]` block. Both themes declare the
 * same token names, which is the point — the last declaration wins in CSS, so
 * a token present in one block and missing from the other is a bug this
 * function makes visible rather than papering over.
 */
function token(name: string, mode: "light" | "dark"): Oklch {
  const darkStart = CSS.indexOf(':root[data-theme="dark"]');
  expect(darkStart, "the dark block must exist").toBeGreaterThan(-1);
  const region = mode === "dark" ? CSS.slice(darkStart) : CSS.slice(0, darkStart);
  const re = new RegExp(`--${name}:\\s*oklch\\(([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)\\)`);
  const m = region.match(re);
  expect(m, `--${name} must be declared in the ${mode} palette`).not.toBeNull();
  return { L: Number(m![1]), C: Number(m![2]), h: Number(m![3]) };
}

/** OKLCH to OKLab. Separation is measured in Lab, where distance is uniform. */
function lab({ L, C, h }: Oklch): [number, number, number] {
  const r = (h * Math.PI) / 180;
  return [L, C * Math.cos(r), C * Math.sin(r)];
}

/** OKLab ΔE, scaled by 100 to match the validator's reporting. */
function deltaE(a: Oklch, b: Oklch): number {
  const [l1, a1, b1] = lab(a);
  const [l2, a2, b2] = lab(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2) * 100;
}

/** The ordered sets that are read as a set, and must therefore validate as one. */
const SETS: readonly { name: string; tokens: readonly string[] }[] = [
  /*
   * The verdict fills. These three appear stacked in one bar, so every adjacent
   * pair has to be separable.
   *
   * There is deliberately no categorical set beside them. One existed, and its
   * green sat ΔE 2.3 from `--mark-allow` in dark mode — a palette broad enough
   * to be CVD-separable cannot avoid the hues the verdicts have reserved. The
   * reserved-hue test below is what holds that line.
   */
  { name: "status marks", tokens: ["mark-allow", "mark-approve", "mark-deny"] }
];

describe.each(["light", "dark"] as const)("the %s palette", (mode) => {
  it.each(SETS)("$name sits inside the lightness band", ({ tokens }) => {
    const [lo, hi] = BAND[mode];
    for (const name of tokens) {
      const { L } = token(name, mode);
      expect(L, `--${name} (${mode}) lightness`).toBeGreaterThanOrEqual(lo);
      expect(L, `--${name} (${mode}) lightness`).toBeLessThanOrEqual(hi);
    }
  });

  it.each(SETS)("$name clears the chroma floor", ({ tokens }) => {
    for (const name of tokens) {
      const { C } = token(name, mode);
      expect(C, `--${name} (${mode}) would read as grey`).toBeGreaterThanOrEqual(CHROMA_FLOOR);
    }
  });

  it.each(SETS)("$name keeps every adjacent pair apart for normal vision", ({ tokens }) => {
    for (let i = 0; i < tokens.length - 1; i++) {
      const a = tokens[i]!;
      const b = tokens[i + 1]!;
      expect(deltaE(token(a, mode), token(b, mode)), `--${a} vs --${b} (${mode})`).toBeGreaterThanOrEqual(
        NORMAL_FLOOR
      );
    }
  });

  it("gives the sequential ramp a single hue and a monotonic lightness", () => {
    const steps = ["seq-1", "seq-2", "seq-3", "seq-4", "seq-5"].map((n) => token(n, mode));
    // One hue, light to dark. A ramp that changes hue is a rainbow, which
    // encodes a second thing nobody asked it to.
    const hues = new Set(steps.map((s) => s.h));
    expect(hues.size, "a sequential ramp is one hue").toBe(1);
    // Strictly monotonic — direction differs by mode, because on a dark
    // surface "more" has to mean lighter.
    const Ls = steps.map((s) => s.L);
    const rising = Ls.every((v, i) => i === 0 || v > Ls[i - 1]!);
    const falling = Ls.every((v, i) => i === 0 || v < Ls[i - 1]!);
    expect(rising || falling, `lightness must be monotonic, got ${Ls.join(", ")}`).toBe(true);
  });
});

describe("the status palette is reserved", () => {
  /*
   * A verdict hue must never turn up as "series 4". If it did, a chart would be
   * saying something it did not mean — and the reader who has learned that red
   * means refused would be right to read it that way.
   */
  it.each(["light", "dark"] as const)("no other mark reuses a verdict hue (%s)", (mode) => {
    const status = ["mark-allow", "mark-approve", "mark-deny"].map((n) => token(n, mode));
    // Every non-verdict fill a chart can use. Any token added here must clear
    // all three verdicts, which is the constraint that killed the old
    // six-colour categorical theme.
    const others = ["mark-unclassified", "seq-2", "seq-3", "seq-4", "seq-5"].map((n) => token(n, mode));
    for (const o of others) {
      for (const v of status) {
        expect(
          deltaE(o, v),
          `a chart fill is too close to a verdict colour (${mode})`
        ).toBeGreaterThanOrEqual(12);
      }
    }
  });

  it.each(["light", "dark"] as const)("keeps the unclassified mark inside the band (%s)", (mode) => {
    const [lo, hi] = BAND[mode];
    const { L, C } = token("mark-unclassified", mode);
    expect(L).toBeGreaterThanOrEqual(lo);
    expect(L).toBeLessThanOrEqual(hi);
    expect(C).toBeGreaterThanOrEqual(CHROMA_FLOOR);
  });
});

describe("the glass layer stays gone", () => {
  /*
   * Not nostalgia-policing. The previous build's frosted panes made the content
   * card a `backdrop-filter` root, which is a containing block for
   * `position: fixed` — so every overlay had to be portalled and a dialog
   * rendered in place would clip. Reintroducing one of these quietly brings
   * that class of bug back.
   */
  it("declares no backdrop-filter and no 3D transforms", () => {
    expect(DECLS).not.toMatch(/backdrop-filter/);
    expect(DECLS).not.toMatch(/perspective\(/);
    expect(DECLS).not.toMatch(/rotateY\(/);
    expect(DECLS).not.toMatch(/translateZ\(/);
  });

  it("loads its own fonts rather than a CDN's", () => {
    // The console serves itself under `default-src 'none'` with
    // `font-src 'self'`, so a remote face is not merely a preference.
    const faces = [...CSS.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]);
    expect(faces.length).toBeGreaterThan(0);
    for (const face of faces) {
      expect(face, "a webfont must be self-hosted under /fonts").toMatch(/url\("\/fonts\//);
    }
  });
});
