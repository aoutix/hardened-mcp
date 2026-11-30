import { useCallback, useEffect, useRef, useState } from "react";
import { api, type PolicyRule } from "../api";
import { getProcess, restartGateway } from "../api/runtime";
import {
  Banner,
  Button,
  Card,
  PageHeader,
  Select,
  Skeleton,
  StatCard,
  cx,
  fmt,
  useResource,
  useToast,
} from "../kit";
import { replace, withQuery } from "../router";
import { useGateway } from "../shell/PageContext";
import { HighlightCtx } from "./protection/controls";
import { FileEditorSection } from "./protection/FileEditor";
import { RulesSection } from "./protection/Rules";
import {
  AskingSection,
  BudgetSection,
  ChecksSection,
  CustomersSection,
  LogSection,
  ModeSection,
  NetworkSection,
  ResultsSection,
  StanceSection,
} from "./protection/Sections";
import { WriterProvider, plainError } from "./protection/writer";

/**
 * The page's sections, in order, for the nav, `?focus=` and `?section=`.
 * The ids are a contract: other pages (Safety, Home) link to them.
 */
const SECTIONS = [
  { id: "mode", label: "Mode" },
  { id: "stance", label: "How careful the toolbox is" },
  { id: "approvals", label: "How you're asked" },
  { id: "results", label: "What tools send back" },
  { id: "network", label: "Network limits" },
  { id: "customers", label: "Customers" },
  { id: "activity-log", label: "Activity log" },
  { id: "tool-limit", label: "Tool limit" },
  { id: "rules", label: "Rules" },
  { id: "checks", label: "How each call is checked" },
  { id: "file", label: "Edit settings file" },
] as const;

