import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button, IconButton } from "./Button";
import { Checkbox } from "./Form";
import { Icon } from "./Icon";
import { cx } from "./util";

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Keep keyboard focus inside `ref` while `active`, close on Escape, and hand
 * focus back to whatever had it before. Shared by Drawer, Dialog and the
 * command palette. Nested overlays work because only the topmost one listens.
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean, onEscape?: () => void) {
  const escRef = useRef(onEscape);
  escRef.current = onEscape;
  useEffect(() => {
    if (!active) return;
    /*
     * What opened it. A link that opens an overlay by changing the address
     * can see the page move focus to <main> first, so the last link or button
     * pressed is the better answer then.
     */
    const focused = document.activeElement as HTMLElement | null;
    // Focus already inside this overlay (it was drawn again while open) is not where it came from either.
    const lost = !focused || focused === document.body || focused.id === "main" || !!ref.current?.contains(focused);
    const previous = lost ? (lastPressed ?? focused) : focused;
    // How to find the opener again if the page redraws it while the overlay is open.
    const openerHref = previous?.getAttribute("href") ?? null;
    const openerText = previous?.textContent?.trim() ?? "";
    const node = ref.current;
    if (!node) return;
    stack.push(node);
    const first = node.querySelector<HTMLElement>("[autofocus],[data-autofocus]") ?? node.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? node).focus();

    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== node) return;
      if (e.key === "Escape" && escRef.current) {
        e.stopPropagation();
        escRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const head = items[0]!;
      const tail = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === head) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && document.activeElement === tail) {
        e.preventDefault();
        head.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    // The page behind stops scrolling while an overlay is open.
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey, true);
      stack.splice(stack.indexOf(node), 1);
      if (stack.length === 0) document.body.style.overflow = overflow;
      returnFocus(previous, openerHref, openerText);
    };
  }, [active, ref]);
}
const stack: HTMLElement[] = [];

/** The last link or button pressed, by mouse or keyboard. */
let lastPressed: HTMLElement | null = null;
if (typeof document !== "undefined") {
  const note = (e: Event) => {
    const el = (e.target as Element | null)?.closest?.("a[href],button");
    if (el instanceof HTMLElement && !el.closest("[role=dialog]")) lastPressed = el;
  };
  document.addEventListener("click", note, true);
  document.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && note(e), true);
}

/**
 * Focus goes back to what opened the overlay. A link that opened it by
 * changing the address may have been drawn again meanwhile, so the same link
 * (or a button with the same words) is looked for; failing that, the page's
 * main area, never the bare document.
 */
function returnFocus(previous: HTMLElement | null, href: string | null, text: string): void {
  // Another overlay underneath still has focus to give back to itself.
  if (stack.length > 0) {
    if (previous?.isConnected) previous.focus();
    return;
  }
  if (previous && previous.isConnected && previous !== document.body) {
    previous.focus();
    if (document.activeElement === previous) return;
  }
  // After the close has been drawn: the address change that closed it may redraw the page.
  requestAnimationFrame(() => {
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.id !== "main") return;
    const inPage = (el: Element) => !el.closest("[role=dialog]");
    const again =
      (href ? [...document.querySelectorAll<HTMLElement>("a[href]")].find((a) => inPage(a) && a.getAttribute("href") === href) : undefined) ??
      (text ? [...document.querySelectorAll<HTMLElement>("a[href],button")].find((el) => inPage(el) && el.textContent?.trim() === text) : undefined);
    if (again) again.focus();
    else document.querySelector<HTMLElement>("#main")?.focus();
  });
}

