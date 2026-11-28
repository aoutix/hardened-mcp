import type { BarDatum } from "../../kit";
import type { Metrics, MetricsWindow } from "../../api";

export type HomeWindow = Exclude<MetricsWindow, "all">;

export const WINDOWS: { value: HomeWindow; label: string; phrase: string; ms: number }[] = [
  { value: "1h", label: "1h", phrase: "in the last hour", ms: 3_600_000 },
  { value: "24h", label: "24h", phrase: "in the last 24 hours", ms: 86_400_000 },
  { value: "7d", label: "7d", phrase: "in the last 7 days", ms: 7 * 86_400_000 },
  { value: "30d", label: "30d", phrase: "in the last 30 days", ms: 30 * 86_400_000 }
];

export const isHomeWindow = (v: string | null): v is HomeWindow => WINDOWS.some((w) => w.value === v);

/**
 * The server's buckets regrouped into a dozen-or-so bars a person can read.
 *
 * The server sends only non-empty buckets, at 2 min / 1 h / 6 h / 1 day for
 * the four windows: thirty slivers are noise at card width. Bars are aligned
 * to the clock (hours) or to local midnight (days), run from the one holding
 * the window's start to the one holding now, and every server bucket lands in
 * exactly one bar by its midpoint, so the bars add up to the stat cards.
 */
export function bars(m: Metrics, window: HomeWindow, now = Date.now()): BarDatum[] {
  const spec = WINDOWS.find((w) => w.value === window)!;
  const start = now - spec.ms;
  const ranges: { from: number; to: number }[] = [];

  if (window === "1h" || window === "24h") {
    const step = window === "1h" ? 10 * 60_000 : 3 * 3_600_000;
    // Local hours, so a three-hour bar reads 12:00 to 15:00 rather than an odd UTC offset.
    const offset = new Date(now).getTimezoneOffset() * 60_000;
    for (let t = Math.floor((start - offset) / step) * step + offset; t <= now; t += step) ranges.push({ from: t, to: t + step });
  } else {
    const days = window === "7d" ? 1 : 3;
    const d = new Date(start);
    d.setHours(0, 0, 0, 0);
    while (d.getTime() <= now) {
      const from = d.getTime();
      d.setDate(d.getDate() + days);
      ranges.push({ from, to: d.getTime() });
    }
  }

  const out = ranges.map((r) => ({ ...r, allow: 0, approve: 0, deny: 0 }));
  for (const b of m.buckets) {
    const mid = b.at + m.bucketMs / 2;
    const bar = out.find((r) => mid >= r.from && mid < r.to) ?? (mid < out[0]!.from ? out[0] : out[out.length - 1]);
    if (!bar) continue;
    bar.allow += b.allow;
    bar.approve += b.approve;
    bar.deny += b.deny;
  }

  return out.map((r) => ({
    label: label(r.from, window),
    title: title(r.from, r.to, window),
    allow: r.allow,
    approve: r.approve,
    deny: r.deny
  }));
}

function label(t: number, window: HomeWindow): string {
  const d = new Date(t);
  // 24-hour "14:00": a 12-hour "02:00 PM" does not fit under a bar.
  if (window === "1h" || window === "24h") return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (window === "7d") return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function title(from: number, to: number, window: HomeWindow): string {
  const a = new Date(from);
  const b = new Date(to);
  if (window === "1h" || window === "24h") {
    const t = (d: Date) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return `${a.toLocaleDateString(undefined, { weekday: "short" })} ${t(a)} to ${t(b)}`;
  }
  if (window === "7d") return a.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
  const last = new Date(to - 1);
  return `${a.toLocaleDateString(undefined, { day: "numeric", month: "short" })} to ${last.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
}
