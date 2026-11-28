import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconButton } from "./Button";
import { cx } from "./util";

/** Monospace block for identifiers, YAML and JSON; optional copy button. */
export function CodeBlock({
  children,
  copy,
  maxHeight = 360,
  label
}: {
  children: string;
  /** Show a copy-to-clipboard button. */
  copy?: boolean;
  maxHeight?: number;
  /** Accessible name for the region. */
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre
        tabIndex={0}
        aria-label={label}
        className="scrollbar-thin m-0 overflow-auto rounded-2xl bg-sunken p-4 font-mono text-[12.5px] leading-relaxed text-ink"
        style={{ maxHeight }}
      >
        {children}
      </pre>
      {copy && (
        <IconButton
          icon={copied ? "check" : "copy"}
          label={copied ? "Copied" : "Copy to clipboard"}
          size={32}
          variant="soft"
          className="absolute top-2 right-2"
          onClick={() => {
            navigator.clipboard?.writeText(children).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              },
              () => undefined
            );
          }}
        />
      )}
    </div>
  );
}

/**
 * A plain-text YAML editor: a monospace textarea with a line-number gutter
 * that scrolls with it. No editor library, by design; validation is the
 * server's (pass its message as `error`).
 */
export function YamlEditor({
  value,
  onChange,
  label,
  rows = 18,
  lineNumbers = true,
  readOnly,
  error
}: {
  value: string;
  onChange: (v: string) => void;
  /** Accessible name. */
  label: string;
  rows?: number;
  lineNumbers?: boolean;
  readOnly?: boolean;
  error?: string | null;
}) {
  const gutter = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => value.split("\n").length, [value]);
  return (
    <div>
      <div
        className={cx(
          "flex overflow-hidden rounded-2xl border-[1.5px] bg-sunken focus-within:border-[var(--focus)] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--focus)] focus-within:outline",
          error ? "border-bad" : "border-line"
        )}
      >
        {lineNumbers && (
          <div
            ref={gutter}
            aria-hidden
            className="tnum shrink-0 overflow-hidden border-r border-line py-3 pr-2 pl-3 text-right font-mono text-[12.5px] leading-[1.6] text-soft select-none"
            style={{ height: `calc(${rows} * 1.6 * 12.5px + 24px)` }}
          >
            {Array.from({ length: lines }, (_, i) => (
              <div key={i}>{i + 1}</div>
            ))}
          </div>
        )}
        <textarea
          aria-label={label}
          aria-invalid={!!error || undefined}
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => {
            if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onKeyDown={(e) => {
            // Tab inserts two spaces (YAML has no tabs); Esc then Tab still leaves.
            if (e.key === "Tab" && !e.shiftKey && !readOnly && !e.currentTarget.dataset["escaped"]) {
              e.preventDefault();
              const t = e.currentTarget;
              const { selectionStart: s, selectionEnd: end } = t;
              onChange(value.slice(0, s) + "  " + value.slice(end));
              requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
            }
            if (e.key === "Escape") e.currentTarget.dataset["escaped"] = "1";
            else if (e.key !== "Tab") delete e.currentTarget.dataset["escaped"];
          }}
          className="scrollbar-thin min-w-0 flex-1 resize-none bg-transparent px-3 py-3 font-mono text-[12.5px] leading-[1.6] text-ink outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]"
          style={{ height: `calc(${rows} * 1.6 * 12.5px + 24px)` }}
        />
      </div>
      {error && (
        <p role="alert" className="mt-2 font-mono text-[12.5px] whitespace-pre-wrap text-bad">
          {error}
        </p>
      )}
    </div>
  );
}

export type DiffLine = { kind: "same" | "add" | "del"; text: string; a?: number; b?: number };

/**
 * A line diff by longest common subsequence. Quadratic, which is fine for
 * config files (a few hundred lines); past ~4M cells it falls back to
 * "everything removed, everything added" rather than freezing the tab.
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return [...a.map((text, i) => ({ kind: "del" as const, text, a: i + 1 })), ...b.map((text, j) => ({ kind: "add" as const, text, b: j + 1 }))];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push({ kind: "same", text: a[i]!, a: ++i, b: ++j });
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ kind: "del", text: a[i]!, a: ++i });
    else out.push({ kind: "add", text: b[j]!, b: ++j });
  }
  while (i < n) out.push({ kind: "del", text: a[i]!, a: ++i });
  while (j < m) out.push({ kind: "add", text: b[j]!, b: ++j });
  return out;
}

/**
 * Before/after as a unified line diff. Unchanged runs longer than
 * `context * 2` collapse to a "N unchanged lines" marker.
 */