const reducedMotion = () =>
  typeof matchMedia !== "undefined" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Every policy setting, editable and explained.
 *
 * Writes go through `WriterProvider`, which owns the digest each write must
 * return (from `policyWrite.digest`, then from each write's own result), the
 * loosening confirmation and the stale-digest prompt.
 */
export function ProtectionPage() {
  const { serverId, tenant, nav, reload: reloadShell } = useGateway();
  const protection = useResource(
    () => api.protection(serverId, tenant),
    [serverId, tenant],
    15_000,
  );
  // The parsed policy (full rules, for editing) and the digest the running gateway announced.
  const policy = useResource(
    () => api.policy(serverId, tenant),
    [serverId, tenant],
    5_000,
  );
  const p = protection.data;

  const digestRef = useRef("");
  useEffect(() => {
    if (p) digestRef.current = p.policyWrite.digest;
  }, [p]);

  // Right after a write the running gateway is a moment behind; that is not drift.
  const [lastWrite, setLastWrite] = useState(0);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const reloadAll = useCallback(() => {
    protection.reload();
    policy.reload();
    reloadShell();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [protection.reload, policy.reload, reloadShell]);
  const onWritten = () => {
    setLastWrite(Date.now());
    protection.reload();
    policy.reload();
    timers.current.push(
      window.setTimeout(reloadAll, 1500),
      window.setTimeout(() => setLastWrite(0), 4000),
    );
  };

  /* -------------------------------------------------- focus and section nav */
  // `?focus=` (Home's mode link) and `?section=` (the Safety page's fix links) mean the same thing.
  const focus = nav.query.get("focus") ?? nav.query.get("section");
  const [highlight, setHighlight] = useState<string | null>(null);
  const jump = useCallback((id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({
      behavior: reducedMotion() ? "auto" : "smooth",
      block: "start",
    });
    setHighlight(id);
    window.setTimeout(() => setHighlight((h) => (h === id ? null : h)), 2200);
  }, []);
  const loaded = p !== null;
  useEffect(() => {
    if (focus && loaded) requestAnimationFrame(() => jump(focus));
  }, [focus, loaded, jump]);
  const go = (id: string) => {
    jump(id);
    replace(withQuery(nav, { focus: id, section: null }));
  };

  const [current, setCurrent] = useState<string>("mode");
  useEffect(() => {
    if (!loaded || typeof IntersectionObserver === "undefined") return;
    const seen = new Map<string, boolean>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) seen.set(e.target.id, e.isIntersecting);
        const first = SECTIONS.find((s) => seen.get(s.id));
        if (first) setCurrent(first.id);
      },
      { rootMargin: "-10% 0px -60% 0px" },
    );
    for (const s of SECTIONS) {
      const el = document.getElementById(s.id);
      if (el) io.observe(el);
    }
    return () => io.disconnect();
  }, [loaded]);

  /* ------------------------------------------------------------- render */
  if (protection.error && !p) {
    return (
      <>
        <PageHeader
          title="Protection settings"
          subtitle="How this toolbox decides what your AI may do."
        />
        <Banner
          tone="danger"
          title="The settings could not be loaded"
          role="alert"
          actions={
            <Button onClick={protection.reload} icon="refresh">
              Try again
            </Button>
          }
        >
          {plainError(protection.error)}
        </Banner>
      </>
    );
  }
  if (!p) {
    return (
      <>
        <PageHeader
          title="Protection settings"
          subtitle="How this toolbox decides what your AI may do."
        />
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <StatCard key={i} title=" " value="" loading />
          ))}
        </div>
        <div className="mt-5 space-y-5">
          {[0, 1].map((i) => (
            <Card key={i}>
              <Skeleton height={22} width="30%" />
              <div className="mt-5">
                <Skeleton lines={4} height={16} />
              </div>
            </Card>
          ))}
        </div>
      </>
    );
  }

  const w = p.policyWrite;
  const running = policy.data?.runningDigest ?? null;
  const drift = running !== null && running !== w.digest && lastWrite === 0;
  const reloadsLive = w.ok && !w.why;
  const full =
    (policy.data?.policy as { rules?: PolicyRule[] } | undefined)?.rules ??
    null;
  const protecting = p.enforcement === "enforce";

  return (
    <WriterProvider
      serverId={serverId}
      tenant={tenant}
      canWrite={w.ok}
      canLoosen={w.overrides}
      digestRef={digestRef}
      reloadsLive={reloadsLive}
      onWritten={onWritten}
      onReload={reloadAll}
    >
      <PageHeader
        title="Protection settings"
        subtitle="How this toolbox decides what your AI may do."
        meta={
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[13px] text-soft">
            Settings file
            <code className="mono text-[12px] break-all text-soft">
              {w.path ??
                p.runtime.policyPath ??
                "inside the toolbox's configuration"}
            </code>
          </span>
        }
        actions={
          <Button
            icon="refresh"
            onClick={reloadAll}
            loading={protection.loading && policy.loading}
          >
            Reload settings
          </Button>
        }
      />

      <div className="mb-5 space-y-3">
        {drift && <DriftBanner serverId={serverId} />}
        {!w.ok && (
          <Banner
            tone="info"
            title="These settings can't be changed from the console"
          >
            {/inline/.test(w.why ?? "")
              ? "They are written inside the toolbox's own configuration rather than in a separate file, so the console can show them but not change them. Everything below is read-only."
              : /policy_writes/.test(w.why ?? "")
                ? "Whoever set up this toolbox chose that its settings change only when they update it, never from the console. Everything below is read-only."
                : `${plainError(w.why ?? "The settings file can't be written.")} Everything below is read-only.`}
          </Banner>
        )}
        {w.ok && !w.overrides && (
          <Banner
            tone="info"
            title="The console can only make these settings stricter"
          >
            Whoever set up this toolbox allows tightening from here, but not
            loosening. A change that lets more through has to be made by them.
          </Banner>
        )}
        {w.ok && w.why && (
          <Banner tone="info" title="Changes apply when the toolbox restarts">
            This toolbox is set not to re-read its settings while running, so
            anything you save here takes effect the next time it starts.
          </Banner>
        )}
        {protection.error && (
          <Banner
            tone="warn"
            actions={
              <Button size="sm" onClick={protection.reload}>
                Try again
              </Button>
            }
          >
            The latest settings could not be loaded, so this page may be out of
            date. {plainError(protection.error)}
          </Banner>
        )}
      </div>

      <div className="mb-5 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatCard
          title="Protection"
          tone={protecting ? "hero" : "plain"}
          value={protecting ? "On" : "Off"}
          sub={
            protecting
              ? "Protecting: your rules are applied"
              : "Watch-only: nothing is blocked"
          }
        />
        <StatCard
          title="Rules"
          value={fmt.num(p.rules.length)}
          sub="Checked from the top; first match decides"
        />
        <StatCard
          title="Tools shown"
          value={`${p.toolBudget.enabled}/${p.toolBudget.budget}`}
          sub={
            p.toolBudget.ok ? "Within your tool limit" : "Over your tool limit"
          }
        />
        <StatCard
          title="Activity log"
          value={p.audit.enabled ? "On" : "Off"}
          sub={
            !p.audit.enabled
              ? "Calls are not being recorded"
              : p.audit.verify.ok
                ? `Intact · ${fmt.plural(p.audit.verify.count, "entry", "entries")}`
                : "Problems found"
          }
        />
      </div>

      <div className="xl:grid xl:grid-cols-[200px_minmax(0,1fr)] xl:gap-6">
        <nav aria-label="Sections" className="mb-5 xl:mb-0">
          <div className="xl:hidden">
            <label
              className="mb-1.5 block text-[13px] font-semibold"
              htmlFor="protection-jump"
            >
              Jump to section
            </label>
            <Select
              id="protection-jump"
              value={current}
              onChange={go}
              options={SECTIONS.map((s) => ({ value: s.id, label: s.label }))}
            />
          </div>
          <ul className="sticky top-4 hidden space-y-0.5 xl:block">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  aria-current={current === s.id ? "location" : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    go(s.id);
                  }}
                  className={cx(
                    "block rounded-full px-3.5 py-2 text-[13.5px] transition-colors",
                    current === s.id
                      ? "bg-surface font-semibold text-ink shadow-[var(--shadow-sm)]"
                      : "text-soft hover:text-ink",
                  )}
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <HighlightCtx.Provider value={highlight}>
          <div className="min-w-0 space-y-5">
            <ModeSection p={p} nav={nav} />
            <StanceSection p={p} />
            <AskingSection p={p} />
            <ResultsSection p={p} />
            <NetworkSection p={p} />
            <CustomersSection p={p} />
            <LogSection p={p} nav={nav} />
            <BudgetSection p={p} />
            <RulesSection
              p={p}
              full={full}
              fullError={policy.error && !policy.data ? policy.error : null}
            />
            <ChecksSection p={p} />
            <FileEditorSection live={p.surface.live} />
          </div>
        </HighlightCtx.Provider>
      </div>
    </WriterProvider>
  );
}

/**
 * The running gateway is enforcing something other than the file. Offers a
 * restart when this console runs the gateway, and says which app to restart
 * when one of the AI apps does.
 */
function DriftBanner({ serverId }: { serverId: string }) {
  const toast = useToast();
  const proc = useResource(() => getProcess(serverId), [serverId]);
  const [busy, setBusy] = useState(false);
  const managed = proc.data?.managed && proc.data.state === "running";
  return (
    <Banner
      tone="warn"
      role="status"
      title="The toolbox is still using an older version of these settings"
      actions={
        managed && (
          <Button
            size="sm"
            icon="refresh"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await restartGateway(serverId);
                toast.show(
                  "ok",
                  "Toolbox restarted with the current settings.",
                );
              } catch (e) {
                toast.show("bad", plainError((e as Error).message));
              } finally {
                setBusy(false);
              }
            }}
          >
            Restart toolbox
          </Button>
        )
      }
    >
      It picks up changes within a second; if this stays, the file may have an
      error. The activity log, customers, what tools send back,
      changed-tool handling and the tool limit only change when the toolbox
      restarts
      {proc.data?.externallyRunning
        ? ", and an AI app is running it, so restart that app."
        : "."}
    </Banner>
  );
}
