import { useEffect, useId, useRef, useState } from "react";
import { GLOSSARY, type GlossaryKey } from "../copy";
import { cx } from "./util";

/**
 * A "?" button that opens a short plain-English explanation of a term from
 * the glossary in copy.ts. Click or Enter opens it; Esc or a click outside
 * closes it. The technical name is shown small, in mono.
 */
export function Help({ term, className }: { term: GlossaryKey; className?: string }) {
  const entry = GLOSSARY[term];
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const id = useId();

  const place = () => {
      // Fixed and clamped to the viewport, so a "?" at the edge of a 320px
      // screen still opens a popover that fits.
      const r = btn.current?.getBoundingClientRect();
      if (r) {
        const w = Math.min(300, innerWidth - 32);
        const left = Math.max(16, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 16));
        setPos(r.bottom > innerHeight - 220 ? { left, bottom: innerHeight - r.top + 8 } : { left, top: r.bottom + 8 });
      }
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <span ref={wrap} className={cx("relative inline-flex align-middle", className)}>
      <button
        ref={btn}
        type="button"
        aria-label={`What is “${entry.plain}”?`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (!open) place();
          setOpen((v) => !v);
        }}
        className="grid h-[18px] w-[18px] place-items-center rounded-full border border-line text-[11px] font-bold text-soft transition-colors hover:border-[var(--soft)] hover:text-ink"
      >
        ?
      </button>
      {open && (
        <span
          id={id}
          role="note"
          className={cx(
            "anim-dialog fixed z-[90] w-[min(300px,calc(100vw-32px))] rounded-2xl border border-line bg-raised p-4 text-left text-[13.5px] font-normal tracking-normal text-ink normal-case shadow-[var(--shadow-lg)]",
          )}
          style={pos}
        >
          <span className="block font-semibold">{entry.plain}</span>
          <span className="mt-1 block leading-relaxed text-muted">{entry.explain}</span>
          <code className="mono mt-2 block text-[11.5px] text-soft">{entry.technical}</code>
        </span>
      )}
    </span>
  );
}
