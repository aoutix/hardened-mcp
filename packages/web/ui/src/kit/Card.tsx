import type { ReactNode } from "react";
import { intercept } from "../router";
import { IconButton } from "./Button";
import { Icon } from "./Icon";
import { cx } from "./util";

/**
 * A rounded surface. `tone="hero"` is the filled deep-green card; use it at
 * most once a page. With `href` the whole card is a link and lifts on hover.
 */
export function Card({
  title,
  actions,
  tone = "plain",
  href,
  padded = true,
  className,
  children,
  as: Tag = "section",
  titleId,
  id
}: {
  title?: ReactNode;
  actions?: ReactNode;
  tone?: "plain" | "hero";
  href?: string;
  padded?: boolean;
  className?: string;
  children?: ReactNode;
  as?: "section" | "div" | "article";
  titleId?: string;
  /** An anchor, for `#section` links and scroll targets. */
  id?: string;
}) {
  const body = (
    <>
      {(title || actions) && (
        <header className="mb-4 flex min-h-8 items-center justify-between gap-3">
          {title && (
            <h2 id={titleId} className="text-[19px] leading-tight font-medium tracking-[-0.02em]">
              {title}
            </h2>
          )}
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      {children}
    </>
  );
  const cls = cx("card block min-w-0", tone === "hero" && "card-hero", padded && "p-6", href && "card-link", className);
  if (href)
    return (
      <a id={id} href={href} onClick={intercept} className={cls}>
        {body}
      </a>
    );
  return (
    <Tag id={id} className={cls} aria-labelledby={titleId}>
      {body}
    </Tag>
  );
}

/**
 * A headline number, as in the reference's top row: a title, a big display
 * figure, a subline, and an arrow button to the page that explains it.
 */
export function StatCard({
  title,
  value,
  sub,
  delta,
  href,
  hrefLabel,
  tone = "plain",
  loading,
  className
}: {
  title: string;
  value: ReactNode;
  /** One muted line under the number. */
  sub?: ReactNode;
  /** A small change badge before `sub`, e.g. +5. Positive is drawn with an up arrow. */
  delta?: number;
  /** Where the arrow button goes. */
  href?: string;
  /** Accessible name of the arrow button; defaults to "Open <title>". */
  hrefLabel?: string;
  tone?: "plain" | "hero";
  loading?: boolean;
  /** For grid placement only, e.g. a column span. */
  className?: string;
}) {
  const hero = tone === "hero";
  return (
    <section className={cx("card flex min-h-[184px] min-w-0 flex-col p-6", hero && "card-hero", className)}>
      <header className="flex items-start justify-between gap-3">
        <h2 className="pt-1.5 text-[17px] leading-tight font-medium tracking-[-0.015em]">{title}</h2>
        {href && (
          <IconButton
            icon="arrow-up-right"
            href={href}
            label={hrefLabel ?? `Open ${title}`}
            variant={hero ? "hero" : "outline"}
            size={38}
          />
        )}
      </header>
      <div className="display tnum mt-auto pt-4 text-[52px]">
        {loading ? <span className="skeleton inline-block h-12 w-20 align-middle" /> : value}
      </div>
      {(sub || delta !== undefined) && (
        <p className={cx("mt-3 flex items-center gap-2 text-[13px]", hero ? "text-on-hero-soft" : "text-soft")}>
          {delta !== undefined && (
            <span
              className={cx(
                "tnum inline-flex items-center gap-0.5 rounded-md border px-1 text-[11px] font-semibold",
                hero ? "border-on-hero-soft/60" : "border-line"
              )}
            >
              {Math.abs(delta)}
              <Icon name={delta >= 0 ? "arrow-up-right" : "chevron"} size={11} strokeWidth={2.4} />
            </span>
          )}
          {sub}
        </p>
      )}
    </section>
  );
}
