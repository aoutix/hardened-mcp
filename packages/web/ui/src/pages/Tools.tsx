import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ToolProtection } from "../api";
import { getToolChanges } from "../api/runtime";
import {
  Banner,
  Button,
  Card,
  EmptyState,
  Icon,
  LinkButton,
  MarkDot,
  PageHeader,
  Segmented,
  Select,
  Skeleton,
  Tabs,
  TextInput,
  cx,
  fmt,
  tabId,
  tabPanelId,
  useResource
} from "../kit";
import { pageHref, replace, withQuery } from "../router";
import { useGateway } from "../shell/PageContext";
import { ChangedTools } from "./tools/ChangedTools";
import { useExposure } from "./tools/exposure";
import { PostureDialog } from "./tools/PostureDialog";
import { ProvisionalTools } from "./tools/ProvisionalTools";
import { PROVISIONAL_TITLE, appNameFor, provisionalBanner } from "./connections/connect-app-words";
import { RuleDialog } from "./tools/RuleDialog";
import { SimpleTools } from "./tools/SimpleTools";
import { ToolDrawer } from "./tools/ToolDrawer";
import { ToolList } from "./tools/ToolList";
import { FILTER_LABEL, FILTERS, bucketOf, effectOf, errorText, isFilter, plainMessage, type VerdictFilter } from "./tools/model";

type View = "all" | "changed";
type EffectFilter = "any" | "read" | "write" | "destructive";
type Look = "simple" | "detailed";

/*
 * Simple or detailed is how this person likes to read the page, not anything
 * about the toolbox, so it is kept in this browser (as the theme is) and never
 * sent to the server. A browser that refuses storage still switches; the
 * choice just doesn't survive a reload. `?list=` in the address wins over the
 * stored choice, so a pasted link opens the view it was copied from.
 */
const LOOK_KEY = "hmcp.tools.look";

function storedLook(): Look {
  try {
    return localStorage.getItem(LOOK_KEY) === "detailed" ? "detailed" : "simple";
  } catch {
    return "simple";
  }
}

function saveLook(look: Look): void {
  try {
    localStorage.setItem(LOOK_KEY, look);
  } catch {
    /* a session without storage switches for as long as it lasts */
  }
}

const DOT: Record<VerdictFilter, "allow" | "approve" | "deny" | "unclassified" | null> = {
  allow: "allow",
  approve: "approve",
  deny: "deny",
  unlabelled: "unclassified",
  off: null,
  changed: null
};

/**
 * Tools: where people decide what their AI is allowed to do.
 *
 * What is open (`?tool=`), which bucket is showing (`?verdict=`) and which tab
 * (`?view=changed`) live in the address bar, so a link pasted into a thread
 * opens the same view, and the ⌘K palette can open a tool's drawer directly.
 */
