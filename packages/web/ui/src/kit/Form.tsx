import { createContext, useContext, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { parseDuration, duration as fmtDuration } from "./format";
import { Icon } from "./Icon";
import { cx } from "./util";

/*
 * Field wiring: `<Field label help error>` provides an id and describedby to
 * the single control inside it through context, so a page writes
 *   <Field label="Reason"><TextInput value={v} onChange={setV} /></Field>
 * and gets a visible label, help and error that a screen reader also hears.
 */
interface FieldWiring {
  id: string;
  describedBy?: string;
  invalid: boolean;
}
const FieldCtx = createContext<FieldWiring | null>(null);

function useWiring(id?: string): FieldWiring {
  const ctx = useContext(FieldCtx);
  const auto = useId();
  // An explicit id wins, so several inputs in one field (a list of pairs) never share one.
  if (ctx) return id ? { ...ctx, id } : ctx;
  return { id: id ?? auto, invalid: false };
}

/** A labelled form row: visible label, optional help line, optional error. */
export function Field({
  label,
  help,
  error,
  optional,
  technical,
  children,
  className
}: {
  label: ReactNode;
  help?: ReactNode;
  error?: string | null;
  optional?: boolean;
  /** The YAML key or flag, shown small and in mono. */
  technical?: string;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const errId = `${id}-err`;
  const describedBy = [help && helpId, error && errId].filter(Boolean).join(" ") || undefined;
  return (
    <FieldCtx.Provider value={{ id, describedBy, invalid: !!error }}>
      <div className={cx("flex flex-col gap-1.5", className)}>
        {/* The technical name sits beside the label, not in it, so a screen reader hears "Name", not "Name name". */}
        <span className="flex flex-wrap items-baseline gap-x-2">
          <label htmlFor={id} className="text-[13px] font-semibold text-ink">
            {label}
            {optional && <span className="ml-2 font-normal text-soft">optional</span>}
          </label>
          {technical && (
            <code aria-hidden className="mono text-[11.5px] font-normal text-soft">
              {technical}
            </code>
          )}
        </span>
        {children}
        {help && !error && (
          <p id={helpId} className="text-[12.5px] text-soft">
            {help}
          </p>
        )}
        {error && (
          <p id={errId} role="alert" className="flex items-center gap-1.5 text-[12.5px] font-medium text-bad">
            <Icon name="warning" size={14} strokeWidth={2} />
            {error}
          </p>
        )}
      </div>
    </FieldCtx.Provider>
  );
}

type InputBase = {
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Needed only outside a <Field>. */
  "aria-label"?: string;
  className?: string;
  mono?: boolean;
};

/** A single-line text input. */
export function TextInput({
  value,
  onChange,
  type = "text",
  autoFocus,
  onEnter,
  ...p
}: InputBase & {
  value: string;
  onChange: (v: string) => void;
  type?: "text" | "search" | "url" | "password" | "datetime-local";
  autoFocus?: boolean;
  onEnter?: () => void;
}) {
  const w = useWiring(p.id);
  return (
    <input
      id={w.id}
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onEnter ? (e) => e.key === "Enter" && onEnter() : undefined}
      placeholder={p.placeholder}
      disabled={p.disabled}
      aria-label={p["aria-label"]}
      aria-describedby={w.describedBy}
      aria-invalid={w.invalid || undefined}
      autoFocus={autoFocus}
      className={cx("field", p.mono && "font-mono text-[13px]", p.className)}
    />
  );
}

/** A multi-line text input. */
export function TextArea({ value, onChange, rows = 3, ...p }: InputBase & { value: string; onChange: (v: string) => void; rows?: number }) {
  const w = useWiring(p.id);
  return (
    <textarea
      id={w.id}
      value={value}
      rows={rows}
      onChange={(e) => onChange(e.target.value)}
      placeholder={p.placeholder}
      disabled={p.disabled}
      aria-label={p["aria-label"]}
      aria-describedby={w.describedBy}
      aria-invalid={w.invalid || undefined}
      className={cx("field resize-y", p.mono && "font-mono text-[13px]", p.className)}
    />
  );
}

/** A number input; empty text becomes `null`. Shows a unit suffix if given. */
export function NumberInput({
  value,
  onChange,
  min,
  max,
  step,
  unit,
  ...p
}: InputBase & {
  value: number | null;
  onChange: (v: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}) {
  const w = useWiring(p.id);
  return (
    <span className={cx("relative flex items-center", p.className)}>
      <input
        id={w.id}
        type="number"
        inputMode="decimal"
        value={value ?? ""}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        placeholder={p.placeholder}
        disabled={p.disabled}
        aria-label={p["aria-label"]}
        aria-describedby={w.describedBy}
        aria-invalid={w.invalid || undefined}
        className={cx("field tnum", unit && "pr-14")}
      />
      {unit && <span className="pointer-events-none absolute right-3 text-[13px] text-soft">{unit}</span>}
    </span>
  );
}

export interface Option<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/** A native select, styled. */
export function Select<T extends string>({
  value,
  onChange,
  options,
  ...p
}: InputBase & { value: T; onChange: (v: T) => void; options: Option<T>[] }) {
  const w = useWiring(p.id);
  return (
    <span className={cx("relative flex items-center", p.className)}>
      <select
        id={w.id}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        disabled={p.disabled}
        aria-label={p["aria-label"]}
        aria-describedby={w.describedBy}
        aria-invalid={w.invalid || undefined}
        className="field appearance-none pr-9"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
      <Icon name="chevron" size={16} className="pointer-events-none absolute right-3 text-soft" />
    </span>
  );
}

/** A segmented control (a radio group drawn as joined pills). */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  size = "md"
}: {
  value: T;
  onChange: (v: T) => void;
  options: Option<T>[];
  /** Accessible name of the group. */
  label: string;
  size?: "sm" | "md";
}) {
  const move = (e: KeyboardEvent) => {
    const enabled = options.filter((o) => !o.disabled);
    const i = enabled.findIndex((o) => o.value === value);
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = enabled[(i + d + enabled.length) % enabled.length];
    if (next) {
      onChange(next.value);
      (e.currentTarget.querySelector(`[data-value="${CSS.escape(next.value)}"]`) as HTMLElement | null)?.focus();
    }
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={move} className="inline-flex max-w-full flex-wrap gap-1 rounded-full bg-sunken p-1">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            data-value={o.value}
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cx(
              "rounded-full font-semibold transition-colors disabled:opacity-40",
              size === "sm" ? "h-7 px-3 text-[12.5px]" : "h-8 px-4 text-[13.5px]",
              on ? "bg-surface text-ink shadow-[var(--shadow-sm)]" : "text-soft hover:text-ink"
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** An on/off switch with a visible label. */
export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="min-w-0">
        <label htmlFor={id} className="block text-[14px] font-medium">
          {label}
        </label>
        {description && <span className="mt-0.5 block text-[12.5px] text-soft">{description}</span>}
      </span>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx(
          "relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition-colors duration-150 disabled:opacity-50",
          checked ? "bg-primary" : "bg-[var(--line)]"
        )}
      >
        <span
          aria-hidden
          className={cx(
            "absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform duration-150 ease-[var(--ease-out)]",
            checked && "translate-x-5"
          )}
        />
      </button>
    </div>
  );
}

