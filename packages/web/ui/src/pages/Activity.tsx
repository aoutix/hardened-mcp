import { useEffect, useMemo, useState } from "react";
import { api, type AuditRecord } from "../api";
import { DECISION, OUTCOME, decisionLabel, outcomeLabel, type Tone } from "../copy";
import {
  Banner,
  Button,
  Card,
  Checkbox,
  Dialog,
  EmptyState,
  Field,
  Icon,
  Pill,
  PageHeader,
  Segmented,
  Select,
  Skeleton,
  TextInput,
  VerdictPill,
  cx,
  fmt,
  useDebounced,
  useResource,
  type IconName
} from "../kit";
import { replace, withQuery } from "../router";
import { useGateway, useServerName, useToolboxName } from "../shell/PageContext";
import { IntegrityDialog } from "./activity/IntegrityDialog";
import {
  EMPTY,
  apiParams,
  appWho,
  callVerb,
  decidedByLine,
  refusedByYou,
  eventOf,
  filterQuery,
  isFiltered,
  readFilters,
  saveFile,
  toCsv,
  toJsonl,
  watchOnlyNote,
  type Filters,
  type Range
} from "./activity/model";
import { RecordDrawer } from "./activity/RecordDrawer";
import { toolWords } from "./approvals/plain";

/**
 * The activity log: every call and every change, newest first.
 *
 * The filters go to the server, which reads the whole log to answer them; a
 * filter that only sifted the loaded page would say "nothing matches" when it
 * meant "nothing in these fifty". Paging appends older entries under a cursor,
 * and any filter change starts again from the newest.
 */
