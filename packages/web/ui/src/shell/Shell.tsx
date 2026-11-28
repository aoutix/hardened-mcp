import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { api, type ServerSummary, type TenantInfo } from "../api";
import { connectApi } from "../api/connect";
import { Banner, Card, CountBadge, EmptyState, Icon, IconButton, LinkButton, Skeleton, useFocusTrap, useResource } from "../kit";
import { cx } from "../kit/util";
import { go, intercept, pageHref, replace, useNav, withQuery, type Nav } from "../router";
import { useTheme } from "../theme";
import { CommandPalette, openPalette } from "./Palette";
import { PageCtx, type PageContextValue } from "./PageContext";
import { REDIRECTS, ROUTES, routeFor, type Route } from "./routes";

/*
 * The kit gallery is a review tool, not a page. It is split into its own chunk
 * so the console's main bundle never carries it, and it is not linked from
 * anywhere; it sits behind the same session as everything else.
 */
const Gallery = lazy(() => import("../kit/Gallery").then((m) => ({ default: m.Gallery })));

export function Shell() {
  const nav = useNav();

  // Old paths keep working: a bookmark to /audit lands on /activity.
  const redirect = REDIRECTS[nav.path];
  useEffect(() => {
    if (redirect) replace(pageHref(nav, redirect, Object.fromEntries(nav.query), []));
  }, [redirect, nav]);

  const servers = useResource(() => api.servers(), [], 30_000);
  const list = servers.data ?? [];
  const usable = list.filter((s) => s.ok);

  /*
   * The gateway and the customer come out of the query string rather than
   * component state, which is what makes a view linkable. With no gateway
   * named, the first healthy one is used and written back, so the URL always
   * says what is on screen.
   */
  const wanted = nav.query.get("server");
  const active = usable.find((s) => s.id === wanted) ?? usable[0] ?? null;
  useEffect(() => {
    if (active && wanted !== active.id) replace(withQuery(nav, { server: active.id }));
  }, [active?.id, wanted, nav.path]);

  const tenants = useResource(() => (active ? api.tenants(active.id) : Promise.resolve(null)), [active?.id]);

  /*
   * Absent from the URL means "not chosen", which is a real state and not the
   * empty tenant: a hosted gateway serves many customers, and the console
   * cannot speak for any of them until someone says which. The backend refuses
   * rather than guessing, so an unchosen customer shows a message instead of an
   * empty page that reads as a quiet gateway.
   */
  const chosenTenant = nav.query.get("tenant");
  const tenant = chosenTenant ?? tenants.data?.assumed ?? null;
  const tenantMissing = !!tenants.data?.configured && tenant === null;

  // Sidebar counts. Slower than the pages' own polls: a badge can lag a few seconds.
  const pending = useResource(
    () => (active && !tenantMissing ? api.pending(active.id, tenant).then((r) => r.length) : Promise.resolve(null)),
    [active?.id, tenant, tenantMissing],
    10_000
  );
  const scan = useResource(
    () =>
      active && !tenantMissing
        ? api.scan(active.id, tenant).then((r) => r.findings.filter((f) => f.severity === "high").length)
        : Promise.resolve(null),
    [active?.id, tenant, tenantMissing],
    60_000
  );

  const route = routeFor(nav.path);
  const isKit = nav.path === "/_kit";

  const ctx: PageContextValue = {
    server: active,
    serverId: active?.id ?? null,
    servers: list,
    tenant,
    tenantInfo: tenants.data ?? null,
    reload: () => {
      servers.reload();
      pending.reload();
      scan.reload();
    },
    pendingCount: pending.error ? null : pending.data,
    highFindings: scan.error ? null : scan.data,
    nav
  };

  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [nav.path]);

  // Keep the tab title in step with the page.
  useEffect(() => {
    document.title = `${isKit ? "Kit" : route.title} · hardened-mcp`;
  }, [route.title, isKit]);

  const Page = route.page;
  const loadingServers = servers.loading && servers.data === null;

  return (
    <PageCtx.Provider value={ctx}>
      {/* In a landmark of their own, so nothing on the page sits outside one (UT4 R3-2). */}
      <nav aria-label="Skip links">
      <a
        href="#main"
        className="sr-only z-[100] rounded-full bg-primary px-4 py-2 font-semibold text-white focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      {/* The sidebar comes first in the page, but a second skip link reaches it straight from the top. */}
      <a
        href="#pages-nav"
        onClick={(e) => {
          e.preventDefault();
          document.querySelector<HTMLElement>("#pages-nav a")?.focus();
        }}
        className="sr-only z-[100] rounded-full bg-primary px-4 py-2 font-semibold text-white focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to the menu
      </a>
      {/* Something is waiting: one Tab from the top, not thirty (UT4). */}
      {(ctx.pendingCount ?? 0) > 0 && nav.path !== "/approvals" && (
        <a
          href={pageHref(nav, "/approvals")}
          onClick={(e) => {
            intercept(e);
            focusPageHeading();
          }}
          className="sr-only z-[100] rounded-full bg-primary px-4 py-2 font-semibold text-white focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
        >
          Skip to what's waiting for you ({ctx.pendingCount})
        </a>
      )}
      </nav>
      <div className="mx-auto flex min-h-dvh max-w-[1680px] gap-4 p-3 lg:gap-5 lg:p-4">
        <aside
          aria-label="Sidebar"
          className="card sticky top-4 hidden h-[calc(100dvh-2rem)] w-[264px] shrink-0 flex-col overflow-hidden rounded-[28px] lg:flex"
        >
          <Sidebar nav={nav} route={isKit ? null : route} pending={ctx.pendingCount} high={ctx.highFindings} />
        </aside>

        <MobileMenu open={menuOpen} onClose={() => setMenuOpen(false)}>
          <Sidebar nav={nav} route={isKit ? null : route} pending={ctx.pendingCount} high={ctx.highFindings} mobile />
        </MobileMenu>

        <div className="flex min-w-0 flex-1 flex-col gap-4 lg:gap-5">
          <TopBar
            nav={nav}
            servers={list}
            active={active}
            tenants={tenants.data ?? null}
            tenant={tenant}
            pending={ctx.pendingCount}
            menuOpen={menuOpen}
            onMenu={() => setMenuOpen(true)}
            scoped={route.scoped && !isKit}
          />

          <main id="main" tabIndex={-1} className="min-w-0 flex-1 px-1 pb-10 outline-none sm:px-2 lg:px-3">
            {servers.error ? (
              <Banner tone="danger" title="The console could not load your toolboxes" role="alert">
                {servers.error}
              </Banner>
            ) : loadingServers ? (
              <LoadingPage />
            ) : (
              <>
                <Banners nav={nav} servers={list} active={active} tenantMissing={tenantMissing} tenants={tenants.data ?? null} />
                {isKit ? (
                  <Suspense fallback={<LoadingPage />}>
                    <Gallery />
                  </Suspense>
                ) : route.scoped && !active ? (
                  <NoGateway nav={nav} />
                ) : (
                  <Suspense fallback={<LoadingPage />}>
                    <Page
                      // A gateway page starts fresh when the gateway or customer
                      // changes. One that is not about a single gateway keeps its
                      // state, so a refreshed list cannot close an open result.
                      key={route.scoped ? `${route.path}|${active?.id ?? ""}|${tenant ?? ""}` : route.path}
                    />
                  </Suspense>
                )}
              </>
            )}
          </main>
        </div>
      </div>
      <CommandPalette nav={nav} servers={usable} active={active} tenant={tenantMissing ? null : tenant} />
    </PageCtx.Provider>
  );
}

