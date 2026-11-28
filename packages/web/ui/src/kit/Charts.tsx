import { useId, useState, type ReactNode } from "react";
import { num } from "./format";
import { cx } from "./util";

/*
 * Two chart shapes from the reference, drawn with CSS and SVG and no chart
 * library: a row of capsule bars, and a half gauge. Both use the verdict marks
 * from styles.css, so green is always "ran", amber "asked", red "blocked".
 */

export type MarkKey = "allow" | "approve" | "deny" | "unclassified";

const MARK_LABEL: Record<MarkKey, string> = {
  allow: "ran freely",
  approve: "asked you",
  deny: "blocked",
  unclassified: "not labelled"
};

export interface BarDatum {
  /** Axis label under the bar ("Mon", "14:00"). */
  label: string;
  /** Longer label for the tooltip and table ("Monday 3 Nov"). */
  title?: string;
  /** Stacked mode: counts per verdict. */
  allow?: number;
  approve?: number;
  deny?: number;
  /** Single mode: one value. */
  value?: number;
}

/**
 * Rounded vertical bars. In `stacked` mode each bar stacks allow / approve /
 * deny from the bottom; in `single` mode it is one green bar with the largest
 * drawn darker. A bucket with nothing in it is a hatched capsule rather than
 * a missing bar, so "no calls" never reads as "no data". Hover or focus a bar
 * for its numbers; screen readers get a table.
 */
