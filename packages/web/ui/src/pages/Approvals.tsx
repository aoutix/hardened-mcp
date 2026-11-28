import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type Approval, type Grant } from "../api";
import {
  Banner,
  Button,
  Card,
  EmptyState,
  IconButton,
  LinkButton,
  PageHeader,
  Pill,
  Skeleton,
  StatCard,
  Table,
  Tabs,
  TextArea,
  Dialog,
  fmt,
  tabId,
  tabPanelId,
  useResource,
  useToast,
  type Column
} from "../kit";
import { pageHref, replace, withQuery } from "../router";
import { useGateway } from "../shell/PageContext";
import { PendingCard } from "./approvals/PendingCard";
import { countdown, stripCli, toolWords, untilWords, useNow } from "./approvals/plain";

type TabKey = "waiting" | "history";

/** How this gateway asks, in a sentence; `approvals.mode` from the policy. */
const MODE_WORDS: Record<string, string> = {
  elicit: "On this toolbox your AI app asks you in its own window, so calls usually do not wait here.",
  cli: "On this toolbox every call that needs your OK waits here until you answer it.",
  both: "Your AI app asks you in its own window when it can. When it cannot, the call waits here.",
  deny: "On this toolbox calls that would need your OK are blocked instead, so nothing waits here."
};

/**
 * "Waiting for you": calls the gateway paused until a person decides.
 *
 * Polled every 2s because an agent is waiting on the other end. Listed oldest
 * first, so the call that has waited longest (and runs out soonest) is on
 * top. A call whose time ran out is dropped on the next tick of the clock
 * rather than the next poll, so nobody approves something already gone.
 */
