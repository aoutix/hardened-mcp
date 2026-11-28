/**
 * Plain formatting for times, durations, counts and sizes.
 *
 * Timestamps from the API arrive as epoch milliseconds (approvals, grants) or
 * ISO strings (audit records); every function here takes either.
 */

type When = number | string | Date;

const toMs = (t: When): number => (t instanceof Date ? t.getTime() : typeof t === "string" ? Date.parse(t) : t);

/** "just now", "5 min ago", "in 2 h", "3 days ago". */
export function relativeTime(t: When, now = Date.now()): string {
  const delta = toMs(t) - now;
  const abs = Math.abs(delta);
  // Exactly now (a pre-approval made this second) is "just now", not "in a moment" (UT5).
  if (abs < 45_000) return delta > 0 ? "in a moment" : "just now";
  const [value, unit] =
    abs < 3_600_000
      ? [Math.round(abs / 60_000), "min"]
      : abs < 86_400_000
        ? [Math.round(abs / 3_600_000), "h"]
        : [Math.round(abs / 86_400_000), Math.round(abs / 86_400_000) === 1 ? "day" : "days"];
  return delta >= 0 ? `in ${value} ${unit}` : `${value} ${unit} ago`;
}

/** A full local date and time, for titles and drawers. */
export function dateTime(t: When): string {
  return new Date(toMs(t)).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

/** Short time of day, "14:05". */
export function clock(t: When): string {
  return new Date(toMs(t)).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Seconds as "45 s", "10 min", "1 h 30 min", "2 days". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.round(s / 86_400);
  return `${d} ${d === 1 ? "day" : "days"}`;
}

/** Milliseconds as "320 ms" or "1.4 s". */
export function ms(n: number): string {
  return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} s`;
}

/** A count with grouping, "12,480"; compact above a million. */
export function num(n: number): string {
  return Math.abs(n) >= 1_000_000
    ? new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n)
    : new Intl.NumberFormat().format(n);
}

/** "1 tool", "3 tools". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${num(n)} ${n === 1 ? one : many}`;
}

/** Bytes as "512 B", "14 KB", "2.1 MB". */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Parse "10m", "1h", "8h", "2d", "90s" into seconds; null when unreadable. */
export function parseDuration(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)\s*$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  return Math.round(n * (unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86_400));
}