/* ------------------------------------------------------------------ sidebar */

function Sidebar({ nav, route, pending, high, mobile = false }: { nav: Nav; route: Route | null; pending: number | null; high: number | null; mobile?: boolean }) {
  const section = (name: Route["section"]) => ROUTES.filter((r) => r.section === name);
  const count = (r: Route) => (r.badge === "pending" ? (pending ?? 0) : r.badge === "high" ? (high ?? 0) : 0);
  const link = (r: Route) => {
    const n = count(r);
    return (
      <li key={r.path}>
        <a
          href={pageHref(nav, r.path)}
          onClick={intercept}
          aria-current={route?.path === r.path ? "page" : undefined}
          className="nav-link"
        >
          <Icon name={r.icon} size={21} className="nav-icon shrink-0" />
          <span className="min-w-0 flex-1 truncate">{r.title}</span>
          <CountBadge count={n} label={r.badge === "pending" ? "waiting" : "serious findings"} />
        </a>
      </li>
    );
  };
  return (
    <div className="flex h-full flex-col px-5 pt-7 pb-5">
      <a href={pageHref(nav, "/")} onClick={intercept} className="flex items-center gap-3 px-2" aria-label="hardened-mcp home">
        <span className="grid h-10 w-10 place-items-center rounded-xl bg-[#2a2623] shadow-[var(--shadow-sm)] ring-1 ring-[var(--faint)]">
          <img src="/brand/mark.svg" alt="" width={30} height={30} />
        </span>
        <span className="text-[19px] font-semibold tracking-[-0.03em]">hardened-mcp</span>
      </a>

      {/* Only the page list scrolls; the card below always shows whole, however short the window. */}
      <nav id={mobile ? undefined : "pages-nav"} aria-label="Pages" className="scrollbar-thin -mx-2 mt-7 flex min-h-0 flex-1 flex-col overflow-y-auto px-2">
        <p className="eyebrow px-3 pb-2">Menu</p>
        <ul className="flex flex-col gap-0.5">{section("menu").map(link)}</ul>
        <p className="eyebrow mt-7 px-3 pb-2">Setup</p>
        <ul className="flex flex-col gap-0.5">{section("setup").map(link)}</ul>
      </nav>

      <div className="shrink-0 pt-5">
        <PromoCard nav={nav} mobile={mobile} />
      </div>
    </div>
  );
}

