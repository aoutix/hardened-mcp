import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { api, type ServerSummary, type ToolProtection } from "../api";
import { DECISION } from "../copy";
import { Icon, useFocusTrap, type IconName } from "../kit";
import { cx } from "../kit/util";
import { go, pageHref, withQuery, type Nav } from "../router";
import { ROUTES } from "./routes";

/** Open the command palette from anywhere (the search button calls this). */
export function openPalette(): void {
  dispatchEvent(new CustomEvent("hmcp:palette"));
}

interface Item {
  key: string;
  label: string;
  hint: string;
  icon: IconName;
  href: string;
  /** Secondary text, e.g. a tool's plain verdict. */
  sub?: string;
}

/**
 * ⌘K: jump to a page, a tool on the current gateway, or another gateway.
 *
 * Worth having because of how the console is used during an incident: the
 * operator wants one tool's detail or one page now, and the keyboard is
 * faster than the sidebar. Tools load when the palette first opens, not on
 * every page, since most sessions never open it.
 */
export function CommandPalette({
  nav,
  servers,
  active,
  tenant
}: {
  nav: Nav;
  servers: readonly ServerSummary[];
  active: ServerSummary | null;
  tenant: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const [tools, setTools] = useState<ToolProtection[] | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const listId = useId();
  useFocusTrap(ref, open, () => setOpen(false));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onAsk = () => setOpen(true);
    addEventListener("keydown", onKey);
    addEventListener("hmcp:palette", onAsk);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("hmcp:palette", onAsk);
    };
  }, []);

  // Tools for the gateway on screen; refetched when the gateway or customer changes.
  useEffect(() => setTools(null), [active?.id, tenant]);
  useEffect(() => {
    if (!open || tools !== null || !active) return;
    let live = true;
    api.tools(active.id, tenant).then(
      (t) => live && setTools(t),
      () => live && setTools([])
    );
    return () => {
      live = false;
    };
  }, [open, tools, active?.id, tenant]);

  useEffect(() => {
    if (!open) setQ("");
  }, [open]);

  const items = useMemo(() => {
    const out: Item[] = ROUTES.map((r) => ({ key: `p:${r.path}`, label: r.title, hint: "Page", icon: r.icon, href: pageHref(nav, r.path) }));
    for (const t of tools ?? []) {
      out.push({
        key: `t:${t.name}`,
        label: t.name,
        hint: "Tool",
        icon: "tool",
        href: pageHref(nav, "/tools", { tool: t.name }),
        sub: DECISION[t.verdict.kind]?.label
      });
    }
    for (const s of servers) {
      if (s.id === active?.id) continue;
      out.push({ key: `g:${s.id}`, label: s.label, hint: "Toolbox", icon: "server", href: withQuery(nav, { server: s.id, tenant: null }) });
    }
    return out;
  }, [nav, tools, servers, active?.id]);

  const needle = q.trim().toLowerCase();
  const matches = (needle ? items.filter((i) => i.label.toLowerCase().includes(needle)) : items).slice(0, 14);

  useEffect(() => setCursor(0), [needle, open]);

  if (!open) return null;
  const commit = (href: string) => {
    setOpen(false);
    go(href);
  };
  const optionId = (i: number) => `${listId}-o${i}`;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-start justify-center px-3 pt-[12vh]">
      <div className="anim-overlay absolute inset-0 bg-[var(--scrim)]" onClick={() => setOpen(false)} aria-hidden />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Search pages and tools"
        className="anim-dialog relative w-full max-w-[560px] overflow-hidden rounded-[22px] bg-surface shadow-[var(--shadow-lg)]"
      >
        <div className="flex items-center gap-3 border-b border-faint px-5 py-4">
          <Icon name="search" size={20} className="shrink-0 text-muted" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search pages and tools"
            role="combobox"
            aria-label="Search pages and tools"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={matches[cursor] ? optionId(cursor) : undefined}
            aria-autocomplete="list"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setCursor((c) => Math.min(c + 1, matches.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setCursor((c) => Math.max(c - 1, 0));
              } else if (e.key === "Enter" && matches[cursor]) commit(matches[cursor]!.href);
            }}
            className="min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-soft"
          />
          <kbd className="rounded-md bg-sunken px-1.5 py-0.5 font-sans text-[11.5px] font-semibold text-muted">Esc</kbd>
        </div>
        {matches.length === 0 ? (
          <p className="px-5 py-8 text-center text-[14px] text-soft">Nothing matches “{q}”.</p>
        ) : (
          <ul id={listId} role="listbox" aria-label="Results" className="scrollbar-thin max-h-[min(420px,55vh)] overflow-y-auto p-2">
            {matches.map((m, i) => (
              <li
                key={m.key}
                id={optionId(i)}
                role="option"
                aria-selected={i === cursor}
                onMouseEnter={() => setCursor(i)}
                onClick={() => commit(m.href)}
                className={cx("flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5", i === cursor && "bg-faint")}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-sunken text-muted">
                  <Icon name={m.icon} size={16} />
                </span>
                <span className={cx("min-w-0 flex-1 truncate text-[14px] font-medium", m.hint === "Tool" && "font-mono text-[13px]")}>
                  {m.label}
                </span>
                {m.sub && <span className="shrink-0 text-[12px] text-soft max-sm:hidden">{m.sub}</span>}
                <span className="shrink-0 text-[12px] font-semibold text-soft">{m.hint}</span>
              </li>
            ))}
            {active && tools === null && <li className="px-3 py-2 text-[12.5px] text-soft">Loading tools…</li>}
          </ul>
        )}
      </div>
    </div>,
    document.body
  );
}
