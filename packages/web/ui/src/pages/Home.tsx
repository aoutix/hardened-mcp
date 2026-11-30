import { useMemo } from "react";
import { api, type Approval, type AuditRecord, type ServerProtection, type ToolProtection } from "../api";
import { getProcess, getToolChanges } from "../api/runtime";
import {
  Banner,
  Button,
  Card,
  CapsuleBarChart,
  EffectIcon,
  EmptyState,
  HalfGauge,
  IconButton,
  LinkButton,
  ListRow,
  Pill,
  PageHeader,
  Segmented,
  Skeleton,
  StatCard,
  VerdictPill,
  fmt,
  useResource
} from "../kit";
import { intercept, pageHref, replace, withQuery, type Nav } from "../router";
import { useGateway, useServerName } from "../shell/PageContext";
import { bars, isHomeWindow, WINDOWS, type HomeWindow } from "./home/chart";
import { GatewayCard } from "./home/GatewayCard";
import { actorName, describeRecord, isSettingRecord, plainMessage } from "./home/words";
import { onboardingApi } from "../api/onboarding";
import { STEPS, STEP_LABEL, guideUnfinished, normalise } from "./start/progress";
import { toolWords, whyHeld } from "./approvals/plain";

/**
 * Home: is my AI being protected, what happened, and what needs me.
 *
 * Each card loads on its own, so a slow log read does not hold up the queue
 * and one failing source leaves the rest of the page standing. The queue
 * polls fastest because it is the one thing here a person acts on.
 */
