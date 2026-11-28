import type { ReactNode } from "react";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { cx } from "./util";

/** The step header of a wizard: numbered dots joined by a line, current one marked. */
export function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <ol className="flex w-full items-center gap-2" aria-label="Progress">
      {steps.map((s, i) => {
        const done = i < current;
        const here = i === current;
        return (
          <li key={s} className={cx("flex min-w-0 items-center gap-2", i < steps.length - 1 && "flex-1")} aria-current={here ? "step" : undefined}>
            <span
              className={cx(
                "tnum grid h-8 w-8 shrink-0 place-items-center rounded-full text-[13px] font-bold",
                done && "bg-primary text-white",
                here && "border-2 border-[var(--primary)] text-ink",
                !done && !here && "border-[1.5px] border-line text-soft"
              )}
            >
              {done ? <Icon name="check" size={15} strokeWidth={2.6} /> : i + 1}
            </span>
            <span className={cx("truncate text-[13px] font-semibold max-md:sr-only", here ? "text-ink" : "text-soft")}>
              {s}
              {done && <span className="sr-only"> (done)</span>}
            </span>
            {i < steps.length - 1 && <span aria-hidden className={cx("h-0.5 min-w-4 flex-1 rounded-full", done ? "bg-primary" : "bg-line")} />}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * A wizard frame: step header, the current step's body, and Back / Next.
 * The caller owns `step` and validation (`canNext`); the last step's button
 * reads `finishLabel` and calls `onFinish`.
 */
export function Wizard({
  steps,
  step,
  onStep,
  canNext = true,
  nextLabel = "Continue",
  finishLabel,
  onFinish,
  busy,
  children
}: {
  steps: string[];
  step: number;
  onStep: (i: number) => void;
  canNext?: boolean;
  nextLabel?: string;
  /** Verb plus object, e.g. "Connect apps". */
  finishLabel: string;
  onFinish: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  const last = step === steps.length - 1;
  return (
    <div className="flex flex-col gap-6">
      <Stepper steps={steps} current={step} />
      <h3 className="text-[18px] font-medium md:sr-only">{steps[step]}</h3>
      <div>{children}</div>
      <div className="flex flex-wrap justify-between gap-2 border-t border-faint pt-5">
        <Button variant="ghost" icon="arrow-left" onClick={() => onStep(step - 1)} disabled={step === 0 || busy}>
          Back
        </Button>
        {last ? (
          <Button variant="primary" onClick={onFinish} disabled={!canNext} loading={busy}>
            {finishLabel}
          </Button>
        ) : (
          <Button variant="primary" iconRight="arrow-right" onClick={() => onStep(step + 1)} disabled={!canNext || busy}>
            {nextLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
