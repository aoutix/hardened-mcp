import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button, Icon, IconButton, TextInput, cx } from "../../kit";
import { lockedMarker, parseLocked } from "./words";

/**
 * Large radio cards: a choice that needs a sentence of explanation each
 * (Watch-only or Protecting), where a segmented control would hide the why.
 */
export function ChoiceCards<T extends string>({
  value,
  onChange,
  options,
  label,
  columns = 2
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; title: string; body: ReactNode; badge?: ReactNode; disabled?: boolean }[];
  label: string;
  columns?: 2 | 3;
}) {
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const enabled = options.filter((o) => !o.disabled);
    const i = enabled.findIndex((o) => o.value === value);
    const next = enabled[(i + d + enabled.length) % enabled.length];
    if (!next) return;
    onChange(next.value);
    (e.currentTarget.querySelector(`[data-value="${CSS.escape(next.value)}"]`) as HTMLElement | null)?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={move}
      className={cx("grid gap-3", columns === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2")}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            data-value={o.value}
            tabIndex={on ? 0 : -1}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cx(
              "flex min-w-0 flex-col items-start gap-1.5 rounded-[18px] border-[1.5px] p-4 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              on ? "border-primary bg-ok-tint" : "border-line hover:border-[var(--soft)]"
            )}
          >
            <span className="flex w-full items-center gap-2">
              <span
                aria-hidden
                className={cx(
                  "grid h-5 w-5 shrink-0 place-items-center rounded-full border-[1.5px]",
                  on ? "border-primary bg-primary text-white" : "border-[var(--soft)]"
                )}
              >
                {on && <Icon name="check" size={12} strokeWidth={3} />}
              </span>
              <span className="text-[15px] font-semibold">{o.title}</span>
              {o.badge && <span className="ml-auto">{o.badge}</span>}
            </span>
            <span className="text-[13px] text-soft">{o.body}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Name and value pairs (environment values, headers, renames).
 *
 * `secret` is the marker the server sends instead of a stored value. Such a
 * value shows as an empty box saying it is kept secret; the marker goes back
 * unchanged unless the person types a new value, which is how the server
 * knows to keep what it has.
 */
export function PairsEditor({
  value,
  onChange,
  keyLabel,
  valueLabel,
  addLabel,
  secret,
  valueType = "text",
  keyPlaceholder,
  valuePlaceholder
}: {
  value: [string, string][];
  onChange: (v: [string, string][]) => void;
  keyLabel: string;
  valueLabel: string;
  /** Verb plus object, e.g. "Add a value". */
  addLabel: string;
  secret?: string;
  valueType?: "text" | "password";
  keyPlaceholder?: string;
  valuePlaceholder?: string;
}) {
  // Each input its own id: inside a labelled field they would otherwise all take the field's one.
  const base = useId();
  const set = (i: number, at: 0 | 1, v: string) => onChange(value.map((p, j) => (j === i ? (at === 0 ? [v, p[1]] : [p[0], v]) : p)));
  return (
    <div className="flex flex-col gap-2">
      {value.map(([k, v], i) => {
        const locked = parseLocked(v);
        if (locked)
          return (
            <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2 max-sm:grid-cols-[1fr_auto]">
              <TextInput id={`${base}-k${i}`} value={k} onChange={(x) => set(i, 0, x)} aria-label={`${keyLabel} ${i + 1}`} mono />
              <span className="flex min-h-[44px] items-center gap-2 rounded-[14px] bg-sunken/60 px-3 text-[13px] max-sm:order-3 max-sm:col-span-2">
                <Icon name="lock" size={15} className="shrink-0 text-ok" />
                <span className="min-w-0 flex-1 truncate">
                  Locked key: <code className="mono">{locked.secret}</code>
                  {locked.prefix && <span className="text-soft"> (after “{locked.prefix.trim()}”)</span>}
                </span>
                <Button size="sm" variant="ghost" onClick={() => set(i, 1, "")}>
                  Replace
                </Button>
              </span>
              <IconButton icon="trash" label={`Remove ${k || `row ${i + 1}`}`} size={36} onClick={() => onChange(value.filter((_, j) => j !== i))} />
            </div>
          );
        const kept = secret !== undefined && v === secret;
        return (
          <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2 max-sm:grid-cols-[1fr_auto]">
            <TextInput id={`${base}-k${i}`} value={k} onChange={(x) => set(i, 0, x)} aria-label={`${keyLabel} ${i + 1}`} placeholder={keyPlaceholder} mono />
            <span className="max-sm:order-3 max-sm:col-span-2">
              <TextInput
                id={`${base}-v${i}`}
                value={kept ? "" : v}
                onChange={(x) => set(i, 1, x === "" && kept ? secret! : x)}
                aria-label={`${valueLabel} ${i + 1}`}
                placeholder={kept ? "Kept secret. Type to replace it" : valuePlaceholder}
                type={valueType}
                mono
              />
            </span>
            <IconButton icon="trash" label={`Remove ${k || `row ${i + 1}`}`} size={36} onClick={() => onChange(value.filter((_, j) => j !== i))} />
          </div>
        );
      })}
      <div>
        <Button size="sm" variant="ghost" icon="plus" onClick={() => onChange([...value, ["", ""]])}>
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

/** A closed-by-default section for the options most people never need. */
export function More({ title, children, defaultOpen = false }: { title: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-[18px] border border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-[14.5px] font-semibold"
      >
        {title}
        <Icon name="chevron" size={18} className={cx("transition-transform", open && "rotate-180")} />
      </button>
      {open && <div className="flex flex-col gap-5 border-t border-faint px-4 pt-4 pb-5">{children}</div>}
    </div>
  );
}

/** A small heading inside a drawer or step. */
export function SubHead({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="mb-3">
      <h3 className="text-[16px] font-semibold">{children}</h3>
      {sub && <p className="mt-0.5 text-[13px] text-soft">{sub}</p>}
    </div>
  );
}

/** A file path or identifier shown as secondary information. */
export function Path({ children }: { children: ReactNode }) {
  return <code className="mono text-[12px] break-all text-soft">{children}</code>;
}

/** Copies text, with a moment of "Copied" feedback. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      icon={done ? "check" : "copy"}
      onClick={() =>
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          () => undefined
        )
      }
    >
      {done ? "Copied" : label}
    </Button>
  );
}

/** A locked-key reference has no value to show; it round-trips as a marker the editor draws as "Locked key: <name>". */
export const toPairs = (r: Record<string, string | { secret: string; prefix?: string }> | undefined): [string, string][] =>
  Object.entries(r ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : lockedMarker(v)]);
export const fromPairs = (p: [string, string][]): Record<string, string | { secret: string; prefix?: string }> =>
  Object.fromEntries(p.filter(([k]) => k.trim() !== "").map(([k, v]) => [k.trim(), parseLocked(v) ?? v]));