export function HomePage() {
  const { serverId, tenant, nav, reload: reloadShell } = useGateway();
  const q = nav.query.get("window");
  const window: HomeWindow = isHomeWindow(q) ? q : "24h";
  const phrase = WINDOWS.find((w) => w.value === window)!.phrase;

  const metrics = useResource(() => api.metrics(serverId, window, tenant), [serverId, tenant, window], 30_000);
  const pending = useResource(() => api.pending(serverId, tenant, { limit: 50 }), [serverId, tenant], 10_000);
  const protection = useResource(() => api.protection(serverId, tenant), [serverId, tenant]);
  const recent = useResource(
    () => api.audit(serverId, { limit: "5", ...(tenant ? { tenant } : {}) }),
    [serverId, tenant]
  );
  // Someone partway through the guide gets a way back to it from here.
  const guide = useResource(() => onboardingApi.settings().then((s) => normalise(s).onboarding).catch(() => null), []);
  const status = useResource(() => api.status(serverId), [serverId]);
  const verify = useResource(() => api.verify(serverId), [serverId]);
  const changes = useResource(() => getToolChanges(serverId), [serverId]);
  // Only for "can the console start it"; a refusal here just hides that button.
  const process = useResource(() => getProcess(serverId).catch(() => null), [serverId]);

  const refreshAll = () => {
    for (const r of [metrics, pending, protection, recent, status, verify, changes, process]) r.reload();
    reloadShell();
  };

  const m = metrics.data;
  const p = protection.data;
  const waiting = pending.data ?? null;
  const oldest = waiting && waiting.length > 0 ? waiting.reduce((a, b) => (b.createdAt < a.createdAt ? b : a)) : null;
  const watchOnly = p?.enforcement === "observe";
  const href = (path: string, extra: Record<string, string> = {}) => pageHref(nav, path, extra);
  // A console change such as turning protection on is recorded as "(policy)"; it is not a blocked tool.
  // A call to a tool that isn't there was refused for want of a tool, not by protection: said apart from Blocked.
  const noSuchTool = m?.unknownTool ?? 0;
  const blockedMost = m?.refusedTools.find((t) => !isSettingRecord({ tool: t.tool, component: "" }))?.tool ?? null;

  return (
    <>
      <PageHeader
        title="Home"
        subtitle="What your AI apps did through your toolbox, and anything that needs you."
        actions={
          <>
            <LinkButton href={href("/approvals")} variant={waiting && waiting.length > 0 ? "primary" : "secondary"} icon="clock">
              {waiting && waiting.length > 0 ? `Review waiting calls (${waiting.length})` : "Waiting for you"}
            </LinkButton>
            <LinkButton href={href("/safety")} variant="secondary">
              Run safety check
            </LinkButton>
            <IconButton icon="refresh" label="Refresh this page" variant="outline" onClick={refreshAll} />
          </>
        }
      />

      {guide.data && guideUnfinished(guide.data) && (
        <div className="mb-4">
          <Banner
            tone="info"
            title={`Finish setting up: step ${STEPS.indexOf(guide.data.step) + 1} of ${STEPS.length}, ${STEP_LABEL[guide.data.step]}`}
            actions={
              <LinkButton href="/start" size="sm" variant="primary" iconRight="arrow-right">
                Continue the guide
              </LinkButton>
            }
          >
            The guide picks up where you left off.
          </Banner>
        </div>
      )}

      {p && (
        <section aria-label="Protection" className="mb-5">
          {watchOnly ? (
            <>
              <h2 className="display text-[26px] leading-tight">Only watching</h2>
              <p className="mt-1 max-w-3xl text-[14.5px] text-muted">
                Everything your AI does runs and is written down. Nothing asks you first and nothing is blocked.{" "}
                <a href={href("/protection")} onClick={intercept} className="font-semibold underline underline-offset-2">
                  Turn protection on
                </a>
              </p>
            </>
          ) : (
            <>
              {/* Not "You're protected" while nothing runs the toolbox yet: one step is left (UT3). */}
              <h2 className="display text-[26px] leading-tight">
                {(status.data?.running ?? p.runtime.running) ? "You're protected" : "Protection is on"}
              </h2>
              <p className="mt-1 max-w-3xl text-[14.5px] text-muted">
                {!(status.data?.running ?? p.runtime.running) && "It starts when your AI app opens the toolbox. "}
                Reading runs freely, every change asks you first, and anything outside the folders and services you gave it is
                blocked.
              </p>
            </>
          )}
        </section>
      )}

      {m && !m.auditing && (
        <div className="mb-4">
          <Banner
            tone="warn"
            title="The activity log is turned off"
            actions={<LinkButton href={href("/protection")} size="sm">Open protection settings</LinkButton>}
          >
            Nothing is being recorded, so the counts below stay at zero whatever your AI app does.
          </Banner>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          tone="hero"
          title="Allowed"
          value={m ? fmt.num(m.decisions.allow) : "–"}
          loading={metrics.loading && !m}
          sub={metrics.error ? "Could not be counted" : watchOnly ? `ran ${phrase}, in watch-only mode` : `ran ${phrase}`}
          href={href("/activity", { decision: "allow" })}
          hrefLabel="See allowed calls"
        />
        <StatCard
          title="Waiting for you"
          value={waiting ? fmt.num(waiting.length) : "–"}
          loading={pending.loading && !waiting}
          sub={
            pending.error
              ? "Could not be loaded"
              : oldest
                ? `Oldest ${fmt.relativeTime(oldest.createdAt)}`
                : "Nothing is waiting"
          }
          href={href("/approvals")}
          hrefLabel="Review waiting calls"
        />
        <StatCard
          title="Blocked"
          value={m ? fmt.num(m.decisions.deny) : "–"}
          loading={metrics.loading && !m}
          sub={
            metrics.error
              ? "Could not be counted"
              : `${
                  watchOnly
                    ? `would have been blocked ${phrase}`
                    : m && blockedMost
                      ? `${phrase}, most often ${blockedMost}`
                      : phrase
                }${noSuchTool > 0 ? `. Not counted: ${fmt.num(noSuchTool)} asked for a tool that doesn't exist` : ""}`
          }
          href={href("/activity", { decision: "deny" })}
          hrefLabel="See blocked calls"
        />
        <ToolsStat protection={p} loading={protection.loading} error={protection.error} href={href("/tools")} />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-4">
        <Card
          title="Activity"
          className="lg:col-span-2"
          actions={
            <Segmented
              size="sm"
              label="Time window"
              value={window}
              onChange={(v) => replace(withQuery(nav, { window: v === "24h" ? null : v }))}
              options={WINDOWS.map((w) => ({ value: w.value, label: w.label }))}
            />
          }
        >
          {metrics.error && !m ? (
            <Banner tone="danger" title="The activity could not be counted" actions={<Button size="sm" onClick={metrics.reload}>Try again</Button>}>
              {plainMessage(metrics.error)}
            </Banner>
          ) : !m ? (
            <Skeleton height={228} />
          ) : (
            <>
              {/* The kit chart's screen-reader table is wider than a phone; clip it sideways only, so tooltips still show. */}
              <div className="relative overflow-x-clip">
                <CapsuleBarChart data={bars(m, window)} label={`Calls ${phrase}`} height={230} />
              </div>
              <Legend />
              {!m.coverage.complete && (
                <p className="mt-2 text-[12px] text-soft">
                  Counted from the latest {fmt.num(m.coverage.records)} log entries; older calls in this window are not included.
                </p>
              )}
            </>
          )}
        </Card>

        <WaitingCard oldest={oldest} count={waiting?.length ?? null} loading={pending.loading} error={pending.error} retry={pending.reload} href={href("/approvals")} />

        <ToolsCard
          protection={p}
          changed={changes.data?.changed.map((c) => c.tool) ?? []}
          loading={protection.loading}
          error={protection.error}
          retry={protection.reload}
          nav={nav}
        />

        <RecentCard
          records={recent.data?.records ?? null}
          loading={recent.loading}
          error={recent.error}
          retry={recent.reload}
          href={href("/activity")}
        />

        <SettingsGauge protection={p} loading={protection.loading} error={protection.error} retry={protection.reload} />

        <GatewayCard
          serverId={serverId}
          tenant={tenant}
          protection={p}
          status={status.data}
          verify={verify.data}
          changes={changes.data}
          process={process.data}
          connectionsHref={pageHref(nav, "/connections")}
          loading={protection.loading || status.loading}
          onChanged={() => {
            protection.reload();
            status.reload();
            reloadShell();
          }}
        />
      </div>
    </>
  );
}

function Legend() {
  const items = [
    { key: "allow", label: "Ran freely" },
    { key: "approve", label: "Asked you" },
    { key: "deny", label: "Blocked" }
  ];
  return (
    <p className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-muted" aria-hidden>
      {items.map((i) => (
        <span key={i.key} className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: `var(--mark-${i.key})` }} />
          {i.label}
        </span>
      ))}
    </p>
  );
}

