import type { ReactNode } from "react";

/**
 * The page's title row: one h1 in display type, a muted one-line subtitle,
 * and pill-button actions on the right (they wrap under on a phone).
 */
export function PageHeader({ title, subtitle, actions, meta }: { title: string; subtitle?: ReactNode; actions?: ReactNode; meta?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4 md:mb-8">
      <div className="min-w-0">
        <h1 className="display text-[32px] md:text-[42px]">{title}</h1>
        {subtitle && <p className="mt-2 max-w-2xl text-[15px] text-soft">{subtitle}</p>}
        {meta && <div className="mt-3 flex flex-wrap items-center gap-2">{meta}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2.5">{actions}</div>}
    </header>
  );
}