export function ApprovalsPage() {
  const { serverId, tenant, nav, reload: reloadShell } = useGateway();
  const toast = useToast();
  const now = useNow(1000);

  const pending = useResource(() => api.pending(serverId, tenant), [serverId, tenant], 2000);
  const history = useResource(() => api.approvals(serverId, tenant, { limit: 200 }), [serverId, tenant], 15_000);
  const meta = useResource(() => api.redaction(), []);
  const protection = useResource(() => api.protection(serverId, tenant), [serverId, tenant], 30_000);

  // `?id=` comes from an activity log entry. A call no longer waiting is
  // looked for in the history instead.
  const focusId = nav.query.get("id");
  const focusWaiting = focusId !== null && (pending.data ?? []).some((a) => a.id === focusId);
  const tab: TabKey =
    nav.query.get("tab") === "history" || (focusId !== null && pending.data !== null && !focusWaiting)
      ? "history"
      : "waiting";
  const setTab = (t: TabKey) => replace(withQuery(nav, { tab: t === "waiting" ? null : t }));

  const waiting = useMemo(
    () => [...(pending.data ?? [])].filter((a) => a.expiresAt > now).sort((a, b) => a.createdAt - b.createdAt),
    [pending.data, now]
  );
  const decided = useMemo(
    () =>
      (history.data ?? [])
        .filter((a) => a.state !== "pending")
        .sort((a, b) => (b.decidedAt ?? b.expiresAt) - (a.decidedAt ?? a.expiresAt)),
    [history.data]
  );

  /* Bulk mode. A selection only ever holds ids still waiting, so a poll that
     lands mid-review cannot point the buttons at a call that has gone. */
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const live = new Set(waiting.map((a) => a.id));
  const chosen = picked.filter((id) => live.has(id));
  const [confirm, setConfirm] = useState<"granted" | "denied" | null>(null);
  const [bulkNote, setBulkNote] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);

  const [remembered, setRemembered] = useState<{ grant: Grant; tool: string } | null>(null);

  /*
   * After a decision the card unmounts, and focus would drop to the page
   * body. Move it to the next waiting call's heading, or to "Nothing is
   * waiting" when that was the last one.
   */
  const refocus = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!refocus.current || pending.data === null) return;
    refocus.current = false;
    const next = listRef.current?.querySelector<HTMLElement>("article h3[tabindex]");
    (next ?? emptyRef.current)?.focus();
  }, [pending.data]);

  const refresh = () => {
    pending.reload();
    history.reload();
    protection.reload();
    reloadShell();
  };

  /**
   * Decides the selection one call at a time. There is no bulk endpoint: each
   * call keeps its own decision and its own activity-log entry, and a failure
   * part-way leaves the rest decided, so the toast names both halves.
   */
  async function decideChosen(state: "granted" | "denied") {
    setBulkBusy(true);
    let done = 0;
    let gone = 0;
    const failed: string[] = [];
    for (const id of chosen) {
      try {
        await api.decide(serverId, id, state, bulkNote.trim(), tenant);
        done++;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || err.status === 404)) gone++;
        else failed.push(stripCli((err as Error).message));
      }
    }
    setBulkBusy(false);
    setConfirm(null);
    setBulkNote("");
    setPicked([]);
    setSelecting(false);
    refresh();
    const verb = state === "granted" ? "Approved" : "Denied";
    const parts = [`${verb} ${fmt.plural(done, "call")}.`];
    if (gone) parts.push(`${fmt.plural(gone, "call")} had already been answered or ran out of time.`);
    if (failed.length) parts.push(`${failed.length} failed: ${failed[0]}`);
    toast.show(failed.length ? "bad" : gone ? "warn" : "ok", parts.join(" "));
  }

  const approvals = protection.data?.approvals;
  const modeWords = approvals ? MODE_WORDS[approvals.mode] : undefined;
  const soonest = waiting.reduce<number | null>((m, a) => (m === null || a.expiresAt < m ? a.expiresAt : m), null);
  const oldest = waiting[0];

  return (
    <>
      <PageHeader
        title="Waiting for you"
        subtitle="Your AI wanted to do these things. Nothing happens until you decide."
        actions={
          <Button
            variant={selecting ? "primary" : "secondary"}
            icon={selecting ? "x" : "list"}
            aria-pressed={selecting}
            disabled={!selecting && waiting.length < 2}
            onClick={() => {
              setSelecting((s) => !s);
              setPicked([]);
            }}
          >
            {selecting ? "Stop selecting" : "Select several"}
          </Button>
        }
      />

      <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
        <StatCard
          tone="hero"
          title="Waiting now"
          loading={pending.data === null && !pending.error}
          value={waiting.length}
          sub={oldest ? `Oldest asked ${fmt.relativeTime(oldest.createdAt, now)}` : "Nothing needs you"}
        />
        {/* On a phone the calls themselves come first; these two are context. */}
        <div className="contents max-sm:hidden">
        <StatCard
          title="Expires next"
          loading={pending.data === null && !pending.error}
          value={soonest === null ? "None" : countdown(soonest - now)}
          sub={soonest === null ? "Nothing is waiting" : "A request nobody answers doesn't run"}
        />
        <StatCard
          title="Pre-approvals in use"
          loading={protection.data === null && !protection.error}
          value={approvals?.activeGrantCount ?? "–"}
          sub="Calls they cover skip this page"
          href={pageHref(nav, "/pre-approvals")}
          hrefLabel="Open pre-approvals"
        />
        </div>
      </div>

      <div className="mt-6 space-y-4">
        {approvals && approvals.pendingElsewhere > 0 && (
          <Banner tone="info" title={`${fmt.plural(approvals.pendingElsewhere, "call")} ${approvals.pendingElsewhere === 1 ? "is" : "are"} waiting for a different customer`}>
            Choose that customer at the top of the page to answer {approvals.pendingElsewhere === 1 ? "it" : "them"}.
          </Banner>
        )}
        {remembered && (
          <Banner
            tone="ok"
            title="Pre-approval created"
            role="status"
            actions={
              <>
                <LinkButton size="sm" variant="secondary" href={pageHref(nav, "/pre-approvals", { grant: remembered.grant.id })}>
                  Open pre-approval
                </LinkButton>
                <IconButton icon="x" label="Dismiss message" size={32} onClick={() => setRemembered(null)} />
              </>
            }
          >
            Calls like this one to {toolWords(remembered.tool).label} won't ask until {untilWords(remembered.grant.expiresAt)}
            {remembered.grant.maxUses !== null ? `, for up to ${fmt.plural(remembered.grant.maxUses, "call")}` : ""}.
          </Banner>
        )}
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <Tabs<TabKey>
          label="Calls"
          value={tab}
          onChange={setTab}
          items={[
            { id: "waiting", label: "Waiting", count: waiting.length },
            { id: "history", label: "Decided earlier", count: decided.length }
          ]}
        />
        {tab === "waiting" && waiting.length > 0 && (
          <p className="text-[13px] text-soft">Oldest first: the call at the top runs out soonest.</p>
        )}
      </div>

      <div role="tabpanel" id={tabPanelId(tab)} aria-labelledby={tabId(tab)} className="mt-5">
        {tab === "waiting" ? (
          <>
            {selecting && waiting.length > 0 && (
              <Card className="mb-5" padded={false}>
                <div className="flex flex-wrap items-center gap-3 px-5 py-4">
                  <p className="min-w-0 flex-1 text-[14px]">
                    <span className="tnum font-semibold">{chosen.length}</span> of {fmt.plural(waiting.length, "call")} selected
                  </p>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPicked(chosen.length === waiting.length ? [] : waiting.map((a) => a.id))}
                  >
                    {chosen.length === waiting.length ? "Clear selection" : "Select all"}
                  </Button>
                  <Button size="sm" variant="primary" icon="check" disabled={chosen.length === 0} onClick={() => setConfirm("granted")}>
                    Approve all
                  </Button>
                  <Button size="sm" variant="secondary" icon="x" disabled={chosen.length === 0} onClick={() => setConfirm("denied")}>
                    Deny all
                  </Button>
                </div>
              </Card>
            )}

            {pending.error && (
              <div className="mb-5">
                <Banner
                  tone="danger"
                  title="Could not load the calls waiting for you"
                  role="alert"
                  actions={
                    <Button size="sm" icon="refresh" onClick={pending.reload}>
                      Try again
                    </Button>
                  }
                >
                  {stripCli(pending.error)}
                </Banner>
              </div>
            )}

            {pending.data === null ? (
              !pending.error && (
                <div className="grid gap-5 xl:grid-cols-2">
                  {[0, 1].map((i) => (
                    <Card key={i}>
                      <Skeleton height={22} width="45%" />
                      <div className="mt-5">
                        <Skeleton lines={4} />
                      </div>
                    </Card>
                  ))}
                </div>
              )
            ) : waiting.length === 0 ? (
              <Card>
                <div ref={emptyRef} tabIndex={-1} className="outline-none">
                <EmptyState
                  icon="inbox"
                  title="Nothing is waiting for you."
                  actions={
                    <>
                      <Button variant="secondary" onClick={() => setTab("history")}>
                        Show decided calls
                      </Button>
                      <LinkButton variant="secondary" href={pageHref(nav, "/pre-approvals")}>
                        Manage pre-approvals
                      </LinkButton>
                    </>
                  }
                >
                  When your AI tries something that needs your OK, it appears here and this page updates by itself.{" "}
                  {modeWords}
                </EmptyState>
                </div>
              </Card>
            ) : (
              <div ref={listRef} className="grid items-start gap-5 xl:grid-cols-2">
                {waiting.map((a) => (
                  <div key={a.id} className={a.id === focusId ? "rounded-[22px] ring-2 ring-[var(--focus)] ring-offset-2 ring-offset-[var(--bg)]" : undefined}>
                  <PendingCard
                    approval={a}
                    meta={meta.data}
                    now={now}
                    serverId={serverId}
                    tenant={tenant}
                    selecting={selecting}
                    selected={selecting && chosen.includes(a.id)}
                    onSelect={(on) => setPicked((p) => (on ? [...new Set([...p, a.id])] : p.filter((x) => x !== a.id)))}
                    locked={bulkBusy}
                    onDecided={() => {
                      // The card goes away; put focus somewhere that makes sense.
                      refocus.current = true;
                      refresh();
                    }}
                    onRemembered={(grant, tool) => setRemembered({ grant, tool })}
                  />
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <History rows={decided} error={history.error} loading={history.data === null} retry={history.reload} now={now} focusId={focusId} />
        )}
      </div>

      <Dialog
        open={confirm !== null}
        onClose={() => !bulkBusy && setConfirm(null)}
        dismissable={!bulkBusy}
        title={confirm === "granted" ? `Approve ${fmt.plural(chosen.length, "call")}?` : `Deny ${fmt.plural(chosen.length, "call")}?`}
        description={
          confirm === "granted"
            ? "Each call runs with exactly the inputs shown on its card. Nothing else is approved."
            : "None of these calls will run. Your AI is told they were denied."
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(null)} disabled={bulkBusy}>
              Go back
            </Button>
            <Button
              variant={confirm === "granted" ? "primary" : "danger"}
              loading={bulkBusy}
              onClick={() => confirm && decideChosen(confirm)}
            >
              {confirm === "granted" ? "Approve all" : "Deny all"}
            </Button>
          </>
        }
      >
        <ul className="mb-4 max-h-48 space-y-1 overflow-y-auto text-[14px]">
          {waiting
            .filter((a) => chosen.includes(a.id))
            .map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium">{toolWords(a.tool).label}</span>
                <code className="mono text-[12px] text-soft">{a.tool}</code>
              </li>
            ))}
        </ul>
        <TextArea value={bulkNote} onChange={setBulkNote} rows={2} aria-label="Note for the activity log, for every selected call" placeholder="Note for the activity log (optional)" />
      </Dialog>
    </>
  );
}