export function CapsuleBarChart({
  data,
  mode = "stacked",
  height = 200,
  label,
  unit = "calls",
  emptyHeight = 0.42
}: {
  data: BarDatum[];
  mode?: "stacked" | "single";
  height?: number;
  /** Accessible name of the chart, also the table caption. */
  label: string;
  /** What a count counts, for the tooltip ("calls"). */
  unit?: string;
  /** Height of a hatched empty bar, as a fraction of the plot. */
  emptyHeight?: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const total = (d: BarDatum) => (mode === "single" ? (d.value ?? 0) : (d.allow ?? 0) + (d.approve ?? 0) + (d.deny ?? 0));
  const max = Math.max(1, ...data.map(total));
  const biggest = data.reduce((best, d, i) => (total(d) > total(data[best] ?? d) ? i : best), 0);
  const describe = (d: BarDatum) =>
    mode === "single"
      ? `${d.title ?? d.label}: ${num(d.value ?? 0)} ${unit}`
      : `${d.title ?? d.label}: ${num(total(d))} ${unit} (${num(d.allow ?? 0)} ${MARK_LABEL.allow}, ${num(d.approve ?? 0)} ${MARK_LABEL.approve}, ${num(d.deny ?? 0)} ${MARK_LABEL.deny})`;

  return (
    <figure className="relative m-0 overflow-x-clip">
      <div className="flex items-end gap-[clamp(4px,1.6vw,14px)]" style={{ height: height + 28 }} role="group" aria-label={label}>
        {data.map((d, i) => {
          const t = total(d);
          const h = t === 0 ? emptyHeight : Math.max(0.16, t / max);
          const on = active === i;
          return (
            <div
              key={`${d.label}-${i}`}
              className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
              onMouseEnter={() => setActive(i)}
              onMouseLeave={() => setActive((a) => (a === i ? null : a))}
            >
              {on && <Tooltip>{describe(d)}</Tooltip>}
              <div
                tabIndex={0}
                role="img"
                aria-label={describe(d)}
                onFocus={() => setActive(i)}
                onBlur={() => setActive((a) => (a === i ? null : a))}
                className={cx(
                  "flex w-full max-w-[64px] flex-col-reverse overflow-hidden rounded-full transition-[filter] duration-150 focus-visible:outline-offset-4",
                  t === 0 && "hatch",
                  on && t > 0 && "brightness-110"
                )}
                style={{ height: Math.round(h * height) }}
              >
                {t > 0 &&
                  (mode === "single" ? (
                    <span className="block h-full w-full" style={{ background: i === biggest ? "var(--green-deep)" : "var(--seq-3)" }} />
                  ) : (
                    (["allow", "approve", "deny"] as const).map((k) =>
                      d[k] ? <span key={k} className="block w-full" style={{ flexGrow: d[k], background: `var(--mark-${k})` }} /> : null
                    )
                  ))}
              </div>
              <span className="mt-2 h-5 w-full overflow-visible text-center text-[12px] whitespace-nowrap text-soft" aria-hidden>
                {d.label}
              </span>
            </div>
          );
        })}
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            {mode === "single" ? (
              <th scope="col">{unit}</th>
            ) : (
              <>
                <th scope="col">Ran freely</th>
                <th scope="col">Asked you</th>
                <th scope="col">Blocked</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {data.map((d, i) => (
            <tr key={i}>
              <th scope="row">{d.title ?? d.label}</th>
              {mode === "single" ? (
                <td>{d.value ?? 0}</td>
              ) : (
                <>
                  <td>{d.allow ?? 0}</td>
                  <td>{d.approve ?? 0}</td>
                  <td>{d.deny ?? 0}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function Tooltip({ children }: { children: ReactNode }) {
  return (
    <span
      role="presentation"
      className="pointer-events-none absolute bottom-full z-10 mb-1 w-max max-w-[220px] -translate-y-1 rounded-xl bg-ink px-3 py-2 text-[12px] leading-snug font-medium text-[var(--bg)] shadow-[var(--shadow-md)]"
    >
      {children}
    </span>
  );
}

export interface GaugeSegment {
  label: string;
  value: number;
  /** A verdict mark, "deep" for the brand deep green, or "hatch" for the remainder. */
  mark: MarkKey | "deep" | "hatch";
}

/**
 * A semicircle split into segments with round ends, a big number in the
 * middle and a legend underneath, as in the reference's "Project Progress".
 */
export function HalfGauge({
  segments,
  center,
  caption,
  label
}: {
  segments: GaugeSegment[];
  /** The big number, usually a percentage. */
  center: ReactNode;
  /** One muted line under the number. */
  caption?: ReactNode;
  /** Accessible summary of the gauge. */
  label: string;
}) {
  const raw = useId();
  const hatchId = `hatch${raw.replace(/[^a-zA-Z0-9]/g, "")}`;
  const R = 80;
  const W = 26;
  const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
  /*
   * Flat ends between segments, a thin gap, and only the arc's two outer ends
   * rounded. Rounding every segment cost each one a full cap's length, so a
   * small share shrank to a dot; this way the arc is read by length alone.
   */
  const gap = 1.2;
  let at = 0;
  const arcs = segments.map((s) => {
    const share = total ? (Math.max(0, s.value) / total) * 100 : 0;
    const start = at;
    at += share;
    const len = Math.max(0.001, share - gap);
    return { s, share, dash: `${len} 200`, offset: -(start + gap / 2) };
  });
  const shown = arcs.filter((a) => a.share > 0);
  const color = (m: GaugeSegment["mark"]) =>
    m === "hatch" ? `url(#${hatchId})` : m === "deep" ? "var(--green-deep)" : `var(--mark-${m})`;
  const d = `M ${W / 2 + 4} ${R + W / 2 + 4} A ${R} ${R} 0 0 1 ${2 * R + W / 2 + 4} ${R + W / 2 + 4}`;

  return (
    <figure className="relative m-0 flex flex-col items-center overflow-x-clip">
      <div className="relative w-full max-w-[300px]">
        <svg viewBox={`0 0 ${2 * R + W + 8} ${R + W / 2 + 8 + W / 2}`} className="block w-full" role="img" aria-label={label}>
          <defs>
            <pattern id={hatchId} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="7" height="7" fill="transparent" />
              <line x1="0" y1="0" x2="0" y2="7" stroke="var(--hatch)" strokeWidth="5" />
            </pattern>
          </defs>
          {total === 0 ? (
            <path d={d} fill="none" stroke={`url(#${hatchId})`} strokeWidth={W} strokeLinecap="round" />
          ) : (
            arcs.map(({ s, share, dash, offset }) =>
              share > 0 ? (
                <path
                  key={s.label}
                  d={d}
                  pathLength={100}
                  fill="none"
                  stroke={color(s.mark)}
                  strokeWidth={W}
                  strokeLinecap="butt"
                  strokeDasharray={dash}
                  strokeDashoffset={offset}
                />
              ) : null
            )
          )}
          {shown.length > 0 && (
            <>
              <circle cx={W / 2 + 4} cy={R + W / 2 + 4} r={W / 2} fill={color(shown[0]!.s.mark)} />
              <circle cx={2 * R + W / 2 + 4} cy={R + W / 2 + 4} r={W / 2} fill={color(shown[shown.length - 1]!.s.mark)} />
            </>
          )}
        </svg>
        <div className="absolute inset-x-0 bottom-0 flex flex-col items-center" aria-hidden>
          <span className="display tnum text-[44px] leading-none">{center}</span>
        </div>
      </div>
      {/* Below the arc rather than inside it: a long caption ran over the arc's ends. */}
      {caption && <p className="mt-2 text-center text-[13px] text-soft" aria-hidden>{caption}</p>}
      <figcaption className="mt-4 flex flex-wrap justify-center gap-x-5 gap-y-2 text-[13px] text-muted">
        {segments.map((s) => (
          <span key={s.label} className="inline-flex items-center gap-2">
            <span
              aria-hidden
              className={cx("inline-block h-3 w-3 rounded-full", s.mark === "hatch" && "hatch border border-line")}
              style={s.mark === "hatch" ? undefined : { background: color(s.mark) }}
            />
            {s.label}
            <span className="tnum font-semibold text-ink">{num(s.value)}</span>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