/** A checkbox with its label beside it. */
export function Checkbox({
  checked,
  onChange,
  label,
  description,
  disabled
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={cx("flex cursor-pointer items-start gap-3 text-[14px]", disabled && "cursor-not-allowed opacity-60")}>
      <span className="relative mt-0.5 grid h-5 w-5 shrink-0 place-items-center">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="peer absolute inset-0 m-0 cursor-[inherit] appearance-none rounded-md border-[1.5px] border-[var(--soft)] bg-raised checked:border-primary checked:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]"
        />
        <Icon name="check" size={14} strokeWidth={3} className="pointer-events-none relative text-white opacity-0 peer-checked:opacity-100" />
      </span>
      <span className="min-w-0">
        <span className="font-medium">{label}</span>
        {description && <span className="mt-0.5 block text-[12.5px] text-soft">{description}</span>}
      </span>
    </label>
  );
}

/**
 * A list of short strings (allowed hosts, origins) edited as chips. Enter or
 * comma adds; Backspace on an empty box removes the last. `validate` returns
 * an error message to refuse a value.
 */
export function TagInput({
  value,
  onChange,
  placeholder = "Type and press Enter",
  validate,
  mono = true,
  ...p
}: {
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  validate?: (item: string) => string | null;
  mono?: boolean;
  id?: string;
  "aria-label"?: string;
  disabled?: boolean;
}) {
  const w = useWiring(p.id);
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const add = () => {
    const item = draft.trim();
    if (!item) return;
    if (value.includes(item)) return setDraft("");
    const problem = validate?.(item) ?? null;
    if (problem) return setErr(problem);
    onChange([...value, item]);
    setDraft("");
    setErr(null);
  };
  return (
    <div>
      <div
        className={cx(
          "field flex min-h-[44px] flex-wrap items-center gap-1.5 py-1.5 focus-within:border-[var(--focus)]",
          p.disabled && "opacity-60"
        )}
      >
        {value.map((item) => (
          <span key={item} className={cx("inline-flex items-center gap-1 rounded-full bg-sunken py-0.5 pr-1 pl-2.5 text-[12.5px]", mono && "font-mono")}>
            {item}
            <button
              type="button"
              disabled={p.disabled}
              onClick={() => onChange(value.filter((v) => v !== item))}
              aria-label={`Remove ${item}`}
              className="grid h-5 w-5 place-items-center rounded-full text-soft hover:bg-faint hover:text-ink"
            >
              <Icon name="x" size={12} strokeWidth={2.4} />
            </button>
          </span>
        ))}
        <input
          id={w.id}
          value={draft}
          disabled={p.disabled}
          onChange={(e) => {
            setDraft(e.target.value);
            setErr(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add();
            } else if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={add}
          placeholder={value.length ? "" : placeholder}
          aria-label={p["aria-label"]}
          aria-describedby={w.describedBy}
          aria-invalid={!!err || w.invalid || undefined}
          className={cx("min-w-[8rem] flex-1 bg-transparent py-1 text-[14px] outline-none placeholder:text-soft", mono && "font-mono text-[13px]")}
        />
      </div>
      {err && (
        <p role="alert" className="mt-1 text-[12.5px] font-medium text-bad">
          {err}
        </p>
      )}
    </div>
  );
}

const PRESETS = [
  { label: "10 min", seconds: 600 },
  { label: "1 hour", seconds: 3600 },
  { label: "8 hours", seconds: 28_800 },
  { label: "2 days", seconds: 172_800 }
];

/**
 * Pick how long something lasts: 10 min / 1 h / 8 h / 2 days, or a custom
 * value typed as "45m", "3h", "5d". `max` (seconds) refuses anything longer.
 */
export function DurationPicker({
  value,
  onChange,
  label = "How long",
  max
}: {
  /** Seconds, or null when the custom box holds something unreadable. */
  value: number | null;
  onChange: (seconds: number | null) => void;
  label?: string;
  max?: number;
}) {
  const preset = PRESETS.find((p) => p.seconds === value);
  const [custom, setCustom] = useState(!preset && value !== null);
  const [text, setText] = useState(value !== null && !preset ? fmtShort(value) : "");
  const tooLong = max !== undefined && value !== null && value > max;
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => {
          const on = !custom && value === p.seconds;
          return (
            <button
              key={p.label}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={max !== undefined && p.seconds > max}
              onClick={() => {
                setCustom(false);
                onChange(p.seconds);
              }}
              className={cx(
                "h-8 rounded-full border-[1.5px] px-3.5 text-[13px] font-semibold transition-colors disabled:opacity-40",
                on ? "border-primary bg-primary text-white" : "border-line text-muted hover:border-[var(--soft)] hover:text-ink"
              )}
            >
              {p.label}
            </button>
          );
        })}
        <button
          type="button"
          role="radio"
          aria-checked={custom}
          onClick={() => {
            setCustom(true);
            onChange(parseDuration(text));
          }}
          className={cx(
            "h-8 rounded-full border-[1.5px] px-3.5 text-[13px] font-semibold transition-colors",
            custom ? "border-primary bg-primary text-white" : "border-line text-muted hover:border-[var(--soft)] hover:text-ink"
          )}
        >
          Custom
        </button>
      </div>
      {custom && (
        <div className="flex items-center gap-3">
          <label htmlFor={id} className="sr-only">
            Custom duration
          </label>
          <input
            id={id}
            autoFocus
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              onChange(parseDuration(e.target.value));
            }}
            placeholder="e.g. 45m, 3h, 5d"
            aria-invalid={(text !== "" && value === null) || tooLong || undefined}
            className="field max-w-[10rem] font-mono text-[13px]"
          />
          <span className="text-[12.5px] text-soft">
            {value !== null ? fmtDuration(value) : text ? "Use a number and m, h or d" : ""}
          </span>
        </div>
      )}
      {tooLong && (
        <p role="alert" className="text-[12.5px] font-medium text-bad">
          The longest allowed is {fmtDuration(max!)}.
        </p>
      )}
    </div>
  );
}

function fmtShort(s: number): string {
  return s % 86_400 === 0 ? `${s / 86_400}d` : s % 3600 === 0 ? `${s / 3600}h` : `${Math.round(s / 60)}m`;
}
