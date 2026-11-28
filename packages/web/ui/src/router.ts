import { useEffect, useState } from "react";

/**
 * Paths and query state, as the address bar.
 *
 * This is forty lines rather than a router dependency because the console has
 * seven flat routes and no nesting. What it must get right is the thing the
 * previous version got wrong: navigation was a `<button>` calling
 * `history.pushState`, so nothing in the console had a URL you could
 * middle-click, ⌘-click, bookmark, or paste to a colleague. During an incident
 * that is the difference between "look at the audit page and filter it" and
 * "here is the view I am looking at".
 *
 * So nav renders real `<a href>`, and `intercept` swallows only the plain
 * left-click. A modified click is left to the browser, which is what makes
 * ⌘-click open a tab instead of silently navigating the current one.
 */

export type Nav = { readonly path: string; readonly query: URLSearchParams };

function read(): Nav {
  return { path: location.pathname, query: new URLSearchParams(location.search) };
}

const listeners = new Set<(n: Nav) => void>();

function announce() {
  const next = read();
  for (const fn of listeners) fn(next);
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", announce);
}

export function useNav(): Nav {
  const [nav, setNav] = useState<Nav>(read);
  useEffect(() => {
    listeners.add(setNav);
    return () => {
      listeners.delete(setNav);
    };
  }, []);
  return nav;
}

/** Navigate, pushing a history entry. */
export function go(href: string): void {
  if (href === location.pathname + location.search) return;
  history.pushState(null, "", href);
  announce();
}

/**
 * Change the current view without adding a history entry.
 *
 * For filter changes. Pushing one per keystroke would turn Back into an undo
 * log for a search box, so a filter *replaces* the entry and only a page change
 * pushes one.
 */
export function replace(href: string): void {
  if (href === location.pathname + location.search) return;
  history.replaceState(null, "", href);
  announce();
}

/**
 * The onClick for an `<a href>` that should navigate in place.
 *
 * Returns without preventing default for anything that is not a plain primary
 * click, so ⌘/Ctrl-click, shift-click, middle-click and a right-click menu all
 * behave as they do on any other link.
 */
export function intercept(e: React.MouseEvent<HTMLAnchorElement>): void {
  if (e.defaultPrevented) return;
  if (e.button !== 0) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const target = e.currentTarget.getAttribute("target");
  if (target && target !== "_self") return;
  e.preventDefault();
  go(e.currentTarget.getAttribute("href") ?? "/");
}

/** Build a href for the current path with these query values changed. */
export function withQuery(nav: Nav, changes: Record<string, string | null>): string {
  const q = new URLSearchParams(nav.query);
  for (const [k, v] of Object.entries(changes)) {
    if (v === null || v === "") q.delete(k);
    else q.set(k, v);
  }
  const s = q.toString();
  return s ? `${nav.path}?${s}` : nav.path;
}

/** Build a href for another page, carrying the params that are page-independent. */
export function pageHref(
  nav: Nav,
  path: string,
  extra: Record<string, string> = {},
  carry: readonly string[] = ["server", "tenant"]
): string {
  const q = new URLSearchParams();
  for (const key of carry) {
    const value = nav.query.get(key);
    if (value !== null) q.set(key, value);
  }
  // Extras last, so a caller can override a carried value deliberately rather
  // than by accident of ordering.
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}