function ToolsStat({ protection, loading, error, href }: { protection: ServerProtection | null; loading: boolean; error: string | null; href: string }) {
  const s = protection?.surface;
  // "No tools" and "not told yet" are different claims; only a published list is a count.
  const known = s && !s.neverPublished;
  return (
    <StatCard
      title="Tools protected"
      value={known ? fmt.num(s.toolCount) : "–"}
      loading={loading && !protection}
      sub={
        error
          ? "Could not be loaded"
          : !s
            ? undefined
            : s.neverPublished
              ? "Not known until the toolbox runs"
              : s.unclassifiedCount > 0
                ? `${fmt.num(s.unclassifiedCount)} not labelled yet`
                : s.stale
                  ? "List may be out of date"
                  : "All labelled"
      }
      href={href}
      hrefLabel="See all tools"
    />
  );
}

function WaitingCard({
  oldest,
  count,
  loading,
  error,
  retry,
  href
}: {
  oldest: Approval | null;
  count: number | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
  href: string;
}) {
  const nameOf = useServerName();
  const oldestServer = oldest ? toolWords(oldest.tool).server : null;
  return (
    <Card title="Waiting for you">
      {error && count === null ? (
        <Banner tone="danger" title="The waiting calls could not be loaded" actions={<Button size="sm" onClick={retry}>Try again</Button>}>
          {plainMessage(error)}
        </Banner>
      ) : count === null && loading ? (
        <Skeleton lines={4} />
      ) : !oldest ? (
        <EmptyState icon="check" title="Nothing is waiting for you" compact>
          When a call needs your approval it shows up here.
        </EmptyState>
      ) : (
        <div className="flex h-full flex-col">
          <p className="text-[13px] text-soft">{count && count > 1 ? `Oldest of ${count}` : "One call"}</p>
          <p className="display mt-1 text-[22px] leading-tight text-ok">Your AI app wants to</p>
          <p className="mt-1 text-[16px] font-medium break-words text-ink">
            {toolWords(oldest.tool).label.toLowerCase()}
            {oldestServer && <span className="text-[13px] font-normal text-soft"> · {nameOf(oldestServer)}</span>}
          </p>
          <p className="mt-2 text-[13.5px] text-muted">Waiting {fmt.relativeTime(oldest.createdAt).replace(" ago", "")}</p>
          <p className="mt-1 line-clamp-2 text-[13px] text-soft">{whyHeld(oldest)}</p>
          <div className="mt-5">
            <LinkButton href={href} variant="primary" size="lg" icon="arrow-right" className="w-full justify-center">
              Review now
            </LinkButton>
          </div>
        </div>
      )}
    </Card>
  );
}