/** A right-side panel for details. Esc and the scrim close it; focus is trapped. */
export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = 560
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  /** Sticky action row at the bottom. */
  footer?: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(ref, open, onClose);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50">
      <div className="anim-overlay absolute inset-0 bg-[var(--scrim)]" onClick={onClose} aria-hidden />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ maxWidth: width }}
        className="anim-drawer absolute inset-y-0 right-0 flex w-full flex-col bg-surface shadow-[var(--shadow-lg)] sm:inset-y-3 sm:right-3 sm:w-[calc(100%-24px)] sm:rounded-[var(--radius-card)]"
      >
        <div className="flex items-start gap-3 border-b border-faint px-6 pt-5 pb-4">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[20px] leading-tight font-medium tracking-[-0.02em] break-words">
              {title}
            </h2>
            {subtitle && <p className="mt-1 text-[13px] text-soft">{subtitle}</p>}
          </div>
          <IconButton icon="x" label="Close panel" onClick={onClose} size={36} />
        </div>
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-faint px-6 py-4">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

/** A centred modal dialog, labelled by its title. Esc closes unless `dismissable` is false. */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  width = 520,
  dismissable = true,
  tone = "plain"
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  dismissable?: boolean;
  tone?: "plain" | "danger";
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  useFocusTrap(ref, open, dismissable ? onClose : undefined);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-end justify-center p-3 sm:items-center sm:p-6">
      <div className="anim-overlay absolute inset-0 bg-[var(--scrim)]" onClick={dismissable ? onClose : undefined} aria-hidden />
      <div
        ref={ref}
        role={tone === "danger" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        style={{ maxWidth: width }}
        className="anim-dialog relative flex max-h-[calc(100dvh-24px)] w-full flex-col rounded-[var(--radius-card)] bg-surface shadow-[var(--shadow-lg)]"
      >
        <div className="flex items-start gap-3 px-6 pt-6">
          {tone === "danger" && (
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-bad-tint text-bad">
              <Icon name="warning" size={20} strokeWidth={2} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[20px] leading-tight font-medium tracking-[-0.02em]">
              {title}
            </h2>
            {description && (
              <p id={descId} className="mt-1.5 text-[14px] text-muted">
                {description}
              </p>
            )}
          </div>
          {dismissable && <IconButton icon="x" label="Close dialog" onClick={onClose} size={34} />}
        </div>
        {children && <div className="scrollbar-thin min-h-0 overflow-y-auto px-6 pt-4">{children}</div>}
        <div className="flex flex-wrap justify-end gap-2 px-6 pt-5 pb-6">{footer}</div>
      </div>
    </div>,
    document.body
  );
}

/**
 * The confirmation for a change that weakens protection (watch-only, log off,
 * wider network limits, auto-allowing deletes). The danger button stays
 * disabled until the reader ticks the explicit acknowledgement; the backend
 * requires the matching `acknowledged.loosens` flag regardless.
 */
export function ConfirmLoosen({
  open,
  onCancel,
  onConfirm,
  title,
  children,
  consequences = [],
  confirmLabel,
  cancelLabel = "Don't save",
  busy,
  error
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  /** Names the change, e.g. "Switch to watch-only?" */
  title: string;
  /** Plain explanation of what gets weaker. */
  children: ReactNode;
  /** Bullet list of concrete effects. */
  consequences?: string[];
  /** Verb plus object, e.g. "Switch to watch-only". */
  confirmLabel: string;
  /** The safe way out. "Don't save" unless the change is not a save. */
  cancelLabel?: string;
  busy?: boolean;
  error?: string | null;
}) {
  const [ack, setAck] = useState(false);
  useEffect(() => {
    if (open) setAck(false);
  }, [open]);
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      tone="danger"
      dismissable={!busy}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant="danger" onClick={onConfirm} disabled={!ack} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-[14px]">
        <div className="text-muted">{children}</div>
        {consequences.length > 0 && (
          <ul className="space-y-1.5 rounded-2xl bg-bad-tint px-4 py-3">
            {consequences.map((c) => (
              <li key={c} className="flex gap-2">
                <Icon name="warning" size={16} className="mt-0.5 shrink-0 text-bad" strokeWidth={2} />
                <span>{c}</span>
              </li>
            ))}
          </ul>
        )}
        <Checkbox
          checked={ack}
          onChange={setAck}
          label="I understand this makes my AI apps less protected."
        />
        {error && (
          <p role="alert" className={cx("text-[13px] font-medium text-bad")}>
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
