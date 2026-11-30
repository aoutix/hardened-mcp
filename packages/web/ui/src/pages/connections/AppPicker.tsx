import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api";
import {
  connectApi,
  type ConnectAppConnected,
  type ConnectAppInfo,
  type ConnectAppResult,
  type ConnectAppToolboxRefusal,
  type ConnectAppUndoResult
} from "../../api/connect";
import { Banner, Button, Checkbox, Icon, LinkButton, Pill, Skeleton, useResource } from "../../kit";
import { ConnectResult, UndoneView, useUndoApp, type Go } from "./ConnectResult";
import { APP_DOWNLOADS, errorText, plain, sentence } from "./words";
import {
  CLOUD_TITLE,
  GUARD_LABEL,
  NOT_INSTALLED,
  NO_APPS_BODY,
  NO_APPS_TITLE,
  confirmLabel,
  confirmWhy,
  connectLabel,
  connectionNote,
  guardHelp,
  outdatedLine,
  planLine,
  planOf,
  quitHint,
  stayWhy,
  undoLabel,
  waitFor
} from "./connect-app-words";

/**
 * "Connect your AI app" in one click: a card per app (Claude Desktop, Claude
 * Code, Codex and the ChatGPT desktop app, Cursor, ...), with no project
 * folder and no server to set up by hand. Each card says how many of the
 * app's servers will move into the toolbox and which stay, and why. One
 * click moves them, connects the app, and shows what it did (ConnectResult).
 *
 * The old ways (one project folder, another toolbox, adding the toolbox
 * without moving servers) stay under Advanced, where the page puts them.
 */
export interface AppPickerProps {
  /** Where "See tools" goes for a toolbox, from the app that was connected. */
  toolsHref: (toolboxId: string, appId: string) => string;
  /** "Protect me", for the toolbox that was connected. */
  protect: (toolboxId: string) => Go;
  /** Where to add a server when the app had none to bring in. */
  addServer: Go;
  /** Open links to other pages in a new tab (the guide is a page of its own). */
  newTab?: boolean;
  /**
   * Keep the last connect's screen when the picker is shown again (the guide,
   * where stepping away and back should not lose it). Off on Connections, so
   * reopening its drawer always starts at the apps.
   */
  keep?: boolean;
  onConnected?: (r: ConnectAppConnected, app: ConnectAppInfo) => void;
  onNeedsServer?: (app: ConnectAppInfo) => void;
  onUndone?: (u: ConnectAppUndoResult, app: Pick<ConnectAppInfo, "id">) => void;
}

type Asked = ConnectAppToolboxRefusal["toolbox"];

/** The toolbox the person must confirm before this app's servers go into it, or null when none needs confirming. */
export function toolboxToConfirm(app: Pick<ConnectAppInfo, "toolbox">, asked?: Asked): { id: string; label: string; servers: string[] } | null {
  if (asked) return asked;
  return app.toolbox?.needsConfirm ? app.toolbox : null;
}

/**
 * What the click sends: `guard` for Claude Code only (as the box is ticked),
 * and `toolbox` only when the toolbox the person ticked is the one the card
 * shows now. A tick for a toolbox the page has since replaced counts for nothing.
 */
export function requestFor(
  app: Pick<ConnectAppInfo, "id" | "toolbox">,
  choice: { guard: boolean; confirmed: string | undefined; asked?: Asked }
): { guard?: boolean; toolbox?: string } {
  const tb = toolboxToConfirm(app, choice.asked);
  return {
    ...(app.id === "claude-code" ? { guard: choice.guard } : {}),
    ...(tb && choice.confirmed === tb.id ? { toolbox: tb.id } : {})
  };
}

/** Whether the card's Connect button can be pressed: the app is here and readable, and any toolbox to confirm was confirmed by its id. */
export function canConnect(
  app: Pick<ConnectAppInfo, "installed" | "error" | "connection" | "toolbox">,
  confirmed: string | undefined,
  asked?: Asked
): boolean {
  if (!app.installed || app.error) return false;
  if (connectionNote(app.connection)) return false;
  const tb = toolboxToConfirm(app, asked);
  return !tb || confirmed === tb.id;
}