export function ActivityPage() {
  const { serverId, server, tenant, tenantInfo, nav } = useGateway();
  const [filters, setFilters] = useState<Filters>(() => readFilters(nav));
  const [now, setNow] = useState(() => Date.now());
  const [older, setOlder] = useState<AuditRecord[]>([]);
  const [cursor, setCursor] = useState<number | undefined>();
  const [open, setOpen] = useState<AuditRecord | null>(null);
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);

  // Typing in the text boxes settles before it reaches the server.
  // A string rather than an object, so the debounce settles on a value that compares equal.
  const settled = useDebounced([filters.tool, filters.actor, filters.component].join("\u0000"), 300);
  const [tool = "", actor = "", component = ""] = settled.split("\u0000");
  const sent: Filters = { ...filters, tool, actor, component };

  /*
   * The filters live in the address bar, so a filtered view can be pasted to
   * someone. `replace`, not `go`: a keystroke is not a place Back should
   * return to. The `seq` of an open entry is kept beside them.
   */
  useEffect(() => {
    replace(withQuery(nav, { ...filterQuery(sent), seq: open ? String(open.seq) : null }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(sent), open?.seq]);

  const params = apiParams(sent, tenant, now);
  const key = JSON.stringify(params);
  // The newest page polls, so a call made through the toolbox appears without
  // pressing Refresh. Not once older entries are paged in: that view is the
  // reader's to scroll, and a reload under it would move what they are reading.
  const page = useResource(
    () => api.audit(serverId, cursor === undefined ? params : { ...params, cursor: String(cursor) }),
    [serverId, key, cursor],
    cursor === undefined ? 5_000 : undefined
  );
  const meta = useResource(() => api.redaction(), []);

  const records = cursor === undefined ? (page.data?.records ?? []) : [...older, ...(page.data?.records ?? [])];
  const firstLoad = page.loading && !page.data;

  function change(patch: Partial<Filters>) {
    setFilters((f) => ({ ...f, ...patch }));
    setCursor(undefined);
    setOlder([]);
    // A preset window is anchored when it is chosen, not on every render.
    if (patch.range !== undefined) setNow(Date.now());
  }

  const refresh = () => {
    setCursor(undefined);
    setOlder([]);
    setNow(Date.now());
    page.reload();
  };

  /*
   * `?seq=` opens one entry. The cursor is "entries before this number", so
   * asking for one entry before seq+1 fetches exactly that one, wherever it
   * is in the log and whatever the filters say.
   */
  const [wantSeq, setWantSeq] = useState(() => nav.query.get("seq"));
  useEffect(() => {
    if (!wantSeq) return;
    const n = Number(wantSeq);
    setWantSeq(null);
    if (!Number.isInteger(n) || n < 0) return;
    const scope: Record<string, string> = { limit: "1", cursor: String(n + 1) };
    if (!filters.allTenants && tenant !== null) scope["tenant"] = tenant;
    api
      .audit(serverId, scope)
      .then((res) => {
        const hit = res.records.find((r) => r.seq === n);
        if (hit) setOpen(hit);
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantSeq]);

  const decisionOptions = useMemo(
    () => [
      { value: "", label: "Any decision" },
      ...(meta.data?.decisions ?? Object.keys(DECISION).map((value) => ({ value, label: value }))).map((d) => ({
        value: d.value,
        label: decisionLabel(d.value)
      }))
    ],
    [meta.data]
  );
  const outcomeOptions = useMemo(
    () => [
      { value: "", label: "Any result" },
      ...(meta.data?.outcomes ?? Object.keys(OUTCOME).map((value) => ({ value, label: value }))).map((o) => ({
        value: o.value,
        label: outcomeLabel(o.value)
      }))
    ],
    [meta.data]
  );

  const customers = tenantInfo?.configured ? tenantInfo.tenants.filter((t) => t !== "") : [];

  return (
    <>
      <PageHeader
        title="Activity"
        subtitle="Every call your AI made through this toolbox, and what happened. Each entry is chained to the one before it, so edits can be detected."
        actions={
          <>
            <Button variant="primary" icon="shield-check" onClick={() => setVerifyOpen(true)}>
              Check log integrity
            </Button>
            <Button icon="download" onClick={() => setDownloadOpen(true)} disabled={records.length === 0}>
              Download log
            </Button>
          </>
        }
      />

      <div className="space-y-5">
        <Card title="Filters" actions={isFiltered(filters) && (
          <Button size="sm" variant="ghost" icon="x" onClick={() => change(EMPTY)}>
            Clear filters
          </Button>
        )}>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Field label="Result">
              <Select value={filters.outcome} onChange={(v) => change({ outcome: v })} options={outcomeOptions} />
            </Field>
            <Field label="Decision">
              <Select value={filters.decision} onChange={(v) => change({ decision: v })} options={decisionOptions} />
            </Field>
            <Field label="Tool" help="Use * to match any text, like files.*">
              <TextInput value={filters.tool} onChange={(v) => change({ tool: v })} mono placeholder="Any tool" />
            </Field>
            <Field label="Who asked">
              <TextInput value={filters.actor} onChange={(v) => change({ actor: v })} placeholder="Anyone" />
            </Field>
            {customers.length > 0 && (
              <Field label="Customer">
                <Select
                  value={filters.allTenants ? "*" : (tenant ?? "")}
                  onChange={(v) => {
                    if (v === "*") change({ allTenants: true });
                    // Another customer is a different scope for the whole
                    // console, so it goes through the top bar's parameter.
                    else if (v === tenant) change({ allTenants: false });
                    else replace(withQuery(nav, { tenant: v, allTenants: null }));
                  }}
                  options={[
                    ...(tenant === null ? [{ value: "", label: "Choose a customer" }] : []),
                    ...customers.map((t) => ({ value: t, label: t })),
                    { value: "*", label: "All customers" }
                  ]}
                />
              </Field>
            )}
            {filters.component && (
              <Field label="Written by" technical="component">
                <TextInput value={filters.component} onChange={(v) => change({ component: v })} mono />
              </Field>
            )}
          </div>

          <div className="mt-5 flex flex-wrap items-end justify-between gap-4 border-t border-faint pt-5">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[13px] font-semibold text-soft" aria-hidden>
                When
              </span>
              <Segmented<Range>
                label="Time range"
                value={filters.range}
                onChange={(v) => change({ range: v })}
                options={[
                  { value: "", label: "Any time" },
                  { value: "1h", label: "Last hour" },
                  { value: "24h", label: "Last 24 hours" },
                  { value: "7d", label: "Last 7 days" },
                  { value: "custom", label: "Custom" }
                ]}
              />
            </div>
            <Checkbox
              checked={filters.noteworthy}
              onChange={(v) => change({ noteworthy: v })}
              label="Only problems"
              description="Blocked, failed or still waiting."
            />
          </div>
          {filters.range === "custom" && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <DateField label="From" value={filters.since} onChange={(v) => change({ since: v })} />
              <DateField label="Until" value={filters.until} onChange={(v) => change({ until: v })} help="Leave empty for up to now." />
            </div>
          )}
        </Card>

        {page.data && page.data.malformed > 0 && (
          <Banner tone="warn" title={`${fmt.plural(page.data.malformed, "line")} could not be read`}>
            Of the {fmt.num(page.data.scanned)} lines read for this list, {fmt.num(page.data.malformed)} were damaged and
            skipped. Run the integrity check to see where.
          </Banner>
        )}

        <Card
          title={firstLoad ? "Entries" : `${fmt.plural(records.length, "entry", "entries")}${page.data?.nextCursor != null ? " so far" : ""}`}
          actions={
            <Button size="sm" variant="ghost" icon="refresh" onClick={refresh} loading={page.loading && !!page.data}>
              Refresh list
            </Button>
          }
        >
          <List
            loading={firstLoad}
            error={page.error}
            onRetry={page.reload}
            records={records}
            filtered={isFiltered(filters)}
            onClear={() => change(EMPTY)}
            onOpen={setOpen}
            mixedCustomers={filters.allTenants}
          />
          {page.data?.nextCursor != null && (
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <Button
                icon="chevron"
                loading={page.loading}
                onClick={() => {
                  setOlder(records);
                  setCursor(page.data!.nextCursor!);
                }}
              >
                Load older entries
              </Button>
            </div>
          )}
        </Card>
      </div>

      <RecordDrawer record={open} onClose={() => setOpen(null)} nav={nav} redaction={meta.data} />
      <IntegrityDialog open={verifyOpen} onClose={() => setVerifyOpen(false)} serverId={serverId} />
      <DownloadDialog
        open={downloadOpen}
        onClose={() => setDownloadOpen(false)}
        records={records}
        stem={`activity-${server.id}-${new Date().toISOString().slice(0, 10)}`}
      />
    </>
  );
}

/* ------------------------------------------------------------------- list */

function List({
  loading,
  error,
  onRetry,
  records,
  filtered,
  onClear,
  onOpen,
  mixedCustomers
}: {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  records: AuditRecord[];
  filtered: boolean;
  onClear: () => void;
  onOpen: (r: AuditRecord) => void;
  mixedCustomers: boolean;
}) {
  if (error)
    return (
      <Banner tone="danger" title="The activity log could not be read" actions={<Button size="sm" onClick={onRetry}>Try again</Button>}>
        {error}
      </Banner>
    );
  if (loading)
    return (
      <div className="space-y-5" aria-busy>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex items-center gap-3">
            <span className="skeleton h-10 w-10 shrink-0 rounded-full" />
            <Skeleton lines={2} />
          </div>
        ))}
      </div>
    );
  if (records.length === 0)
    return filtered ? (
      <EmptyState icon="filter" title="No entries match these filters" actions={<Button onClick={onClear}>Clear filters</Button>}>
        The whole log was searched. Try a wider time range or fewer filters.
      </EmptyState>
    ) : (
      <EmptyState icon="activity" title="No activity yet">
        Calls appear here as soon as an AI app connected to this toolbox uses a tool.
      </EmptyState>
    );
  return (
    <ul className="-mx-2">
      {records.map((r) => (
        <li key={`${r.seq}-${r.id}`}>
          <EntryRow record={r} onOpen={() => onOpen(r)} showCustomer={mixedCustomers} />
        </li>
      ))}
    </ul>
  );
}