export function DiffView({
  before,
  after,
  context = 3,
  label = "Changes"
}: {
  before: string;
  after: string;
  context?: number;
  label?: string;
}) {
  const rows = useMemo(() => collapse(diffLines(before, after), context), [before, after, context]);
  const changed = rows.some((r) => "kind" in r && r.kind !== "same");
  if (!changed) return <p className="rounded-2xl bg-sunken p-4 text-[13.5px] text-soft">No changes.</p>;
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className="scrollbar-thin max-h-[420px] overflow-auto rounded-2xl border border-line bg-sunken py-2 font-mono text-[12.5px] leading-[1.6]"
    >
      {rows.map((r, k) =>
        "skip" in r ? (
          <div key={k} className="px-4 py-1 font-sans text-[12px] text-soft">
            {r.skip} unchanged {r.skip === 1 ? "line" : "lines"}
          </div>
        ) : (
          <div
            key={k}
            className={cx(
              "flex min-w-max",
              r.kind === "add" && "bg-ok-tint text-ink",
              r.kind === "del" && "bg-bad-tint text-ink"
            )}
          >
            <span className="tnum w-10 shrink-0 pr-2 text-right text-soft select-none">{r.a ?? ""}</span>
            <span className="tnum w-10 shrink-0 pr-2 text-right text-soft select-none">{r.b ?? ""}</span>
            <span
              className={cx("w-5 shrink-0 text-center font-bold select-none", r.kind === "add" ? "text-ok" : r.kind === "del" ? "text-bad" : "text-soft")}
              aria-label={r.kind === "add" ? "added" : r.kind === "del" ? "removed" : undefined}
            >
              {r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}
            </span>
            <span className="pr-4 whitespace-pre">{r.text || " "}</span>
          </div>
        )
      )}
    </div>
  );
}

function collapse(lines: DiffLine[], ctx: number): (DiffLine | { skip: number })[] {
  const out: (DiffLine | { skip: number })[] = [];
  let run: DiffLine[] = [];
  const flush = (atStart: boolean, atEnd: boolean) => {
    const head = atStart ? 0 : ctx;
    const tail = atEnd ? 0 : ctx;
    if (run.length > head + tail + 1) {
      out.push(...run.slice(0, head), { skip: run.length - head - tail }, ...run.slice(run.length - tail));
    } else out.push(...run);
    run = [];
  };
  let seenChange = false;
  for (const l of lines) {
    if (l.kind === "same") run.push(l);
    else {
      flush(!seenChange, false);
      seenChange = true;
      out.push(l);
    }
  }
  flush(!seenChange, true);
  return out;
}

/**
 * A scrolling monospace log. Follows new lines while the reader is at the
 * bottom; scrolling up pauses following until they scroll back down.
 */
export function LogView({ lines, height = 320, label = "Log", empty = "Nothing logged yet." }: { lines: string[]; height?: number; label?: string; empty?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines, follow]);
  return (
    <div className="relative">
      <div
        ref={box}
        role="log"
        aria-label={label}
        aria-live="off"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
        className="scrollbar-thin overflow-auto rounded-2xl bg-[#1c1916] p-4 font-mono text-[12.5px] leading-[1.6] text-[#e1dad7]"
        style={{ height }}
      >
        {lines.length === 0 ? (
          <p className="font-sans text-[#a39c97]">{empty}</p>
        ) : (
          lines.map((l, i) => (
            <div key={i} className="whitespace-pre-wrap break-all">
              {l}
            </div>
          ))
        )}
      </div>
      {!follow && (
        <button
          type="button"
          onClick={() => setFollow(true)}
          className="absolute right-3 bottom-3 rounded-full bg-[#faf8f7] px-3 py-1 text-[12px] font-semibold text-[#2b2622] shadow"
        >
          Jump to newest
        </button>
      )}
    </div>
  );
}