/* ------------------------------------------------- what is kept between visits */

export interface Kept {
  app: ConnectAppInfo;
  result: ConnectAppConnected;
}

/**
 * What the picker remembers after each event, for when it is shown again: a
 * connect that went through, and nothing else. A needs-server answer, an
 * Undo, or "Back to the apps" leaves nothing, so the picker never comes back
 * to a screen that is no longer true.
 */
export function keptAfter(
  e: { kind: "result"; app: ConnectAppInfo; result: ConnectAppResult } | { kind: "undone" } | { kind: "back" }
): Kept | null {
  return e.kind === "result" && e.result.status === "connected" ? { app: e.app, result: e.result } : null;
}

const memory: { kept: Kept | null } = { kept: null };

/** Record an event in the picker's memory (also how a test sets it up). */
export function remember(e: Parameters<typeof keptAfter>[0]): void {
  memory.kept = keptAfter(e);
}

/** Forget the last result: the next picker shown starts at the apps. */
export function resetAppPicker(): void {
  memory.kept = null;
}

type View = { kind: "result"; app: ConnectAppInfo; result: ConnectAppResult } | { kind: "undone"; app: Pick<ConnectAppInfo, "id" | "label">; undone: ConnectAppUndoResult };

export function AppPicker({ toolsHref, protect, addServer, newTab, keep, onConnected, onNeedsServer, onUndone }: AppPickerProps) {
  const apps = useResource(() => connectApi.apps(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Off by default: it changes every Claude Code session, so it is the person's choice to make.
  const [guard, setGuard] = useState(false);
  // The toolbox id each app's "Use <toolbox>" box was ticked for.
  const [confirmed, setConfirmed] = useState<Record<string, string | undefined>>({});
  // A toolbox the click was told to confirm (a 409), which may differ from the one the page first showed.
  const [asked, setAsked] = useState<Record<string, Asked>>({});
  const [view, setViewState] = useState<View | null>(() => (keep && memory.kept ? { kind: "result", ...memory.kept } : null));
  const setView = (v: View | null, e: Parameters<typeof keptAfter>[0]) => {
    if (keep) remember(e);
    setViewState(v);
  };
  // Back from a result: focus goes to the list of apps, not to the page.
  const list = useRef<HTMLDivElement>(null);
  const backToList = useRef(false);
  useEffect(() => {
    if (view === null && backToList.current) {
      backToList.current = false;
      list.current?.focus();
    }
  }, [view]);

  const undone = (u: ConnectAppUndoResult, app: Pick<ConnectAppInfo, "id" | "label">) => {
    setView({ kind: "undone", app, undone: u }, { kind: "undone" });
    onUndone?.(u, app);
    apps.reload();
  };
  const undo = useUndoApp((u, app) => undone(u, apps.data?.apps.find((a) => a.id === app.id) ?? { id: app.id, label: app.id }));

  const connect = (app: ConnectAppInfo) => {
    // One click at a time: a second press while the first is on its way does nothing.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(app.id);
    setErrors((e) => ({ ...e, [app.id]: "" }));
    connectApi
      .connectApp(app.id, requestFor(app, { guard, confirmed: confirmed[app.id], asked: asked[app.id] }))
      .then((r) => {
        setView({ kind: "result", app, result: r }, { kind: "result", app, result: r });
        if (r.status === "connected") onConnected?.(r, app);
        else onNeedsServer?.(app);
        apps.reload();
      })
      .catch((err) => {
        const detail = err instanceof ApiError ? (err.detail as ConnectAppToolboxRefusal | undefined) : undefined;
        if (err instanceof ApiError && err.status === 409 && detail?.needs === "toolbox") {
          // The toolbox changed since the page was drawn: show the one it would use now, and ask again.
          setAsked((a) => ({ ...a, [app.id]: detail.toolbox }));
          setConfirmed((c) => ({ ...c, [app.id]: undefined }));
          apps.reload();
        }
        setErrors((e) => ({ ...e, [app.id]: errorText(err) }));
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(null);
      });
  };

  const back = () => {
    backToList.current = true;
    setView(null, { kind: "back" });
  };

  if (view?.kind === "undone") return <UndoneView app={view.app} undone={view.undone} onAnother={back} />;
  if (view) {
    const fresh = apps.data?.apps.find((a) => a.id === view.app.id);
    const r = view.result;
    return (
      <ConnectResult
        app={view.app}
        result={r}
        toolsHref={r.status === "connected" ? toolsHref(r.toolbox.id, view.app.id) : ""}
        protect={r.status === "connected" ? protect(r.toolbox.id) : addServer}
        addServer={addServer}
        newTab={newTab}
        extensionOn={(id) => fresh?.servers.find((s) => s.source === "extension" && s.extensionId === id)?.enabled}
        onCheckAgain={apps.reload}
        onUndone={(u) => undone(u, view.app)}
        onAnother={back}
      />
    );
  }

  if (apps.error && !apps.data)
    return (
      <Banner tone="danger" title="Your apps could not be checked" actions={<Button size="sm" icon="refresh" onClick={apps.reload}>Check again</Button>}>
        {errorText(apps.error)}
      </Banner>
    );
  if (!apps.data)
    return (
      <div className="grid gap-3 sm:grid-cols-2" aria-busy="true" aria-label="Looking for your AI apps">
        {[0, 1].map((i) => (
          <div key={i} className="rounded-[18px] border border-line p-4">
            <Skeleton lines={3} />
          </div>
        ))}
      </div>
    );

  const here = apps.data.apps.filter((a) => a.installed);
  const missing = apps.data.apps.filter((a) => !a.installed);
  const busyLabel = busy ? (apps.data.apps.find((a) => a.id === busy)?.label ?? null) : null;

  return (
    <div ref={list} tabIndex={-1} className="flex flex-col gap-4 outline-none">
      {here.length === 0 ? (
        <div className="flex flex-col gap-3 rounded-[18px] border border-line p-4">
          <p className="text-[14px] font-medium">{NO_APPS_TITLE}</p>
          <p className="text-[13.5px] text-muted">{NO_APPS_BODY}</p>
          <div className="flex flex-wrap gap-2">
            {APP_DOWNLOADS.map((a) => (
              <LinkButton key={a.url} href={a.url} external size="sm" iconRight="external">
                Get {a.label}
              </LinkButton>
            ))}
            <Button size="sm" variant="primary" icon="refresh" loading={apps.loading} onClick={apps.reload}>
              Check again
            </Button>
          </div>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2" aria-label="Your AI apps">
          {here.map((app) => (
            <AppCard
              key={app.id}
              app={app}
              busy={busy}
              busyLabel={busyLabel}
              error={errors[app.id] || (undo.error?.app === app.id ? undo.error.text : null)}
              guard={guard}
              onGuard={setGuard}
              confirmed={confirmed[app.id]}
              onConfirm={(id) => setConfirmed((c) => ({ ...c, [app.id]: id }))}
              asked={asked[app.id]}
              onConnect={() => connect(app)}
              undoing={undo.busy === app.id}
              onUndo={() => undo.run(app)}
            />
          ))}
        </ul>
      )}

      {missing.length > 0 && (
        <p className="text-[13.5px] text-soft">
          <span className="font-medium text-muted">{NOT_INSTALLED}:</span> {missing.map((a) => a.label).join(" · ")}
        </p>
      )}

      {apps.data.cloud.length > 0 && (
        <section aria-labelledby="cloud-apps-h" className="flex flex-col gap-2 rounded-[18px] bg-sunken/60 p-4">
          <h3 id="cloud-apps-h" className="text-[14px] font-semibold">
            {CLOUD_TITLE}
          </h3>
          <ul className="flex flex-col gap-1.5 text-[13px] text-muted">
            {apps.data.cloud.map((c) => (
              <li key={c.label}>
                <span className="font-medium text-ink">{c.label}:</span> {c.note}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function AppCard({
  app,
  busy,
  busyLabel,
  error,
  guard,
  onGuard,
  confirmed,
  onConfirm,
  asked,
  onConnect,
  undoing,
  onUndo
}: {
  app: ConnectAppInfo;
  busy: string | null;
  busyLabel: string | null;
  error: string | null;
  guard: boolean;
  onGuard: (v: boolean) => void;
  confirmed: string | undefined;
  onConfirm: (toolboxId: string | undefined) => void;
  asked: Asked | undefined;
  onConnect: () => void;
  undoing: boolean;
  onUndo: () => void;
}) {
  const { moving, staying } = planOf(app);
  const tb = toolboxToConfirm(app, asked);
  const note = connectionNote(app.connection);
  const ok = canConnect(app, confirmed, asked);
  const other = !!busy && busy !== app.id;
  return (
    <li className="flex min-w-0 flex-col gap-2.5 rounded-[18px] border-[1.5px] border-line p-4">
      <span className="flex items-start gap-2">
        <span className="min-w-0 flex-1 text-[16px] font-semibold">{app.label}</span>
        {app.connected && <Pill tone="ok">Connected</Pill>}
      </span>
      <span className="text-[13.5px] text-muted">{planLine(app)}</span>
      {moving.length > 0 && <span className="text-[12.5px] text-soft">Moves: {moving.map((s) => s.name).join(", ")}</span>}
      {staying.length > 0 && (
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted select-none">Why {staying.length === 1 ? "1 stays" : `${staying.length} stay`}</summary>
          <ul className="mt-1.5 flex flex-col gap-1">
            {staying.map((s) => (
              <li key={`${s.scope}:${s.source}:${s.name}`}>
                <span className="font-medium">{s.name}</span> <span className="text-muted">— {stayWhy(s)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {app.running && (
        <p className="flex gap-2 text-[13px] font-medium text-warn">
          <Icon name="warning" size={16} className="mt-0.5 shrink-0" />
          {quitHint(app.label)}
        </p>
      )}
      {app.connected && app.outdated && <p className="text-[13px] font-medium text-warn">{outdatedLine(app.label, app.outdated)}</p>}
      {app.error && <p className="text-[13px] text-bad">{sentence(plain(app.error))}</p>}
      {note && <p className="text-[13px] text-muted">{note}</p>}
      {app.id === "claude-code" && !note && <Checkbox checked={guard} onChange={onGuard} label={GUARD_LABEL} description={guardHelp(tb && tb.id !== app.toolbox?.id ? { mode: null } : app.toolbox)} />}
      {tb && !note && (
        <div className="flex flex-col gap-2 rounded-2xl bg-sunken/60 p-3">
          <p className="text-[13px] text-muted">{confirmWhy(app.label, tb)}</p>
          <Checkbox checked={confirmed === tb.id} onChange={(v) => onConfirm(v ? tb.id : undefined)} label={confirmLabel(tb.label)} />
        </div>
      )}
      {error && (
        <p role="alert" className="text-[13px] font-medium text-bad">
          {error}
        </p>
      )}
      {other && busyLabel && <p className="text-[12.5px] text-soft">{waitFor(busyLabel)}</p>}
      <div className="mt-auto flex flex-wrap gap-2 pt-1">
        <Button size="sm" variant="primary" icon="plug" loading={busy === app.id} disabled={!ok || other} onClick={onConnect}>
          {connectLabel(app.label, app.connected, !!app.outdated)}
        </Button>
        {app.connected && app.undoable && (
          <Button size="sm" variant="ghost" icon="refresh" loading={undoing} disabled={!!busy} onClick={onUndo}>
            {undoLabel(app.label)}
          </Button>
        )}
      </div>
    </li>
  );
}
