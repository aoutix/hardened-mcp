import { useEffect, useState } from "react";
import { ApiError } from "../../api";
import type { CatalogCategory, CatalogEntry, DraftServer, FieldValues, ParsedSnippet, RegistryHit, RegistrySearchResponse } from "../../api/onboarding";
import { Banner, Button, EmptyState, Icon, Pill, Skeleton, Spinner, Tabs, cx, fmt, tabId, tabPanelId, useDebounced, useResource } from "../../kit";
import { ServerEditor, draftProblem, emptyServer, upstreamFrom, type ServerDraft } from "../connections/ServerEditor";
import { errorText } from "../connections/words";
import { onboardingApi } from "./client";
import { CATEGORY_LABEL, RUNTIME_LABEL, manualDraft, runtimeChips, searchCatalog } from "./model";

export type ChooseTab = "popular" | "registry" | "paste" | "advanced";

/**
 * Where a server comes from: the hand-checked list, the public list, a snippet
 * from a README, or the full form. Every route ends in a draft for the setup
 * screen.
 */
export function Choose({
  compact,
  tab,
  onTab,
  onCatalog,
  onDraft
}: {
  compact?: boolean;
  tab: ChooseTab;
  onTab: (t: ChooseTab) => void;
  onCatalog: (entry: CatalogEntry) => void;
  onDraft: (draft: DraftServer, values: FieldValues) => void;
}) {
  // The public list can be switched off in Settings; then the API answers 404
  // and the tab is not offered at all.
  const [registryOn, setRegistryOn] = useState<boolean | null>(null);
  // The start guide shows Popular alone to keep the first step short, with a
  // quiet line under it; following that line opens the full tabs here.
  const [widened, setWidened] = useState(false);
  const isCompact = compact && !widened;
  // Whether it is on comes from the console's own settings: nothing is sent to the public list until someone types (UT2).
  useEffect(() => {
    if (isCompact) return;
    let live = true;
    onboardingApi
      .settings()
      .then((s) => live && setRegistryOn(s.registry.enabled))
      .catch(() => live && setRegistryOn(true));
    return () => {
      live = false;
    };
  }, [isCompact]);

  if (isCompact) {
    const open = (t: ChooseTab) => {
      setWidened(true);
      onTab(t);
    };
    return (
      <div className="flex flex-col gap-4">
        <Popular compact onPick={onCatalog} />
        <p className="text-[13px] text-soft">
          Other ways:{" "}
          <button type="button" className="font-medium text-muted underline hover:text-ink" onClick={() => open("registry")}>
            search the public list
          </button>
          {" · "}
          <button type="button" className="font-medium text-muted underline hover:text-ink" onClick={() => open("paste")}>
            paste instructions from a README
          </button>
        </p>
      </div>
    );
  }

  const tabs = [
    { id: "popular" as const, label: "Popular" },
    ...(registryOn !== false ? [{ id: "registry" as const, label: "Search the public list" }] : []),
    { id: "paste" as const, label: "Paste instructions" },
    { id: "advanced" as const, label: "Advanced" }
  ];
  const current = tab === "registry" && registryOn === false ? "popular" : tab;
  return (
    <div className="flex flex-col gap-5">
      <Tabs items={tabs} value={current} onChange={onTab} label="Where to find the server" />
      <div role="tabpanel" id={tabPanelId(current)} aria-labelledby={tabId(current)}>
        {current === "popular" ? (
          <Popular onPick={onCatalog} />
        ) : current === "registry" ? (
          <Registry onCatalogId={(id, entries) => entries && onCatalog(entries)} onDraft={onDraft} />
        ) : current === "paste" ? (
          <Paste onDraft={onDraft} onAdvanced={() => onTab("advanced")} />
        ) : (
          <Advanced onDraft={onDraft} />
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ popular */

function Popular({ onPick, compact }: { onPick: (e: CatalogEntry) => void; compact?: boolean }) {
  const cat = useResource(() => onboardingApi.catalog(), []);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState<CatalogCategory | "all">("all");
  const [all, setAll] = useState(false);
  const entries = cat.data?.entries ?? [];
  // The guide's own advice, "Files on this computer is a good first choice", comes first and says so (UT1).
  const found = q ? searchCatalog(entries, q, category) : [...searchCatalog(entries, q, category)].sort((a, b) => Number(b.id === FIRST_CHOICE) - Number(a.id === FIRST_CHOICE));
  const cats = [...new Set(entries.map((e) => e.category))];
  const limit = compact && !all && !q ? 6 : Infinity;
  const shown = found.slice(0, limit);

  if (cat.error && !cat.data)
    return (
      <Banner tone="danger" title="The list of servers could not be loaded" actions={<Button size="sm" icon="refresh" onClick={cat.reload}>Try again</Button>}>
        {errorText(cat.error)}
      </Banner>
    );
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3">
        <span className="relative flex items-center">
          <Icon name="search" size={17} className="pointer-events-none absolute left-3.5 text-soft" />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search: files, GitHub, notes…" aria-label="Search servers" className="field pl-10" />
        </span>
        {!compact && cats.length > 1 && (
          <div role="group" aria-label="Kind of server" className="flex flex-wrap gap-1.5">
            {(["all", ...cats] as const).map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={category === c}
                onClick={() => setCategory(c)}
                className={cx(
                  "h-8 rounded-full border-[1.5px] px-3.5 text-[13px] font-semibold transition-colors",
                  category === c ? "border-primary bg-primary text-white" : "border-line text-muted hover:border-[var(--soft)] hover:text-ink"
                )}
              >
                {c === "all" ? "All" : CATEGORY_LABEL[c]}
              </button>
            ))}
          </div>
        )}
      </div>
      {!cat.data ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="rounded-[18px] border border-line p-4">
              <Skeleton lines={3} />
            </div>
          ))}
        </div>
      ) : found.length === 0 ? (
        <EmptyState icon="search" title="Nothing matches" compact>
          Try another word. You can also search the public list, or paste the server's setup instructions, using the {compact ? "links below" : "tabs above"}.
        </EmptyState>
      ) : (
        <>
          <p className="sr-only" role="status">
            {fmt.plural(found.length, "server")} found
          </p>
          <ul className="grid gap-3 sm:grid-cols-2">
            {shown.map((e) => (
              <li key={e.id}>
                <CatalogCard entry={e} onPick={() => onPick(e)} />
              </li>
            ))}
          </ul>
          {shown.length < found.length && (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
                Show all {found.length}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** The catalog entry the guide recommends to start with. */
const FIRST_CHOICE = "filesystem";

function CatalogCard({ entry: e, onPick }: { entry: CatalogEntry; onPick: () => void }) {
  const chips = runtimeChips(e.requires);
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex h-full w-full min-w-0 flex-col items-start gap-2 rounded-[18px] border-[1.5px] border-line p-4 text-left transition-colors hover:border-[var(--soft)] hover:bg-faint/50"
    >
      <span className="flex w-full items-start gap-2">
        <span className="min-w-0 flex-1">
          <span className="block text-[15.5px] font-semibold">{e.name}</span>
          <span className="block text-[12.5px] text-muted">by {e.publisher.name}</span>
        </span>
        {e.id === FIRST_CHOICE ? (
          <Pill tone="ok" icon="check">
            Good first choice
          </Pill>
        ) : (
          e.publisher.official && (
            <Pill tone="ok" icon="shield-check">
              Official
            </Pill>
          )
        )}
      </span>
      <span className="text-[13.5px] text-muted">{e.summary}</span>
      {(chips.setup.length > 0 || chips.needs.length > 0) && (
        <span className="mt-auto flex flex-wrap gap-1.5 pt-1">
          {chips.setup.length > 0 && (
            <span title={`Needs ${chips.setup.map((r) => RUNTIME_LABEL[r] ?? r).join(" and ")}. The next screen walks you through it.`}>
              <Pill icon="wrench">Needs a little setup</Pill>
            </span>
          )}
          {chips.needs.map((n) => (
            <Pill key={n}>{n}</Pill>
          ))}
        </span>
      )}
    </button>
  );
}

/* ----------------------------------------------------------------- registry */

function Registry({ onCatalogId, onDraft }: { onCatalogId: (id: string, entry: CatalogEntry | null) => void; onDraft: (d: DraftServer, v: FieldValues) => void }) {
  const [q, setQ] = useState("");
  const query = useDebounced(q.trim(), 300);
  const [res, setRes] = useState<RegistrySearchResponse | null>(null);
  const [hits, setHits] = useState<RegistryHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [opening, setOpening] = useState<string | null>(null);

  const catalog = useResource(() => onboardingApi.catalog(), []);
  // Our own checked entries that match the words come first, whatever the public list says.
  const checked = query ? searchCatalog(catalog.data?.entries ?? [], query).slice(0, 3) : [];

  useEffect(() => {
    // Nothing is sent to the public list until there are words to search for.
    if (!query) {
      setRes(null);
      setHits([]);
      setError(null);
      setBusy(false);
      return;
    }
    let live = true;
    setBusy(true);
    onboardingApi
      .registrySearch(query)
      .then((r) => {
        if (!live) return;
        setRes(r);
        setHits(r.hits);
        setError(null);
      })
      .catch((err) => {
        if (!live) return;
        if (err instanceof ApiError && (err.status === 404 || err.code === "registry-off")) setError("Searching the public list is switched off in Settings & help.");
        else setError(errorText(err));
      })
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [query, tick]);

  // The first download of the public list takes a little while; ask again until it is in.
  useEffect(() => {
    if (!res?.loading) return;
    const id = setTimeout(() => setTick((t) => t + 1), 2000);
    return () => clearTimeout(id);
  }, [res]);

  const more = () => {
    if (!res?.nextCursor) return;
    setBusy(true);
    onboardingApi
      .registrySearch(query, res.nextCursor)
      .then((r) => {
        setRes(r);
        setHits((h) => [...h, ...r.hits]);
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };

  const open = (h: RegistryHit) => {
    if (h.catalogId) {
      setOpening(h.name);
      onboardingApi
        .catalog()
        .then((c) => onCatalogId(h.catalogId!, c.entries.find((e) => e.id === h.catalogId) ?? null))
        .catch((err) => setError(errorText(err)))
        .finally(() => setOpening(null));
    } else if (h.draft) onDraft(h.draft, {});
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13.5px] text-muted">
        A public directory of servers that anyone can publish to. Only the words you type are sent to it to find matches. Nobody has checked these servers, so look at who made one before you add it.
      </p>
      <span className="relative flex items-center">
        <Icon name="search" size={17} className="pointer-events-none absolute left-3.5 text-soft" />
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the public list" aria-label="Search the public list" className="field pl-10" />
        {busy && (
          <span className="absolute right-3.5 text-soft">
            <Spinner />
          </span>
        )}
      </span>
      <div role="status" aria-live="polite" className="text-[13px] text-soft">
        {res?.loading ? (
          <span className="flex items-center gap-2">
            <Spinner size={14} /> Getting the list…
          </span>
        ) : res && query ? (
          `${fmt.plural(res.total + checked.length, "server")}${res.updatedAt ? ` · list updated ${fmt.relativeTime(res.updatedAt)}` : ""}`
        ) : null}
      </div>
      {res?.problem && <Banner tone="warn">{res.problem}</Banner>}
      {error && (
        <Banner tone="danger" role="alert" actions={<Button size="sm" icon="refresh" onClick={() => setTick((t) => t + 1)}>Try again</Button>}>
          {error}
        </Banner>
      )}
      {!query ? (
        <p className="rounded-2xl bg-sunken/60 px-4 py-3 text-[13.5px] text-muted">Type the name of a server or a service, such as “weather” or “slack”, to search the public list.</p>
      ) : !res && !error ? (
        <Skeleton lines={4} height={18} />
      ) : (
        <ul className="flex flex-col gap-2">
          {checked.map((e) => (
            <li key={`catalog-${e.id}`}>
              <button
                type="button"
                onClick={() => onCatalogId(e.id, e)}
                className="flex w-full min-w-0 flex-col items-start gap-1 rounded-[18px] border-[1.5px] border-line p-4 text-left transition-colors hover:border-[var(--soft)] hover:bg-faint/50"
              >
                <span className="flex w-full flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 text-[15px] font-semibold">{e.name}</span>
                  <Pill tone="ok" icon="shield-check">
                    Checked by us
                  </Pill>
                </span>
                <span className="text-[13.5px] text-muted">{e.summary}</span>
                <span className="text-[12.5px] text-soft">by {e.publisher.name}</span>
              </button>
            </li>
          ))}
          {hits.filter((h) => !h.catalogId || !checked.some((e) => e.id === h.catalogId)).map((h) => {
            const usable = !!h.catalogId || !!h.draft;
            return (
              <li key={h.name}>
                <button
                  type="button"
                  disabled={!usable}
                  onClick={() => open(h)}
                  aria-describedby={!usable ? `why-${h.name}` : undefined}
                  className={cx(
                    "flex w-full min-w-0 flex-col items-start gap-1 rounded-[18px] border-[1.5px] p-4 text-left transition-colors",
                    usable ? "border-line hover:border-[var(--soft)] hover:bg-faint/50" : "cursor-not-allowed border-line bg-sunken/40 opacity-70"
                  )}
                >
                  <span className="flex w-full flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 text-[15px] font-semibold">{h.title ?? h.name}</span>
                    {opening === h.name && <Spinner />}
                    {h.catalogId ? (
                      <Pill tone="ok" icon="shield-check">
                        Checked by us
                      </Pill>
                    ) : usable ? (
                      <Pill tone="warn">From the public list — not checked by us</Pill>
                    ) : (
                      <Pill>Can't be added</Pill>
                    )}
                  </span>
                  <span className="text-[13.5px] text-muted">{h.description}</span>
                  {h.caution && (
                    <span className="flex items-start gap-1.5 text-[12.5px] font-medium text-warn">
                      <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
                      {h.caution}
                    </span>
                  )}
                  <code className="mono text-[11.5px] text-soft">
                    {h.name} · {h.version}
                  </code>
                  {!usable && (
                    <span id={`why-${h.name}`} className="text-[12.5px] text-soft">
                      {h.unsupported ?? "It can't be started from the public list's description."}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {res?.nextCursor && (
        <div>
          <Button size="sm" variant="ghost" onClick={more} loading={busy}>
            Show more
          </Button>
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------- paste */

function Paste({ onDraft, onAdvanced }: { onDraft: (d: DraftServer, v: FieldValues) => void; onAdvanced: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ParsedSnippet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = () => {
    setBusy(true);
    setError(null);
    onboardingApi
      .paste(text)
      .then(setResult)
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="add-paste" className="text-[13px] font-semibold">
          Paste the setup instructions
        </label>
        <textarea
          id="add-paste"
          rows={8}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setResult(null);
          }}
          aria-describedby="add-paste-help"
          placeholder={'{\n  "mcpServers": {\n    "weather": { "command": "npx", "args": ["-y", "weather-mcp"] }\n  }\n}'}
          className="field resize-y font-mono text-[13px]"
        />
        <p id="add-paste-help" className="text-[12.5px] text-soft">
          Copy the part of the server's instructions page (often called its README) that shows how to add it: a block of settings, a one-line command, or just its web address. Nothing is saved yet, and any keys in it go into your locked keys, never into a settings file.
        </p>
      </div>
      <div>
        <Button variant="primary" icon="search" onClick={read} loading={busy} disabled={!text.trim()}>
          Read it
        </Button>
      </div>
      {error && (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      )}
      {result && (
        <div role="status" className="flex flex-col gap-3">
          {result.servers.length === 0 ? (
            <Banner tone="warn" title="No server could be added from that">
              {result.warnings.length > 0 && !/didn't look like setup instructions/.test(result.warnings.join(" ")) ? (
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {result.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              ) : (
                <>
                  We couldn't find a server in that. Paste the line that starts with <code className="mono">npx</code>, <code className="mono">uvx</code> or{" "}
                  <code className="mono">docker</code>, the block that contains <code className="mono">mcpServers</code>, or the server's web address. You can also add it by hand under{" "}
                  <button type="button" className="font-semibold underline" onClick={onAdvanced}>
                    Advanced
                  </button>
                  .
                </>
              )}
            </Banner>
          ) : (
            <>
              <p className="text-[14px] font-medium">
                Found {fmt.plural(result.servers.length, "server")}
                {result.recognisedAs && <span className="font-normal text-soft"> · read as {result.recognisedAs}</span>}
              </p>
              <ul className="flex flex-col gap-2">
                {result.servers.map((s, i) => (
                  <li key={`${s.draft.name}-${i}`}>
                    <button
                      type="button"
                      onClick={() => onDraft(s.draft, s.values)}
                      className="flex w-full items-center gap-3 rounded-[18px] border-[1.5px] border-line p-4 text-left hover:border-[var(--soft)] hover:bg-faint/50"
                    >
                      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-sunken text-muted">
                        <Icon name={s.draft.launch.transport === "http" ? "external" : "server"} size={18} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[15px] font-semibold">{s.draft.displayName}</span>
                        <span className="block truncate text-[12.5px] text-soft">
                          {s.draft.launch.transport === "http" ? `Remote server · ${s.draft.launch.url}` : `Runs on this computer · ${[s.draft.launch.command, ...(s.draft.launch.args ?? [])].join(" ")}`}
                        </span>
                        {s.draft.warnings.map((w) => (
                          <span key={w} className="mt-1 block text-[12.5px] text-warn">
                            {w}
                          </span>
                        ))}
                      </span>
                      <Icon name="chevron-right" size={18} className="shrink-0 text-soft" />
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {result.servers.length > 0 && result.warnings.length > 0 && (
            <Banner tone="info" title="Note">
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {result.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Banner>
          )}
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- advanced */

function Advanced({ onDraft }: { onDraft: (d: DraftServer, v: FieldValues) => void }) {
  const [draft, setDraft] = useState<ServerDraft>(emptyServer());
  const [tried, setTried] = useState(false);
  const problem = draftProblem(draft);
  return (
    <div className="flex flex-col gap-5">
      <p className="text-[13.5px] text-muted">
        For a server you know how to start. Values whose names look like keys (TOKEN, KEY, SECRET, PASSWORD) go into your locked keys rather than the toolbox's settings file.
      </p>
      <ServerEditor value={draft} onChange={setDraft} />
      {tried && problem && (
        <p role="alert" className="text-[13px] font-medium text-bad">
          {problem}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          variant="primary"
          iconRight="arrow-right"
          onClick={() => {
            setTried(true);
            if (problem) return;
            const m = manualDraft(upstreamFrom(draft));
            onDraft(m.draft, m.values);
          }}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}
