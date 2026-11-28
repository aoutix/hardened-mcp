import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { intercept } from "../router";
import { Icon, type IconName } from "./Icon";
import { cx } from "./util";

export interface Column<T> {
  /** Stable key. */
  key: string;
  /** Header text; also the label on a stacked mobile row. */
  header: string;
  /** Cell content. */
  cell: (row: T) => ReactNode;
  align?: "left" | "right";
  /** Tailwind width class, e.g. "w-40". */
  width?: string;
  /** Hide on the stacked mobile layout. */
  hideOnMobile?: boolean;
}

/**
 * A simple data table. Below 640px each row becomes a stacked card with the
 * header as a label, so nothing scrolls sideways on a phone.
 */
export function Table<T>({
  columns,
  rows,
  rowKey,
  onRowClick,
  caption,
  empty,
  selectedKey
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Makes rows clickable (and focusable, Enter opens). */
  onRowClick?: (row: T) => void;
  /** Visually hidden caption naming the table. */
  caption?: string;
  /** Shown instead of the table when there are no rows. */
  empty?: ReactNode;
  selectedKey?: string | null;
}) {
  if (rows.length === 0 && empty) return <>{empty}</>;
  const onKey = (row: T) => (e: KeyboardEvent) => {
    if (onRowClick && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      onRowClick(row);
    }
  };
  return (
    <table className="w-full border-separate border-spacing-0 text-[14px]">
      {caption && <caption className="sr-only">{caption}</caption>}
      <thead className="max-sm:hidden">
        <tr>
          {columns.map((c) => (
            <th
              key={c.key}
              scope="col"
              className={cx(
                "border-b border-line px-3 pb-2.5 text-[12px] font-semibold tracking-wide text-soft uppercase first:pl-0 last:pr-0",
                c.align === "right" ? "text-right" : "text-left",
                c.width
              )}
            >
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const k = rowKey(row);
          return (
            <tr
              key={k}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              onKeyDown={onKey(row)}
              tabIndex={onRowClick ? 0 : undefined}
              aria-selected={selectedKey !== undefined ? selectedKey === k : undefined}
              className={cx(
                "group max-sm:mb-3 max-sm:block max-sm:rounded-2xl max-sm:border max-sm:border-line max-sm:p-3",
                onRowClick && "cursor-pointer",
                selectedKey === k && "bg-faint"
              )}
            >
              {columns.map((c) => (
                <td
                  key={c.key}
                  className={cx(
                    "border-b border-faint px-3 py-3 align-middle first:pl-0 last:pr-0 group-last:border-b-0",
                    onRowClick && "group-hover:bg-faint/60",
                    "max-sm:flex max-sm:items-start max-sm:justify-between max-sm:gap-4 max-sm:border-0 max-sm:px-0 max-sm:py-1",
                    c.align === "right" && "sm:text-right",
                    c.hideOnMobile && "max-sm:hidden"
                  )}
                >
                  <span className="shrink-0 text-[12px] font-semibold text-soft sm:hidden">{c.header}</span>
                  <span className="min-w-0 max-sm:text-right">{c.cell(row)}</span>
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * One row of a list card, as in the reference's "Project" and "Team" lists:
 * a leading icon or avatar, a title with a muted subline, and a trailing slot.
 */
export function ListRow({
  icon,
  iconTone = "neutral",
  leading,
  title,
  sub,
  wrapSub,
  trailing,
  href,
  onClick
}: {
  icon?: IconName;
  iconTone?: "neutral" | "ok" | "warn" | "bad" | "brand";
  /** Custom leading content instead of `icon`. */
  leading?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  /** Let `sub` wrap instead of cutting it off, for a line that holds pills. */
  wrapSub?: boolean;
  trailing?: ReactNode;
  href?: string;
  onClick?: () => void;
}) {
  const tile = {
    neutral: "bg-sunken text-muted",
    ok: "bg-ok-tint text-ok",
    warn: "bg-warn-tint text-warn",
    bad: "bg-bad-tint text-bad",
    brand: "bg-green-deep text-white"
  }[iconTone];
  const inner = (
    <>
      {leading ??
        (icon && (
          <span className={cx("grid h-10 w-10 shrink-0 place-items-center rounded-full", tile)}>
            <Icon name={icon} size={19} />
          </span>
        ))}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14.5px] font-medium">{title}</span>
        {sub && <span className={cx("mt-0.5 block text-[12.5px] text-soft", wrapSub ? "break-words" : "truncate")}>{sub}</span>}
      </span>
      {trailing && <span className="flex shrink-0 items-center gap-2">{trailing}</span>}
    </>
  );
  const cls = "flex w-full items-center gap-3 rounded-2xl py-2.5 text-left";
  if (href)
    return (
      <a href={href} onClick={intercept} className={cx(cls, "-mx-2 px-2 transition-colors hover:bg-faint")}>
        {inner}
      </a>
    );
  if (onClick)
    return (
      <button type="button" onClick={onClick} className={cx(cls, "-mx-2 px-2 transition-colors hover:bg-faint")}>
        {inner}
      </button>
    );
  return <div className={cls}>{inner}</div>;
}

export interface TabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
}

/**
 * Pill tabs with arrow-key movement. Render the panel yourself with
 * `id={tabPanelId(id)}` and `role="tabpanel"` and `aria-labelledby={tabId(id)}`.
 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  label
}: {
  items: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const move = (e: KeyboardEvent) => {
    const i = items.findIndex((t) => t.id === value);
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const t = items[(next + items.length) % items.length]!;
    onChange(t.id);
    ref.current?.querySelector<HTMLButtonElement>(`#${tabId(t.id)}`)?.focus();
  };
  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={label}
      onKeyDown={move}
      className="scrollbar-thin inline-flex max-w-full gap-1 overflow-x-auto rounded-full bg-sunken p-1"
    >
      {items.map((t) => {
        const on = t.id === value;
        return (
          <button
            key={t.id}
            id={tabId(t.id)}
            role="tab"
            type="button"
            aria-selected={on}
            aria-controls={tabPanelId(t.id)}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(t.id)}
            className={cx(
              "inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-4 text-[13.5px] font-semibold transition-colors",
              on ? "bg-surface text-ink shadow-[var(--shadow-sm)]" : "text-soft hover:text-ink"
            )}
          >
            {t.label}
            {t.count !== undefined && (
              <span className={cx("tnum rounded-full px-1.5 text-[11.5px]", on ? "bg-green-deep text-white" : "bg-faint")}>
                {t.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** DOM id of a tab button. */
export const tabId = (id: string) => `tab-${id.replace(/[^\w-]/g, "_")}`;
/** DOM id of a tab panel. */
export const tabPanelId = (id: string) => `tabpanel-${id.replace(/[^\w-]/g, "_")}`;

/** A friendly empty state: an icon, a heading naming the absence, a line, and actions. */
export function EmptyState({
  icon = "inbox",
  title,
  children,
  actions,
  compact,
  level
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
  /** A page whose first heading this is gives 2, so the levels don't skip (UT4 N6). */
  level?: 2 | 3;
}) {
  const H = level === 2 ? "h2" : "h3";
  return (
    <div className={cx("flex flex-col items-center text-center", compact ? "py-6" : "py-12")}>
      <span className="grid h-14 w-14 place-items-center rounded-full bg-sunken text-muted">
        <Icon name={icon} size={26} />
      </span>
      <H className="mt-4 text-[17px] font-medium">{title}</H>
      {children && <div className="mt-1.5 max-w-md text-[14px] text-soft">{children}</div>}
      {actions && <div className="mt-5 flex flex-wrap justify-center gap-2">{actions}</div>}
    </div>
  );
}

/** A loading placeholder bar; `lines` stacks several. */
export function Skeleton({ height = 14, width = "100%", lines = 1, className }: { height?: number; width?: string | number; lines?: number; className?: string }) {
  return (
    <span className={cx("flex flex-col gap-2", className)} aria-hidden>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className="skeleton block" style={{ height, width: i === lines - 1 && lines > 1 ? "60%" : width }} />
      ))}
    </span>
  );
}

const BANNER = {
  info: { cls: "border-line", icon: "info" as IconName, accent: "bg-info-tint text-muted" },
  warn: { cls: "border-warn/40", icon: "warning" as IconName, accent: "bg-warn-tint text-warn" },
  danger: { cls: "border-bad/45", icon: "warning" as IconName, accent: "bg-bad-tint text-bad" },
  ok: { cls: "border-ok/40", icon: "check" as IconName, accent: "bg-ok-tint text-ok" }
};

/** A full-width notice with an optional title and action slot. */
export function Banner({
  tone = "info",
  title,
  children,
  actions,
  role
}: {
  tone?: "info" | "warn" | "danger" | "ok";
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  /** "alert" for something that must be announced at once. */
  role?: "alert" | "status";
}) {
  const t = BANNER[tone];
  return (
    <div role={role} className={cx(
        "flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[18px] border-[1.5px] bg-surface px-4 py-3.5 text-ink shadow-[var(--shadow-sm)]",
        t.cls
      )}>
      <span className={cx("grid h-9 w-9 shrink-0 place-items-center self-start rounded-full", t.accent)}>
        <Icon name={t.icon} size={18} strokeWidth={2} />
      </span>
      <div className="min-w-0 flex-1 basis-60 self-center text-[14px]">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={cx(!!title && "mt-0.5", "text-muted")}>{children}</div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  );
}