const ICON_TILE: Record<Tone, string> = {
  ok: "bg-ok-tint text-ok",
  warn: "bg-warn-tint text-warn",
  bad: "bg-bad-tint text-bad",
  neutral: "bg-sunken text-muted"
};

/** Who did it, as a person reads it: the AI app for a call, you for a change made in the console. */
function actorLabel(r: AuditRecord, isEvent: boolean): string {
  // "Your AI app", with the app's unchecked name for itself in brackets when it gave one.
  if (!isEvent && (r.actor === "agent" || !r.actor)) return appWho(r.client);
  if (r.actor === "gateway") return "The toolbox";
  const origin = (r.args_redacted as Record<string, unknown> | null)?.["origin"];
  // A change made in the console, or a waiting call answered there or with hmcp approve: the person at this computer (UT1 #25).
  if (isEvent && (origin === "console" || r.component === "hmcp-web" || r.rule_id === "approval.decide" || r.tool?.startsWith("("))) {
    return r.actor && r.actor !== "console" ? `You (${r.actor})` : "You";
  }
  return r.actor;
}

function EntryRow({ record: r, onOpen, showCustomer }: { record: AuditRecord; onOpen: () => void; showCustomer: boolean }) {
  const event = eventOf(r, useServerName(), useToolboxName());
  const noSuchTool = r.rule_id === "gateway.unknown-tool";
  const note = noSuchTool ? null : watchOnlyNote(r);
  const outcomeTone = (OUTCOME as Record<string, { tone: Tone }>)[r.outcome]?.tone ?? "neutral";
  const tone: Tone = event ? "neutral" : noSuchTool ? "warn" : r.outcome === "error" ? "bad" : ((DECISION as Record<string, { tone: Tone }>)[r.decision]?.tone ?? "neutral");
  const icon: IconName = event?.icon ?? (r.decision === "deny" ? "x" : r.decision === "approve" ? "clock" : "check");
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl px-2 py-3 text-left transition-colors hover:bg-faint focus-visible:bg-faint"
    >
      <span className={cx("grid h-10 w-10 shrink-0 place-items-center rounded-full", ICON_TILE[tone])}>
        <Icon name={icon} size={18} strokeWidth={2} />
      </span>
      <span className="min-w-0 flex-1 basis-56">
        <span className="block truncate text-[14.5px] font-medium">
          {event ? (
            <>
              {event.title}
              {r.tool && !r.tool.startsWith("(") && <span className="ml-1.5 text-soft" title={r.tool}>{toolWords(r.tool).label}</span>}
            </>
          ) : (
            <>
              <span className="text-soft">{callVerb(r)}</span> <span title={r.tool}>{toolWords(r.tool).label}</span>
            </>
          )}
        </span>
        <span className="mt-0.5 block truncate text-[12.5px] text-soft">
          <time dateTime={r.ts} title={fmt.dateTime(r.ts)}>
            {fmt.relativeTime(r.ts)}
          </time>
          {" · "}
          {actorLabel(r, event !== null)}
          {showCustomer && r.tenant ? ` · ${r.tenant}` : ""}
          {/* For a call, what decided it in plain words; the rule's own id stays in the entry's details. */}
          {!event && <>{" · "}{decidedByLine(r)}</>}
        </span>
        {note && (
          <span className="mt-1 flex items-center gap-1.5 text-[12.5px] font-medium text-warn">
            <Icon name="eye" size={14} strokeWidth={2} />
            {note}
          </span>
        )}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:pl-[52px] sm:shrink-0">
        {/* Nothing to run is not a block by protection (UT5 round 4). */}
        {noSuchTool ? <Pill tone="warn">No such tool</Pill> : !event && <VerdictPill decision={r.decision} />}
        {/* "Blocked" twice says nothing; the outcome shows only when it adds something. */}
        {!noSuchTool && (event || outcomeLabel(r.outcome) !== decisionLabel(r.decision)) && (
          <Pill tone={outcomeTone}>{refusedByYou(r) ? "You said no" : outcomeLabel(r.outcome)}</Pill>
        )}
        <Icon name="chevron-right" size={18} className="text-soft max-sm:hidden" />
      </span>
    </button>
  );
}