export function ToolsPage() {
  const { server, serverId, tenant, nav, reload: reloadShell } = useGateway();
  // Slow poll as well as after writes, so a gateway that stops or starts shows up without a reload.
  const protection = useResource(() => api.protection(serverId, tenant), [serverId, tenant], 30_000);
  const changes = useResource(() => getToolChanges(serverId), [serverId], 30_000);
  const [version, setVersion] = useState(0);
  const [query, setQuery] = useState("");
  const [effect, setEffect] = useState<EffectFilter>("any");
  const [ruleFor, setRuleFor] = useState<ToolProtection | null>(null);
  const [posture, setPosture] = useState(false);
  const [savedLook, setSavedLook] = useState<Look>(storedLook);
  const later = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(later.current), []);

  const p = protection.data;
  const selected = nav.query.get("tool");
  const verdictParam = nav.query.get("verdict");
  const filter: VerdictFilter | null = isFilter(verdictParam) ? verdictParam : null;
  const view: View = nav.query.get("view") === "changed" ? "changed" : "all";
  const lookParam = nav.query.get("list");
  const look: Look = lookParam === "detailed" || lookParam === "simple" ? lookParam : savedLook;

  /** Re-read everything this page shows, and the shell's counts. */
  const refresh = () => {
    protection.reload();
    changes.reload();
    setVersion((v) => v + 1);
    reloadShell();
  };
  /*
   * A rule lands in the file at once, but the running gateway adopts it on its
   * own reload, about a second later. Reading straight away would show the old
   * verdict, so read now (the file) and again once the gateway has caught up.
   */
  const refreshSoon = () => {
    refresh();
    clearTimeout(later.current);
    later.current = setTimeout(refresh, 1500);
  };

  const exposure = useExposure({ serverId, tenant, protection: p, onChanged: refresh });

  const tools = useMemo(() => p?.tools ?? [], [p]);
  // What the servers offered when tested on the way in: shown read-only until the toolbox runs and reports its own list.
  const provisional = tools.length === 0 ? (p?.surface.provisional ?? []) : [];
  const configured = useMemo(() => server?.upstreams ?? [], [server]);
  const changedNames = useMemo(() => new Set((changes.data?.changed ?? []).map((c) => c.tool)), [changes.data]);
  const withheldNames = useMemo(
    () => new Set((changes.data?.changed ?? []).filter((c) => c.withheld).map((c) => c.tool)),
    [changes.data]
  );

  const counts = useMemo(() => {
    const c: Record<VerdictFilter, number> = { allow: 0, approve: 0, deny: 0, unlabelled: 0, off: 0, changed: 0 };
    for (const t of tools) {
      c[bucketOf(t)]++;
      if (changedNames.has(t.name)) c.changed++;
    }
    return c;
  }, [tools, changedNames]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tools
      .filter((t) => {
        if (filter === "changed" ? !changedNames.has(t.name) : filter !== null && bucketOf(t) !== filter) return false;
        if (effect !== "any" && effectOf(t) !== effect) return false;
        if (q && !`${t.name} ${t.description} ${t.upstream}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.upstream.localeCompare(b.upstream) || a.name.localeCompare(b.name));
  }, [tools, filter, effect, query, changedNames]);

  const ruleBlocked = !p
    ? null
    : p.surface.neverPublished
      ? "Your toolbox hasn't run yet, so there's no list of its tools to set a rule on. Open your AI app once, then come back."
      : !p.policyWrite.ok
        ? plainMessage(p.policyWrite.why ?? "This toolbox's settings can't be changed from here.")
        : null;

  const changedCount = changes.data?.changed.length ?? 0;
  const setFilter = (f: VerdictFilter | null) => replace(withQuery(nav, { verdict: f }));
  const setView = (v: View) => replace(withQuery(nav, { view: v === "changed" ? v : null }));
  const open = (name: string | null) => replace(withQuery(nav, { tool: name }));
  const setLook = (l: Look) => {
    saveLook(l);
    setSavedLook(l);
    replace(withQuery(nav, { list: l === "detailed" ? l : null }));
  };

  return (
    <>
      <PageHeader
        title="Tools"
        subtitle="Everything your AI can use through your toolbox, and what each one is allowed to do."
        actions={
          <>
            <Button icon="help" onClick={() => setPosture(true)} disabled={!p}>
              What happens to unlabelled tools
            </Button>
            {changedCount > 0 && (
              <Button variant="primary" icon="refresh" onClick={() => setView("changed")}>
                Review changed tools ({changedCount})
              </Button>
            )}
          </>
        }
      />

      {p?.enforcement === "observe" && (
        <div className="mb-5">
          <Banner tone="warn" title="Only watching: every tool runs for now">
            Your toolbox isn't protecting you yet, so nothing below asks you first or is blocked today. The labels say what
            happens once protection is on.
          </Banner>
        </div>
      )}

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <Tabs<View>
          label="Tool views"
          value={view}
          onChange={setView}
          items={[
            // No count while only the test's list is shown: it isn't the toolbox's list yet.
            { id: "all", label: "All tools", count: p && provisional.length === 0 ? tools.length : undefined },
            { id: "changed", label: "Changed tools", count: changedCount }
          ]}
        />
        {view === "all" && provisional.length === 0 && (
          <Segmented<Look>
            label="How to show tools"
            size="sm"
            value={look}
            onChange={setLook}
            options={[
              { value: "simple", label: "Simple" },
              { value: "detailed", label: "Detailed" }
            ]}
          />
        )}
      </div>

      <div role="tabpanel" id={tabPanelId(view)} aria-labelledby={tabId(view)} className="space-y-5">
        {view === "changed" ? (
          <ChangedTools
            serverId={serverId}
            data={changes.data}
            error={changes.error}
            loading={changes.loading}
            reload={changes.reload}
            onAccepted={refresh}
          />
        ) : protection.error && !p ? (
          <Banner
            tone="danger"
            title="The tool list couldn't be loaded"
            actions={
              <Button size="sm" icon="refresh" onClick={protection.reload}>
                Try again
              </Button>
            }
          >
            {errorText(protection.error)}
          </Banner>
        ) : (
          <>
            {p && provisional.length > 0 && (
              <Banner tone="info" title={PROVISIONAL_TITLE}>
                {provisionalBanner(appNameFor(nav.query.get("app")))}
              </Banner>
            )}
            {p && exposure.blocked && provisional.length === 0 && (
              <Banner tone="warn" title={p.surface.neverPublished ? "No tool list yet" : "The toolbox isn't running"}>
                {p.surface.neverPublished
                  ? "This toolbox hasn't reported which tools its connected servers offer. Start it once and they appear here."
                  : `This is the list it reported ${p.surface.publishedAt ? fmt.relativeTime(p.surface.publishedAt) : "last time"}. Start the toolbox to turn tools off or change their rules.`}
              </Banner>
            )}

            {provisional.length > 0 ? (
              <ProvisionalTools tools={provisional} watching={p?.enforcement === "observe"} />
            ) : look === "simple" ? (
              <>
                {/* The default stance covers every server on this toolbox, so it is changed in one place, not per card. */}
                <div className="flex flex-wrap items-center gap-3">
                  <SearchBox value={query} onChange={setQuery} />
                  <LinkButton href={pageHref(nav, "/protection", { focus: "stance" })} icon="sliders">
                    Change how careful to be (all servers)
                  </LinkButton>
                </div>
                <SimpleTools
                  protection={p}
                  tools={tools}
                  query={query}
                  onClearQuery={() => setQuery("")}
                  changed={changedNames}
                  selected={selected}
                  onOpen={open}
                  exposure={exposure}
                  configured={configured}
                  withheld={withheldNames}
                  connectionsHref={pageHref(nav, "/connections")}
                  onPosture={() => setPosture(true)}
                />
              </>
            ) : (
              <Card padded={false}>
                <div className="space-y-4 border-b border-faint p-5 sm:p-6">
                  <div role="group" aria-label="Show tools that" className="flex flex-wrap gap-2">
                    {FILTERS.map((f) => (
                      <Chip
                        key={f}
                        label={FILTER_LABEL[f]}
                        count={p ? counts[f] : null}
                        dot={DOT[f]}
                        icon={f === "off" ? "power" : f === "changed" ? "refresh" : null}
                        on={filter === f}
                        onClick={() => setFilter(filter === f ? null : f)}
                      />
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-3">
                    <SearchBox value={query} onChange={setQuery} />
                    <Select<EffectFilter>
                      aria-label="Show tools by what they do"
                      value={effect}
                      onChange={setEffect}
                      className="w-full sm:w-52"
                      options={[
                        { value: "any", label: "Any kind of tool" },
                        { value: "read", label: "Looks only" },
                        { value: "write", label: "Makes changes" },
                        { value: "destructive", label: "Deletes" }
                      ]}
                    />
                  </div>
                </div>

                <div className="px-5 pt-1 pb-3 sm:px-6">
                  {!p ? (
                    <div className="space-y-5 py-4" aria-busy>
                      {[0, 1, 2, 3].map((i) => (
                        <div key={i} className="flex items-center gap-4">
                          <span className="skeleton h-11 w-11 shrink-0 rounded-full" />
                          <div className="flex-1">
                            <Skeleton lines={2} />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : tools.length === 0 ? (
                    <EmptyState icon="tool" title="No tools yet">
                      {p.surface.neverPublished
                        ? "Start the toolbox once and the tools its connected servers offer will appear here."
                        : "The connected servers on this toolbox don't offer any tools."}
                    </EmptyState>
                  ) : shown.length === 0 ? (
                    <EmptyState
                      icon="search"
                      title="No tools match"
                      compact
                      actions={
                        <Button
                          onClick={() => {
                            setQuery("");
                            setEffect("any");
                            setFilter(null);
                          }}
                        >
                          Clear filters
                        </Button>
                      }
                    >
                      Nothing on this toolbox matches what you picked.
                    </EmptyState>
                  ) : (
                    <>
                      <p className="sr-only" aria-live="polite">
                        {fmt.plural(shown.length, "tool")} shown
                      </p>
                      <ToolList tools={shown} changed={changedNames} selected={selected} onOpen={open} exposure={exposure} />
                    </>
                  )}
                </div>
              </Card>
            )}
          </>
        )}
      </div>

      <ToolDrawer
        name={selected}
        serverId={serverId}
        tenant={tenant}
        protection={p}
        listTool={tools.find((t) => t.name === selected) ?? null}
        version={version}
        nav={nav}
        exposure={exposure}
        ruleBlocked={ruleBlocked}
        onClose={() => open(null)}
        onEditRule={setRuleFor}
        onPosture={() => setPosture(true)}
        onChanged={refreshSoon}
      />

      {ruleFor && (
        <RuleDialog
          key={ruleFor.name}
          open
          serverId={serverId}
          tenant={tenant}
          tool={ruleFor}
          protection={p}
          onClose={() => setRuleFor(null)}
          onSaved={refreshSoon}
        />
      )}

      {p && posture && (
        <PostureDialog
          open
          serverId={serverId}
          tenant={tenant}
          protection={p}
          onClose={() => setPosture(false)}
          onSaved={refreshSoon}
          onReload={protection.reload}
        />
      )}

      {exposure.dialog}
    </>
  );
}

/** The search box, shared by both views so a search survives switching between them. */
function SearchBox({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="relative min-w-0 flex-1 basis-60">
      <Icon name="search" size={18} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-soft" />
      <TextInput
        type="search"
        value={value}
        onChange={onChange}
        placeholder="Search by name or description"
        aria-label="Search tools by name or description"
        className="pl-10"
      />
    </div>
  );
}

/** One summary chip: a count that doubles as a filter. */
function Chip({
  label,
  count,
  dot,
  icon,
  on,
  onClick
}: {
  label: string;
  count: number | null;
  dot: "allow" | "approve" | "deny" | "unclassified" | null;
  icon: "power" | "refresh" | null;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cx(
        "inline-flex h-10 items-center gap-2 rounded-full border-[1.5px] px-4 text-[13.5px] font-semibold transition-colors active:scale-[.98]",
        on ? "border-primary bg-primary text-white" : "border-line text-muted hover:border-[var(--soft)] hover:text-ink"
      )}
    >
      {dot && (on ? <span className="h-2.5 w-2.5 rounded-full bg-white" aria-hidden /> : <MarkDot decision={dot} />)}
      {icon && <Icon name={icon} size={15} strokeWidth={2} />}
      {label}
      <span className={cx("tnum rounded-full px-1.5 text-[12px]", on ? "bg-white/20" : "bg-faint")}>{count ?? "–"}</span>
    </button>
  );
}