function resultPill(a: Approval) {
  if (a.decidedBy?.startsWith("standing-grant:")) {
    return (
      <Pill tone="ok" icon="key">
        Let through by a pre-approval
      </Pill>
    );
  }
  if (a.state === "granted" || a.state === "used") {
    return (
      <Pill tone="ok" icon="check">
        Approved
      </Pill>
    );
  }
  if (a.state === "denied") {
    return (
      <Pill tone="bad" icon="x">
        Denied
      </Pill>
    );
  }
  if (a.state === "expired") {
    return (
      <Pill tone="neutral" icon="clock">
        Expired
      </Pill>
    );
  }
  return <Pill>{a.state}</Pill>;
}

function decider(a: Approval) {
  if (!a.decidedBy) return <span className="text-soft">{a.state === "expired" ? "Nobody answered" : "Not recorded"}</span>;
  if (a.decidedBy.startsWith("standing-grant:")) {
    return (
      <span>
        Pre-approval <code className="mono text-[12px] text-soft">{a.decidedBy.slice("standing-grant:".length)}</code>
      </span>
    );
  }
  return a.decidedBy;
}

function History({
  rows,
  error,
  loading,
  retry,
  now,
  focusId
}: {
  rows: Approval[];
  error: string | null;
  loading: boolean;
  retry: () => void;
  now: number;
  focusId: string | null;
}) {
  const columns: Column<Approval>[] = [
    {
      key: "call",
      header: "Call",
      cell: (a) => (
        <span className="block min-w-0">
          <span className="block font-medium">{toolWords(a.tool).label}</span>
          <code className="mono block text-[12px] break-all text-soft">{a.tool}</code>
        </span>
      )
    },
    { key: "result", header: "Result", cell: resultPill },
    { key: "who", header: "Decided by", cell: decider },
    {
      key: "when",
      header: "When",
      cell: (a) => {
        const at = a.decidedAt ?? a.expiresAt;
        return <span title={fmt.dateTime(at)}>{fmt.relativeTime(at, now)}</span>;
      }
    },
    {
      key: "note",
      header: "Note",
      cell: (a) => (a.decisionNote ? <span className="break-words">{a.decisionNote}</span> : <span className="text-soft">None</span>),
      hideOnMobile: false
    }
  ];
  return (
    <Card>
      {error && (
        <div className="mb-4">
          <Banner
            tone="danger"
            title="Could not load decided calls"
            actions={
              <Button size="sm" icon="refresh" onClick={retry}>
                Try again
              </Button>
            }
          >
            {stripCli(error)}
          </Banner>
        </div>
      )}
      {loading ? (
        !error && <Skeleton lines={5} height={18} />
      ) : (
        <Table
          caption="Calls decided earlier"
          columns={columns}
          rows={rows}
          rowKey={(a) => a.id}
          selectedKey={focusId}
          empty={
            <EmptyState icon="clock" title="No calls decided yet" compact>
              Calls you approve or deny, and calls that run out of time, are listed here.
            </EmptyState>
          }
        />
      )}
    </Card>
  );
}
