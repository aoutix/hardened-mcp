/* Spotlight.tsx — the overlay for one stop of the tour.
   It dims the page, cuts a hole around the one element being talked about, scrolls that
   element into view, and puts the words beside it. The reader presses Next, or clicks the
   dimmed area, and nothing happens on a clock. */

import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface Box { top: number; left: number; width: number; height: number }

const PAD = 8;
const CARD_W = 340;
const GAP = 14;

export function Spotlight({
  at, also, title, body, index, total, waiting, onNext, onSkip
}: {
  at: string;
  also?: string;
  title: string;
  body: string;
  index: number;
  total: number;
  /* true while the reader has to act on the highlighted thing themselves */
  waiting?: boolean;
  onNext: () => void;
  onSkip: () => void;
}) {
  const [box, setBox] = useState<Box | null>(null);
  const [ready, setReady] = useState(false);
  const raf = useRef(0);

  /* bring the target into view once per stop, then track it while the stop is up. A stop whose
     target is not on the page (the rebound block after a denial, say) is skipped rather than
     left pointing at nothing. */
  useLayoutEffect(() => {
    setReady(false);
    const el = document.querySelector(at);
    if (!el) { const miss = window.setTimeout(onNext, 60); return () => window.clearTimeout(miss); }
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center", inline: "nearest" });
    const t = window.setTimeout(() => setReady(true), still ? 0 : 420);
    return () => window.clearTimeout(t);
  }, [at, onNext]);

  useEffect(() => {
    const track = () => {
      const el = document.querySelector(at);
      if (el) {
        const r = el.getBoundingClientRect();
        let top = r.top, left = r.left, right = r.right, bottom = r.bottom;
        /* the dim is one very large spread shadow, so two holes would darken each other:
           the lit area is the one box that holds both targets */
        const extra = also ? document.querySelector(also) : null;
        if (extra) {
          const e = extra.getBoundingClientRect();
          top = Math.min(top, e.top); left = Math.min(left, e.left);
          right = Math.max(right, e.right); bottom = Math.max(bottom, e.bottom);
        }
        setBox({ top, left, width: right - left, height: bottom - top });
      }
      raf.current = requestAnimationFrame(track);
    };
    raf.current = requestAnimationFrame(track);
    return () => cancelAnimationFrame(raf.current);
  }, [at, also]);

  /* Enter and the arrow keys move on; Escape leaves the tour */
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { onSkip(); return; }
      if (waiting) return;
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowRight") { e.preventDefault(); onNext(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onNext, onSkip, waiting]);

  if (!box) return null;

  const hole = {
    top: box.top - PAD,
    left: box.left - PAD,
    width: box.width + PAD * 2,
    height: box.height + PAD * 2
  };

  /* The card goes under the hole when there is room, otherwise above it — except on a stop
     that waits for the reader to act, where sitting under the thing would cover the very
     buttons they have to reach. Those go beside it. */
  const vh = window.innerHeight, vw = window.innerWidth;
  const below = hole.top + hole.height + GAP;
  const fitsBelow = below + 200 < vh;

  let cardTop: number;
  let cardLeft: number;
  const roomRight = hole.left + hole.width + GAP + CARD_W + GAP < vw;
  const roomLeft = hole.left - GAP - CARD_W > GAP;

  if (waiting && (roomRight || roomLeft)) {
    cardLeft = roomRight ? hole.left + hole.width + GAP : hole.left - GAP - CARD_W;
    cardTop = Math.min(Math.max(GAP, hole.top), Math.max(GAP, vh - 220));
  } else {
    cardTop = fitsBelow ? below : Math.max(GAP, hole.top - GAP - 200);
    cardLeft = Math.min(Math.max(GAP, hole.left), vw - CARD_W - GAP);
  }

  return (
    <div className="tour" data-ready={ready ? "" : undefined} data-waiting={waiting ? "" : undefined} role="dialog" aria-live="polite" aria-label={title}>
      {/* the dimmed page. On a waiting stop it does not take clicks, so the reader can reach
          the thing being pointed at. */}
      {!waiting && <button className="tour__catch" onClick={onNext} tabIndex={-1} aria-hidden="true" />}

      <div className="tour__hole" style={hole} />

      <div className="tour__card" style={{ top: cardTop, left: cardLeft, width: CARD_W }}>
        <p className="tour__count">
          <span>{index + 1} of {total}</span>
          <button className="tour__skip" onClick={onSkip}>Skip the tour</button>
        </p>
        <h4 className="tour__title">{title}</h4>
        <p className="tour__body">{body}</p>
        {waiting ? (
          <p className="tour__wait">Answer the call above to carry on.</p>
        ) : (
          <button className="tour__next" onClick={onNext} autoFocus>
            Next
            <svg viewBox="0 0 12 12" aria-hidden="true" width="12" height="12">
              <path d="M1 6h8M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}