/** The dark-green card at the foot of the sidebar. */
function PromoCard({ nav, mobile = false }: { nav: Nav; mobile?: boolean }) {
  // Once an app is connected, it offers another one instead of the first (UT3, UT1).
  const clients = useResource(() => connectApi.clients().catch(() => null), []);
  const connected = (clients.data?.clients ?? []).some((c) => c.alreadyAdopted);
  return (
    <section aria-labelledby={mobile ? undefined : "promo-title"} aria-label={mobile ? "Connect your AI apps" : undefined} className="card-hero relative overflow-hidden rounded-[22px] p-4">
      {/* Decorative contour lines, as in the reference. */}
      <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full opacity-30" viewBox="0 0 220 200" preserveAspectRatio="none">
        <g fill="none" stroke="#8fd0ab" strokeWidth="1">
          <path d="M120 0c-10 60 40 90 100 80" />
          <path d="M100 0c-12 75 50 110 120 98" />
          <path d="M80 0c-14 90 60 130 140 118" />
          <path d="M-10 170c60-30 130-10 240 30" />
          <path d="M-10 186c70-26 140-6 240 26" />
        </g>
      </svg>
      <div className="relative">
        <span className="grid h-9 w-9 place-items-center rounded-full bg-white text-green-deep [@media(max-height:820px)]:hidden">
          <Icon name="plug" size={18} strokeWidth={2} />
        </span>
        <h2 id={mobile ? undefined : "promo-title"} className="mt-3 text-[17px] leading-snug font-semibold text-white [@media(max-height:820px)]:mt-0">
          {connected ? "Using another AI app?" : "Connect your AI apps"}
        </h2>
        <p className="mt-1 text-[12.5px] leading-snug text-on-hero-soft">
          {connected ? "Your toolbox works with Claude, Cursor and VS Code too." : "Let Claude, Cursor or VS Code use your toolbox."}
        </p>
        <LinkButton href={pageHref(nav, "/connections", { connect: "1" })} variant="on-hero" size="sm" className="mt-3 w-full">
          {connected ? "Connect another app" : "Connect an app"}
        </LinkButton>
      </div>
    </section>
  );
}

