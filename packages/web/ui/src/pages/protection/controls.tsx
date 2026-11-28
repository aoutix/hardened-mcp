import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { PolicySettingPath, VerdictChange } from "../../api";
import {
  Button,
  Card,
  Icon,
  NumberInput,
  Pill,
  Select,
  Spinner,
  Toggle,
  VerdictPill,
  cx,
  type IconName,
} from "../../kit";
import { appliesLive, plainReason, useWriter } from "./writer";

/** The id of the section to highlight after a jump (`?focus=` / `?section=` / the nav). */
export const HighlightCtx = createContext<string | null>(null);

/** One titled card on the page, with the anchor the section nav jumps to. */
export function Section({
  id,
  title,
  intro,
  actions,
  children,
}: {
  id: string;
  title: string;
  intro?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const highlight = useContext(HighlightCtx) === id;
  return (
    <div
      id={id}
      className={cx(
        "scroll-mt-6 rounded-[var(--radius-card)] transition-shadow duration-300",
        highlight && "shadow-[0_0_0_3px_var(--focus)]",
      )}
    >
      <Card title={title} titleId={`${id}-title`} actions={actions}>
        {intro && (
          <p className="-mt-2 mb-5 max-w-3xl text-[14px] text-soft">{intro}</p>
        )}
        {children}
      </Card>
    </div>
  );
}

/**
 * A setting: what it is called, what it does, its YAML key, and its control.
 * `saving` shows the small indicator beside the key while a write is out.
 */
export function SettingRow({
  label,
  explain,
  yamlKey,
  saving,
  wide,
  children,
}: {
  label: string;
  explain: ReactNode;
  yamlKey: PolicySettingPath | string;
  saving?: boolean;
  /** Stack the control under the text even on wide screens (for big choice cards). */
  wide?: boolean;
  children: ReactNode;
}) {
  const { canWrite } = useWriter();
  const restart = canWrite && !appliesLive(yamlKey);
  return (
    <div
      className={cx(
        "grid gap-4 border-t border-faint py-5 first:border-t-0 first:pt-0 last:pb-0",
        !wide && "md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] md:gap-8",
      )}
    >
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold">{label}</h3>
        <div className="mt-1 max-w-xl text-[13.5px] text-soft">{explain}</div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <code className="mono text-[11.5px] text-soft">{yamlKey}</code>
          {restart && (
            <span className="inline-flex items-center gap-1 text-[12px] text-soft">
              <Icon name="refresh" size={12} strokeWidth={2} />
              Applies after a restart
            </span>
          )}
          {saving && (
            <span
              role="status"
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-muted"
            >
              <Spinner size={12} />
              Saving
            </span>
          )}
        </div>
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export interface ChoiceOption<T extends string> {
  value: T;
  title: string;
  body?: ReactNode;
  icon?: IconName;
}

/**
 * A choice drawn as selectable cards: a radio group whose choice is saved as
 * soon as it is made. Arrow keys move focus between cards and Enter or Space
 * chooses, so moving through the options never saves on its own.
 */
export function Choices<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  columns = 2,
  size = "md",
}: {
  label: string;
  value: T;
  options: ChoiceOption<T>[];
  onChange: (v: T) => void;
  disabled?: boolean;
  columns?: 2 | 3 | 4;
  size?: "md" | "sm";
}) {
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const d =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!d) return;
    e.preventDefault();
    const items = [
      ...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]"),
    ];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + d + items.length) % items.length]?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={move}
      className={cx(
        "grid gap-3",
        columns === 2 && "sm:grid-cols-2",
        columns === 3 && "md:grid-cols-3",
        columns === 4 && "sm:grid-cols-2 xl:grid-cols-4",
      )}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            disabled={disabled}
            onClick={() => !on && onChange(o.value)}
            className={cx(
              "group relative flex h-full flex-col items-start rounded-[18px] border-[1.5px] text-left transition-[border-color,background-color,transform] duration-150 ease-[var(--ease-out)]",
              size === "md" ? "p-5" : "px-4 py-3.5",
              on
                ? "border-[var(--primary)] bg-ok-tint"
                : "border-line bg-surface hover:border-[var(--soft)]",
              disabled ? "cursor-not-allowed" : "active:scale-[.99]",
              disabled && !on && "opacity-60",
            )}
          >
            <span className="flex w-full items-start gap-3">
              {o.icon && size === "md" && (
                <span
                  className={cx(
                    "grid h-10 w-10 shrink-0 place-items-center rounded-full",
                    on ? "bg-primary text-white" : "bg-sunken text-muted",
                  )}
                >
                  <Icon name={o.icon} size={20} />
                </span>
              )}
              <span
                className={cx(
                  "min-w-0 flex-1 font-semibold",
                  size === "md" ? "pt-2 text-[16px]" : "text-[14px]",
                )}
              >
                {o.title}
              </span>
              <span
                aria-hidden
                className={cx(
                  "mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border-[1.5px]",
                  on
                    ? "border-[var(--primary)] bg-primary text-white"
                    : "border-line",
                )}
              >
                {on && <Icon name="check" size={12} strokeWidth={3} />}
              </span>
            </span>
            {o.body && (
              <span
                className={cx(
                  "block text-[13px] text-muted",
                  size === "md" ? "mt-3" : "mt-1",
                )}
              >
                {o.body}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Save-on-choose for one setting: the value on screen is the one being saved until the write ends. */
export function useChoiceSetting<T>(path: PolicySettingPath, current: T) {
  const writer = useWriter();
  const [pending, setPending] = useState<T | null>(null);
  const choose = async (v: T) => {
    setPending(v);
    await writer.saveSetting(path, v);
    setPending(null);
  };
  return {
    value: pending ?? current,
    saving: pending !== null,
    choose,
    disabled: !writer.canWrite || pending !== null,
  };
}

/** A switch row: saves on flip. */
export function SwitchSetting({
  path,
  label,
  explain,
  checked,
  on,
  off,
}: {
  path: PolicySettingPath;
  label: string;
  explain: ReactNode;
  checked: boolean;
  /** What "on" means, shown beside the switch. */
  on: string;
  off: string;
}) {
  const s = useChoiceSetting(path, checked);
  return (
    <SettingRow
      label={label}
      explain={explain}
      yamlKey={path}
      saving={s.saving}
    >
      <div className="rounded-2xl bg-sunken px-4 py-3">
        <Toggle
          checked={s.value}
          onChange={(v) => void s.choose(v)}
          disabled={s.disabled}
          label={<span className="sr-only">{label}</span>}
          description={
            <span className="text-[13.5px] font-medium text-ink">
              {s.value ? on : off}
            </span>
          }
        />
      </div>
    </SettingRow>
  );
}

/**
 * A draft for a typed setting (a number, a list): edited freely, saved with
 * an explicit button. Re-synced whenever the saved value itself changes.
 */
export function useDraft<T>(path: PolicySettingPath, current: T) {
  const writer = useWriter();
  const [draft, setDraft] = useState<T>(current);
  const [saving, setSaving] = useState(false);
  const key = JSON.stringify(current);
  const last = useRef(key);
  useEffect(() => {
    if (last.current !== key) {
      last.current = key;
      setDraft(current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const dirty = JSON.stringify(draft) !== key;
  const save = async (value: T = draft) => {
    setSaving(true);
    await writer.saveSetting(path, value);
    setSaving(false);
  };
  return {
    draft,
    setDraft,
    dirty,
    saving,
    save,
    reset: () => setDraft(current),
    disabled: !writer.canWrite || saving,
  };
}

/** The Save / Undo pair under an edited value. */
export function SaveBar({
  dirty,
  saving,
  invalid,
  onSave,
  onReset,
}: {
  dirty: boolean;
  saving: boolean;
  invalid?: boolean;
  onSave: () => void;
  onReset: () => void;
}) {
  if (!dirty && !saving) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      <Button
        variant="primary"
        size="sm"
        icon="check"
        onClick={onSave}
        loading={saving}
        disabled={invalid}
      >
        Save setting
      </Button>
      <Button variant="ghost" size="sm" onClick={onReset} disabled={saving}>
        Undo edit
      </Button>
    </div>
  );
}

/** "Now: …" under a typed control, so the saved value stays visible while editing. */
export function Now({ children }: { children: ReactNode }) {
  return (
    <p className="mt-2 text-[12.5px] text-soft">Saved value: {children}</p>
  );
}

/** A positive whole-number setting, edited in a unit and saved in another (KB → bytes, s → ms). */
export function NumberSetting({
  path,
  label,
  explain,
  current,
  units,
  min = 1,
  max,
  show,
}: {
  path: PolicySettingPath;
  label: string;
  explain: ReactNode;
  /** Saved value, in the policy's own unit. */
  current: number;
  /** Units to type in, each with its size in the policy's unit. The first that divides `current` evenly is chosen. */
  units: { label: string; size: number }[];
  min?: number;
  max?: number;
  /** The saved value, formatted. */
  show: (n: number) => string;
}) {
  const d = useDraft(path, current);
  const pick = () =>
    [...units].reverse().find((u) => current % u.size === 0) ?? units[0]!;
  const [unit, setUnit] = useState(pick);
  const [text, setText] = useState<number | null>(current / unit.size);
  const key = `${current}`;
  const last = useRef(key);
  useEffect(() => {
    if (last.current !== key) {
      last.current = key;
      const u = pick();
      setUnit(u);
      setText(current / u.size);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const value = text === null ? null : Math.round(text * unit.size);
  const invalid =
    value === null ||
    !Number.isFinite(value) ||
    value < min ||
    (max !== undefined && value > max);
  const dirty = value !== current;
  const id = useId();
  return (
    <SettingRow
      label={label}
      explain={explain}
      yamlKey={path}
      saving={d.saving}
    >
      <div className="flex flex-wrap items-center gap-2">
        <NumberInput
          id={id}
          aria-label={label}
          value={text}
          onChange={setText}
          min={0}
          disabled={d.disabled}
          className="w-36"
        />
        {units.length > 1 ? (
          <Select
            aria-label={`${label} unit`}
            value={unit.label}
            onChange={(l) => {
              const u = units.find((x) => x.label === l)!;
              if (value !== null) setText(Number((value / u.size).toFixed(3)));
              setUnit(u);
            }}
            options={units.map((u) => ({ value: u.label, label: u.label }))}
            disabled={d.disabled}
            className="w-28"
          />
        ) : (
          <span className="text-[13.5px] text-soft">{units[0]!.label}</span>
        )}
      </div>
      {dirty && invalid && (
        <p role="alert" className="mt-2 text-[12.5px] font-medium text-bad">
          {max !== undefined
            ? `Use a whole number from ${show(min)} to ${show(max)}.`
            : `Use a number of at least ${show(min)}.`}
        </p>
      )}
      <Now>{show(current)}</Now>
      <SaveBar
        dirty={dirty}
        saving={d.saving}
        invalid={invalid}
        onSave={() => value !== null && void d.save(value)}
        onReset={() => {
          setUnit(pick());
          setText(current / pick().size);
        }}
      />
    </SettingRow>
  );
}

/* ------------------------------------------------------------- rule helpers */

/** The policy's glob (`*`, `?`, `{a,b}`), as core's glob.ts compiles it. */
export function globMatch(pattern: string, value: string): boolean {
  let out = "^";
  let depth = 0;
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else if (ch === "{") {
      out += "(?:";
      depth++;
    } else if (ch === "}" && depth > 0) {
      out += ")";
      depth--;
    } else if (ch === "," && depth > 0) out += "|";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(out + "$").test(value);
  } catch {
    return false;
  }
}

/** The tools whose outcome an edit moves, before and after. */
export function ChangeList({
  changes,
  reasons,
  live,
}: {
  changes: VerdictChange[];
  reasons: string[];
  live: boolean;
}) {
  return (
    <div className="space-y-3">
      {changes.length === 0 ? (
        <p className="rounded-2xl bg-sunken px-4 py-3 text-[13.5px] text-muted">
          {live
            ? "No tool's outcome changes. Tools the toolbox serves today are decided the same way as before."
            : "The toolbox is not reporting its tools right now, so the console cannot list which tools this affects."}
        </p>
      ) : (
        <ul
          className="divide-y divide-[var(--faint)] rounded-2xl border border-line"
          aria-label="What changes"
        >
          {changes.map((c) => (
            <li
              key={c.tool}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3"
            >
              <code className="mono min-w-0 flex-1 basis-40 text-[13px] break-all">
                {c.tool}
              </code>
              <span className="flex flex-wrap items-center gap-2">
                {c.before === c.after ? (
                  <>
                    <VerdictPill decision={c.after} />
                    <span className="text-[12.5px] text-soft">
                      with different input limits
                    </span>
                  </>
                ) : (
                  <>
                    <VerdictPill decision={c.before} />
                    <Icon
                      name="arrow-right"
                      size={16}
                      className="text-soft"
                      label="becomes"
                    />
                    <VerdictPill decision={c.after} />
                  </>
                )}
                {c.loosens && <Pill tone="bad">Lets more through</Pill>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {reasons.length > 0 && (
        <div className="rounded-2xl bg-bad-tint px-4 py-3 text-[13.5px]">
          <p className="font-semibold text-bad">This lets more through:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink">
            {reasons.map((r) => (
              <li key={r}>{plainReason(r)}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
