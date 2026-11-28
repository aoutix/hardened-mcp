import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { intercept } from "../router";
import { Icon } from "./Icon";
import { cx } from "./util";

export type ToastTone = "ok" | "warn" | "bad" | "info";
/** An optional link shown after the message, e.g. to the thing just created. */
export interface ToastAction {
  label: string;
  href: string;
}
interface ToastItem {
  id: number;
  tone: ToastTone;
  text: string;
  action?: ToastAction;
}
type Show = (tone: ToastTone, text: string, action?: ToastAction) => void;

const Ctx = createContext<{ show: Show } | null>(null);

/**
 * Hosts toasts in an aria-live region. Errors use an assertive region so a
 * screen reader hears a failed write at once; everything else is polite.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((all) => all.filter((t) => t.id !== id)), []);
  const show = useCallback<Show>(
    (tone, text, action) => {
      const id = next.current++;
      setItems((all) => [...all.slice(-3), { id, tone, text, ...(action ? { action } : {}) }]);
      // One with a link stays longer, so there is time to reach it.
      setTimeout(() => dismiss(id), tone === "bad" ? 8000 : action ? 9000 : 4500);
    },
    [dismiss]
  );
  const render = (urgent: boolean) =>
    items
      .filter((t) => (t.tone === "bad") === urgent)
      .map((t) => (
        <div
          key={t.id}
          className="anim-toast pointer-events-auto flex items-start gap-3 rounded-2xl bg-ink px-4 py-3 text-[14px] text-[var(--bg)] shadow-[var(--shadow-lg)]"
        >
          <span className={cx("mt-0.5 shrink-0", t.tone === "ok" ? "text-mint" : t.tone === "bad" ? "text-[#f2977c]" : "")}>
            <Icon name={t.tone === "ok" ? "check" : t.tone === "info" ? "info" : "warning"} size={18} strokeWidth={2.2} />
          </span>
          <span className="min-w-0 flex-1">
            {t.text}
            {t.action && (
              <a href={t.action.href} onClick={(e) => { intercept(e); dismiss(t.id); }} className="mt-1 block font-semibold text-mint underline underline-offset-2">
                {t.action.label}
              </a>
            )}
          </span>
          <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss message" className="-mr-1 shrink-0 rounded-full p-0.5 opacity-70 hover:opacity-100">
            <Icon name="x" size={16} />
          </button>
        </div>
      ));
  return (
    <Ctx.Provider value={{ show }}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-4 left-4 z-[80] flex flex-col items-end gap-2 sm:left-auto sm:w-[380px]">
        <div aria-live="polite" role="status" className="flex w-full flex-col gap-2">
          {render(false)}
        </div>
        <div aria-live="assertive" role="alert" className="flex w-full flex-col gap-2">
          {render(true)}
        </div>
      </div>
    </Ctx.Provider>
  );
}

/** `const toast = useToast(); toast.show("ok", "Tool turned off")`. */
export function useToast(): { show: Show } {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useToast needs a <ToastProvider> above it");
  return ctx;
}