/** Below 1024px the sidebar slides in from the left. */
function MobileMenu({ open, onClose, children }: { open: boolean; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, open, onClose);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="anim-overlay absolute inset-0 bg-[var(--scrim)]" onClick={onClose} aria-hidden />
      <div
        ref={ref}
        id="mobile-menu"
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        className="anim-drawer card absolute inset-y-2 left-2 flex w-[min(300px,calc(100vw-56px))] flex-col overflow-hidden rounded-[24px]"
      >
        <IconButton icon="x" label="Close menu" onClick={onClose} className="absolute top-5 right-4 z-10" size={36} />
        {children}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ top bar */

function TopBar({
  nav,
  servers,
  active,
  tenants,
  tenant,
  pending,
  menuOpen,
  onMenu,
  scoped
}: {
  nav: Nav;
  servers: ServerSummary[];
  active: ServerSummary | null;
  tenants: TenantInfo | null;
  tenant: string | null;
  pending: number | null;
  menuOpen: boolean;
  onMenu: () => void;
  scoped: boolean;
}) {
  const { theme, toggle } = useTheme();
  const isMac = useMemo(() => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent), []);
  return (
    <header className="card flex items-center gap-2 rounded-[24px] p-2.5 sm:gap-3 sm:p-3">
      <IconButton
        icon="menu"
        label="Open menu"
        onClick={onMenu}
        aria-expanded={menuOpen}
        aria-controls="mobile-menu"
        className="lg:hidden"
        variant="soft"
      />

      <button
        type="button"
        onClick={openPalette}
        aria-keyshortcuts="Meta+K Control+K"
        className="flex h-11 min-w-0 flex-1 items-center gap-3 rounded-full bg-sunken/70 px-4 text-left text-[14px] text-soft transition-colors hover:bg-sunken sm:max-w-[400px]"
      >
        <Icon name="search" size={19} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate">
          <span className="sm:hidden">Search</span>
          <span className="max-sm:hidden">Search pages and tools</span>
        </span>
        <kbd aria-hidden className="hidden shrink-0 rounded-md bg-surface px-1.5 py-0.5 font-sans text-[12px] font-semibold text-muted shadow-[var(--shadow-sm)] sm:inline">
          {isMac ? "⌘K" : "Ctrl K"}
        </kbd>
      </button>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        <IconButton
          icon={theme === "dark" ? "sun" : "moon"}
          label={theme === "dark" ? "Use light theme" : "Use dark theme"}
          onClick={toggle}
          variant="soft"
          className="max-sm:hidden"
        />
        <IconButton
          icon="bell"
          label="Waiting for you"
          href={pageHref(nav, "/approvals")}
          variant="soft"
          badge={pending ?? 0}
        />
        {servers.length > 0 && <GatewayPicker nav={nav} servers={servers} active={active} />}
        {active && scoped && tenants?.configured && <CustomerPicker nav={nav} tenants={tenants} tenant={tenant} />}
      </div>
    </header>
  );
}

/**
 * The gateway chip: a status dot, the gateway name and its state, with a
 * native select laid over it. The select keeps keyboard and screen-reader
 * behaviour for free; the chip draws the focus ring through :focus-within.
 */
function GatewayPicker({ nav, servers, active }: { nav: Nav; servers: ServerSummary[]; active: ServerSummary | null }) {
  const state = !active
    ? "No toolbox"
    : active.enforcement === "observe"
      ? "Watch-only"
      : active.running
        ? "Protecting"
        : "Not running";
  const dot = !active ? "bg-[var(--soft)]" : active.enforcement === "observe" ? "bg-bad" : active.running ? "bg-allow" : "bg-approve";
  return (
    <label className="relative flex h-11 max-w-[220px] min-w-0 cursor-pointer items-center gap-2.5 rounded-full border border-faint bg-surface py-1 pr-3 pl-1.5 shadow-[var(--shadow-sm)] transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--focus)] hover:bg-faint">
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-sunken text-muted">
        <Icon name="server" size={17} />
      </span>
      <span className="min-w-0 max-md:hidden">
        <span className="block truncate text-[13.5px] leading-tight font-semibold">{active?.label ?? "Choose toolbox"}</span>
        <span className="flex items-center gap-1.5 text-[12px] leading-tight text-soft">
          <span aria-hidden className={cx("h-1.5 w-1.5 rounded-full", dot)} />
          {state}
        </span>
      </span>
      <Icon name="chevron" size={16} className="shrink-0 text-soft max-md:hidden" />
      <select
        aria-label="Toolbox"
        value={active?.id ?? ""}
        onChange={(e) =>
          // A customer chosen for one gateway means nothing on the next, so it
          // is dropped with the switch rather than carried into a scope it may not name.
          go(withQuery(nav, { server: e.target.value, tenant: null }))
        }
        className="absolute inset-0 cursor-pointer opacity-0"
      >
        {!active && <option value="">Choose toolbox</option>}
        {servers.map((s) => (
          <option key={s.id} value={s.id} disabled={!s.ok}>
            {s.label}
            {s.ok ? "" : " (cannot load)"}
          </option>
        ))}
      </select>
    </label>
  );
}