/* ---------------------------------------------------------------- dialogs */

function DateField({ label, value, onChange, help }: { label: string; value: string; onChange: (v: string) => void; help?: string }) {
  // The kit's text input has no datetime type; this keeps the kit's field look.
  return (
    <Field label={label} help={help}>
      <input type="datetime-local" value={value} onChange={(e) => onChange(e.target.value)} className="field" />
    </Field>
  );
}

function DownloadDialog({ open, onClose, records, stem }: { open: boolean; onClose: () => void; records: AuditRecord[]; stem: string }) {
  const [format, setFormat] = useState<"jsonl" | "csv">("jsonl");
  const download = () => {
    if (format === "jsonl") saveFile(`${stem}.jsonl`, "application/x-ndjson", toJsonl(records));
    else saveFile(`${stem}.csv`, "text/csv", toCsv(records));
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Download log"
      description={`Saves the ${fmt.plural(records.length, "entry", "entries")} listed now, with the filters you set. Load older entries first to include more.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="download" onClick={download}>
            Download file
          </Button>
        </>
      }
    >
      <fieldset className="space-y-3">
        <legend className="sr-only">File format</legend>
        <FormatOption checked={format === "jsonl"} onSelect={() => setFormat("jsonl")} title="Exact log entries (JSONL)">
          One entry per line, exactly as written, fingerprints included. Use this to keep a copy or to check it later.
        </FormatOption>
        <FormatOption checked={format === "csv"} onSelect={() => setFormat("csv")} title="Spreadsheet (CSV)">
          The main columns, for sorting and counting in a spreadsheet. Fingerprints are left out.
        </FormatOption>
      </fieldset>
    </Dialog>
  );
}

function FormatOption({ checked, onSelect, title, children }: { checked: boolean; onSelect: () => void; title: string; children: string }) {
  return (
    <label
      className={cx(
        "flex cursor-pointer gap-3 rounded-2xl border-[1.5px] px-4 py-3 transition-colors",
        checked ? "border-[var(--primary)] bg-ok-tint/40" : "border-line hover:bg-faint"
      )}
    >
      <input type="radio" name="log-format" checked={checked} onChange={onSelect} className="mt-1 accent-[var(--primary)]" />
      <span>
        <span className="block text-[14px] font-semibold">{title}</span>
        <span className="mt-0.5 block text-[13px] text-soft">{children}</span>
      </span>
    </label>
  );
}
