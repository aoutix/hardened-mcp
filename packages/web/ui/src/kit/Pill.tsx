import type { ReactNode } from "react";
import { DECISION, EFFECT, type Tone } from "../copy";
import { Icon, type IconName } from "./Icon";
import { cx } from "./util";

const TONE: Record<Tone, string> = {
  ok: "bg-ok-tint text-ok border-ok/25",
  warn: "bg-warn-tint text-warn border-warn/25",
  bad: "bg-bad-tint text-bad border-bad/25",
  neutral: "bg-info-tint text-muted border-line"
};

/** A small rounded label. Tone carries meaning; never colour alone (always a word). */
export function Pill({
  tone = "neutral",
  icon,
  children,
  className,
  title
}: {
  tone?: Tone;
  icon?: IconName;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={cx("pill", TONE[tone], className)} title={title}>
      {icon && <Icon name={icon} size={13} strokeWidth={2.2} />}
      {children}
    </span>
  );
}

/** A decision as a coloured pill with its plain label ("Runs freely"). */
export function VerdictPill({ decision, label }: { decision: string; label?: string }) {
  const d = (DECISION as Record<string, { label: string; tone: Tone }>)[decision];
  const icon: IconName = decision === "allow" ? "check" : decision === "approve" ? "clock" : decision === "deny" ? "x" : "help";
  return (
    <Pill tone={d?.tone ?? "neutral"} icon={icon}>
      {label ?? d?.label ?? decision}
    </Pill>
  );
}

/** A colour dot keyed to a decision, for legends. */
export function MarkDot({ decision }: { decision: "allow" | "approve" | "deny" | "unclassified" }) {
  return (
    <span
      aria-hidden
      className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
      style={{ background: `var(--mark-${decision})` }}
    />
  );
}

const EFFECT_ICON: Record<string, IconName> = { read: "eye", write: "edit", destructive: "trash", unknown: "help" };

/** What a tool does, as an icon plus (optionally) its plain label. */
export function EffectIcon({ effect, withLabel = false }: { effect: string | null | undefined; withLabel?: boolean }) {
  const key = effect && effect in EFFECT ? effect : "unknown";
  const meta = EFFECT[key as keyof typeof EFFECT];
  const color = key === "destructive" ? "text-bad" : key === "write" ? "text-warn" : key === "read" ? "text-ok" : "text-soft";
  return (
    <span className={cx("inline-flex items-center gap-1.5", color)} title={meta.explain}>
      <Icon name={EFFECT_ICON[key]!} size={16} strokeWidth={2} label={withLabel ? undefined : meta.label} />
      {withLabel && <span className="text-[13px] font-medium">{meta.label}</span>}
    </span>
  );
}

/** A count badge, as on the sidebar ("12+"). */
export function CountBadge({ count, label }: { count: number; label?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className="tnum rounded-md bg-green-deep px-1.5 py-px text-[11px] leading-4 font-bold text-white"
      aria-label={label ? `${count} ${label}` : undefined}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