function CustomerPicker({ nav, tenants, tenant }: { nav: Nav; tenants: TenantInfo; tenant: string | null }) {
  const named = tenants.tenants.filter((t) => t !== "");
  return (
    <label
      className={cx(
        "relative flex h-11 max-w-[180px] min-w-0 cursor-pointer items-center gap-2 rounded-full border bg-surface py-1 pr-3 pl-3 shadow-[var(--shadow-sm)] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--focus)] hover:bg-faint",
        tenant === null ? "border-warn/50" : "border-faint"
      )}
      title={tenants.whyNotAssumed ?? undefined}
    >
      <Icon name="users" size={17} className="shrink-0 text-muted" />
      <span className="min-w-0 max-md:hidden">
        <span className="block text-[11.5px] leading-tight text-soft">Customer</span>
        <span className={cx("block truncate text-[13.5px] leading-tight font-semibold", tenant === null && "text-warn")}>
          {tenant ?? "Choose…"}
        </span>
      </span>
      <Icon name="chevron" size={16} className="shrink-0 text-soft max-md:hidden" />
      <select
        aria-label="Customer"
        value={nav.query.get("tenant") ?? ""}
        onChange={(e) => replace(withQuery(nav, { tenant: e.target.value || null }))}
        className="absolute inset-0 cursor-pointer opacity-0"
      >
        <option value="">{tenants.assumed === null ? "Choose a customer" : `${tenants.assumed} (default)`}</option>
        {named.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </label>
  );
}

/* ------------------------------------------------------------------ banners */

function Banners({
  nav,
  servers,
  active,
  tenantMissing,
  tenants
}: {
  nav: Nav;
  servers: ServerSummary[];
  active: ServerSummary | null;
  tenantMissing: boolean;
  tenants: TenantInfo | null;
}) {
  const broken = servers.filter((s) => !s.ok);
  const watching = active?.enforcement === "observe";
  if (!watching && broken.length === 0 && !tenantMissing && !active?.tenantError) return null;
  return (
    <div className="mb-6 flex flex-col gap-3">
      {watching && (
        /* The one banner that must never be missed: every other page shows
           rules and verdicts that read as protection, and none of it applies. */
        <Banner
          tone="danger"
          role="alert"
          title="Your toolbox is only watching. Nothing is being blocked or asked."
          actions={
            <LinkButton href={pageHref(nav, "/protection", { focus: "mode" })} variant="primary" size="sm" icon="shield">
              Start protecting
            </LinkButton>
          }
        >
          Every call from your AI apps runs, even ones your rules would stop. The log shows what would have happened.
          Tools you turned off stay off.
        </Banner>
      )}
      {broken.map((s) => (
        <Banner
          key={s.id}
          tone="warn"
          title={`“${s.label}” could not be loaded`}
          actions={
            <LinkButton href={pageHref(nav, "/connections")} size="sm">
              Open connections
            </LinkButton>
          }
        >
          {s.error}
        </Banner>
      ))}
      {tenantMissing && (
        <Banner tone="info" title="Choose a customer to see their data">
          This toolbox keeps each customer&rsquo;s approvals and settings apart.
          {tenants?.whyNotAssumed ? ` ${tenants.whyNotAssumed}` : ""} Pick one with the Customer menu at the top.
        </Banner>
      )}
      {active?.tenantError && !tenantMissing && (
        <Banner tone="warn" title="The customer setting could not be read">
          {active.tenantError}
        </Banner>
      )}
    </div>
  );
}

function NoGateway({ nav }: { nav: Nav }) {
  return (
    <Card className="mx-auto mt-6 max-w-2xl">
      <EmptyState
        icon="plug"
        title="No toolbox yet"
        actions={
          <>
            <LinkButton href={pageHref(nav, "/connections", { connect: "1" })} variant="primary" icon="plug">
              Connect an app
            </LinkButton>
            <LinkButton href={pageHref(nav, "/connections", { add: "1" })} icon="plus">
              Add a toolbox
            </LinkButton>
          </>
        }
      >
        A toolbox sits between your AI apps and the tools they use, and decides what runs. Connect an app to set one up,
        or add a toolbox you already run.
      </EmptyState>
    </Card>
  );
}

function LoadingPage() {
  return (
    <div aria-busy="true" aria-label="Loading">
      <Skeleton height={40} width="280px" />
      <div className="mt-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card h-[184px] p-6">
            <Skeleton lines={3} />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * After "Skip to what's waiting for you", focus lands on the page's heading
 * rather than staying at the top of the page (UT4 R3-1). The page loads after
 * the address changes, so this waits for its heading for up to two seconds.
 */
function focusPageHeading(): void {
  const started = Date.now();
  const before = document.querySelector("#main h1");
  const tryFocus = () => {
    const h = document.querySelector<HTMLElement>("#main h1");
    if (h && (h !== before || Date.now() - started > 300)) {
      if (!h.hasAttribute("tabindex")) h.setAttribute("tabindex", "-1");
      h.focus();
      return;
    }
    if (Date.now() - started < 2000) requestAnimationFrame(tryFocus);
  };
  requestAnimationFrame(tryFocus);
}
