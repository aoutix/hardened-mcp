import type { ButtonHTMLAttributes, ReactNode } from "react";
import { intercept } from "../router";
import { Icon, type IconName } from "./Icon";
import { cx } from "./util";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "on-hero";
export type ButtonSize = "sm" | "md" | "lg";

type Common = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  iconRight?: IconName;
  loading?: boolean;
  className?: string;
  children: ReactNode;
};

/** A pill button. Label it with a verb and an object ("Approve call"). */
export function Button({
  variant = "secondary",
  size = "md",
  icon,
  iconRight,
  loading = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: Common & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx("btn", `btn-${size}`, `btn-${variant}`, className)}
      {...rest}
    >
      {loading ? <Spinner /> : icon && <Icon name={icon} size={size === "sm" ? 16 : 18} strokeWidth={2} />}
      <span>{children}</span>
      {iconRight && <Icon name={iconRight} size={size === "sm" ? 16 : 18} strokeWidth={2} />}
    </button>
  );
}

/** A link styled as a pill button; navigates in place on a plain click. */
export function LinkButton({
  href,
  variant = "secondary",
  size = "md",
  icon,
  iconRight,
  className,
  children,
  external
}: Omit<Common, "loading"> & { href: string; external?: boolean }) {
  return (
    <a
      href={href}
      onClick={external ? undefined : intercept}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      className={cx("btn", `btn-${size}`, `btn-${variant}`, className)}
    >
      {icon && <Icon name={icon} size={size === "sm" ? 16 : 18} strokeWidth={2} />}
      <span>{children}</span>
      {iconRight && <Icon name={iconRight} size={size === "sm" ? 16 : 18} strokeWidth={2} />}
    </a>
  );
}

export type IconButtonVariant = "outline" | "soft" | "ghost" | "hero";

/** A round icon-only button; `label` is its accessible name and tooltip. */
export function IconButton({
  icon,
  label,
  variant = "ghost",
  size = 40,
  href,
  className,
  badge,
  ...rest
}: {
  icon: IconName;
  label: string;
  variant?: IconButtonVariant;
  size?: number;
  /** Render as a link instead of a button. */
  href?: string;
  className?: string;
  /** A small count drawn on the top-right corner (hidden when 0). */
  badge?: number;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">) {
  // `relative` only for the badge, so a caller can still position the button absolutely.
  const cls = cx("icon-btn", badge ? "relative" : undefined, `icon-btn-${variant}`, className);
  const style = { width: size, height: size };
  const inner = (
    <>
      <Icon name={icon} size={Math.round(size * 0.48)} strokeWidth={1.8} />
      {badge ? (
        <span
          aria-hidden
          className="tnum absolute -top-0.5 -right-0.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-primary px-1 text-[11px] font-bold text-white"
        >
          {badge > 99 ? "99+" : badge}
        </span>
      ) : null}
    </>
  );
  // The visible count first, so the spoken name contains what is on screen (UT4 N5).
  const name = badge ? `${badge > 99 ? "99+" : badge} ${label.toLowerCase()}` : label;
  if (href)
    return (
      <a href={href} onClick={intercept} aria-label={name} title={label} className={cls} style={style}>
        {inner}
      </a>
    );
  return (
    <button type="button" aria-label={name} title={label} className={cls} style={style} {...rest}>
      {inner}
    </button>
  );
}

/** A small inline spinner for loading states. */
export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className="animate-spin" aria-hidden>
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