/** The tools worth a look first: changed, turned off or unlabelled, then the rest by name. */
function pickTools(tools: ToolProtection[], changed: Set<string>): ToolProtection[] {
  const weight = (t: ToolProtection) =>
    (changed.has(t.name) ? 0 : 8) + (t.exposure.disabled ? 0 : 4) + (t.effect === null ? 0 : 2);
  return [...tools].sort((a, b) => weight(a) - weight(b) || a.name.localeCompare(b.name)).slice(0, 5);
}

const EFFECT_TONE: Record<string, "ok" | "warn" | "bad" | "neutral"> = { read: "ok", write: "warn", destructive: "bad" };

function ToolsCard({
  protection,
  changed,
  loading,
  error,
  retry,
  nav
}: {
  protection: ServerProtection | null;
  changed: string[];
  loading: boolean;
  error: string | null;
  retry: () => void;
  nav: Nav;
}) {
  const changedSet = useMemo(() => new Set(changed), [changed]);
  const nameOf = useServerName();
  const tools = protection ? pickTools(protection.tools, changedSet) : [];
  return (
    <Card title="Tools" actions={<LinkButton href={pageHref(nav, "/tools")} size="sm" variant="secondary">See all tools</LinkButton>}>
      {error && !protection ? (
        <Banner tone="danger" title="The tools could not be loaded" actions={<Button size="sm" onClick={retry}>Try again</Button>}>
          {plainMessage(error)}
        </Banner>
      ) : !protection && loading ? (
        <Skeleton lines={5} height={18} />
      ) : tools.length === 0 ? (
        <EmptyState icon="tool" title="No tools listed yet" compact>
          {protection?.surface.neverPublished ? "The tool list appears once your AI app has started the toolbox." : "This toolbox has no tools."}
        </EmptyState>
      ) : (
        <div className="-my-1">
          {tools.map((t) => {
            const flag = changedSet.has(t.name) ? "Changed" : t.exposure.disabled ? "Turned off" : null;
            const tone = EFFECT_TONE[t.effect ?? ""] ?? "neutral";
            return (
              <ListRow
                key={t.name}
                href={pageHref(nav, "/tools", { tool: t.name })}
                leading={
                  <span
                    className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${
                      tone === "ok" ? "bg-ok-tint" : tone === "warn" ? "bg-warn-tint" : tone === "bad" ? "bg-bad-tint" : "bg-sunken"
                    }`}
                  >
                    <EffectIcon effect={t.effect} />
                  </span>
                }
                title={
                  <span className="text-[13.5px] break-words" title={t.name}>
                    {shortTool(t.name)}
                  </span>
                }
                sub={
                  // Under the name rather than beside it: tool names are long and the card is narrow.
                  <span className="mt-1 flex flex-wrap items-center gap-1.5">
                    {serverOf(t.name) && <span className="text-[12px] text-soft">{nameOf(serverOf(t.name)!)}</span>}
                    {t.exposure.disabled ? <Pill tone="bad" icon="power">Turned off</Pill> : <VerdictPill decision={t.verdict.kind} />}
                    {flag === "Changed" && <Pill tone="warn" icon="warning">Changed</Pill>}
                  </span>
                }
              />
            );
          })}
        </div>
      )}
    </Card>
  );
}

function RecentCard({
  records,
  loading,
  error,
  retry,
  href
}: {
  records: AuditRecord[] | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
  href: string;
}) {
  return (
    <Card title="Recent activity" className="lg:col-span-2" actions={<LinkButton href={href} size="sm" variant="secondary">See all activity</LinkButton>}>
      {error && !records ? (
        <Banner tone="danger" title="The activity log could not be read" actions={<Button size="sm" onClick={retry}>Try again</Button>}>
          {plainMessage(error)}
        </Banner>
      ) : !records && loading ? (
        <Skeleton lines={5} height={18} />
      ) : !records || records.length === 0 ? (
        <EmptyState icon="activity" title="No activity yet" compact>
          Calls your AI app makes through your toolbox are listed here.
        </EmptyState>
      ) : (
        <div className="-my-1">
          {records.map((r) => {
            const d = describeRecord(r);
            const who = actorName(r.actor, r.component);
            return (
              <ListRow
                key={`${r.seq}-${r.id}`}
                icon={r.actor === "gateway" ? "shield" : r.component === "hmcp-web" ? "user" : "activity"}
                iconTone={d.outcome.tone === "bad" ? "bad" : d.outcome.tone === "warn" ? "warn" : "neutral"}
                title={who}
                wrapSub
                sub={
                  <>
                    {d.verb}
                    {d.tool && (
                      <>
                        {" "}
                        <span className="text-ink" title={d.tool}>{toolWords(d.tool).label.toLowerCase()}</span>
                      </>
                    )}
                    <span className="text-soft"> · {fmt.relativeTime(r.ts)}</span>
                  </>
                }
                trailing={<Pill tone={d.outcome.tone}>{d.outcome.label}</Pill>}
              />
            );
          })}
        </div>
      )}
    </Card>
  );
}

function SettingsGauge({
  protection,
  loading,
  error,
  retry
}: {
  protection: ServerProtection | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}) {
  const counts = useMemo(() => {
    const c = { allow: 0, approve: 0, deny: 0, unlabelled: 0 };
    for (const t of protection?.tools ?? []) {
      // A tool nobody labelled is its own answer, whatever the fallback does to it.
      if (t.effect === null && !t.exposure.disabled) c.unlabelled++;
      else c[t.verdict.kind]++;
    }
    return c;
  }, [protection]);
  const total = counts.allow + counts.approve + counts.deny + counts.unlabelled;

  return (
    <Card title="How your tools are set">
      {error && !protection ? (
        <Banner tone="danger" title="The tool settings could not be loaded" actions={<Button size="sm" onClick={retry}>Try again</Button>}>
          {plainMessage(error)}
        </Banner>
      ) : !protection && loading ? (
        <Skeleton height={200} />
      ) : total === 0 ? (
        <EmptyState icon="sliders" title="No tools to show" compact>
          Once the toolbox lists its tools, this shows how many run freely, ask you first or are blocked.
        </EmptyState>
      ) : (
        <HalfGauge
          label={`${counts.allow} tools run freely, ${counts.approve} ask you first, ${counts.deny} are blocked, ${counts.unlabelled} not labelled yet.`}
          // The number says what the biggest part of the arc shows, so the two never disagree.
          center={String(counts.allow)}
          caption={`of ${total} run freely`}
          segments={[
            { label: "Runs freely", value: counts.allow, mark: "allow" },
            { label: "Asks you first", value: counts.approve, mark: "approve" },
            { label: "Blocked", value: counts.deny, mark: "deny" },
            ...(counts.unlabelled > 0 ? [{ label: "Not labelled", value: counts.unlabelled, mark: "unclassified" as const }] : [])
          ]}
        />
      )}
    </Card>
  );
}

/** "filesystem__read_text_file" → "read_text_file"; the server is shown beside it. */
function shortTool(name: string): string {
  const cut = name.indexOf("__");
  return cut > 0 ? name.slice(cut + 2) : name;
}

function serverOf(name: string): string | null {
  const cut = name.indexOf("__");
  return cut > 0 ? name.slice(0, cut) : null;
}
