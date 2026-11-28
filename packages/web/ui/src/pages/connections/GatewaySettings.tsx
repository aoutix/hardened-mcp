import { useEffect, useState, type ReactNode } from "react";
import { ApiError } from "../../api";
import {
  addUpstream,
  getGatewayFile,
  previewGatewayFile,
  removeUpstream,
  restartGateway,
  saveGatewayFile,
  setGatewaySetting,
  updateUpstream,
  type Acknowledged,
  type BrokenGatewayFileView,
  type GatewayConfig,
  type GatewayFilePreview,
  type GatewayFileView,
  type GatewayWriteResult,
  type InjectionMode
} from "../../api/runtime";
import type { LiveResponse } from "../../api/onboarding";
import type { Upstream } from "../../api/runtime";
import type { FixAction } from "../../copy-onboarding";
import {
  Banner,
  Button,
  ConfirmLoosen,
  Dialog,
  DiffView,
  Drawer,
  EmptyState,
  Field,
  Help,
  Icon,
  IconButton,
  NumberInput,
  Pill,
  Select,
  Skeleton,
  Tabs,
  TextInput,
  Toggle,
  YamlEditor,
  fmt,
  tabId,
  tabPanelId,
  useResource,
  useToast
} from "../../kit";
import { go, pageHref } from "../../router";
import { usePage } from "../../shell/PageContext";
import { AddServerFlow, resetAddServerFlow } from "../add/AddServerFlow";
import { MoveKeysBanner, ReplaceKeyDialog, ServerDot, ServerProblem, liveOf, signInEnded, useLive, useRecentFailures, useSignIns } from "./ServerHealth";
import { ProcessControl, useProcess } from "./ProcessControl";
import { ServerEditor, draftFrom, draftProblem, emptyServer, upstreamFrom, type ServerDraft } from "./ServerEditor";
import { Path, SubHead } from "./shared";
import { INJECTION, errorText, isKeyName, isStale, keyOf, loosensOf, problemFromFailures } from "./words";
import { onboardingApi } from "../add/client";

export type SettingsTab = "servers" | "options" | "run" | "file";
type FileView = GatewayFileView | BrokenGatewayFileView;
type Write = (
  fn: (digest: string, ack?: Acknowledged) => Promise<GatewayWriteResult>,
  done: string,
  loosenTitle?: string,
  loosenBody?: string
) => Promise<boolean>;

/**
 * Everything about one gateway that lives in its gateway file, plus running
 * it. Opened from a gateway card as `?manage=<id>` (and `&tab=`).
 *
 * A running gateway picks up changes to its servers by itself. The "restart
 * needed" notice shows only when the backend says so: the running gateway
 * refused the change, or has not applied it a few seconds after it was made.
 * Without live status (an older gateway), any write leaves the notice up.
 */
export function GatewaySettings({
  id,
  tab,
  onTab,
  onClose,
  replaceKeyFor,
  onOpened
}: {
  id: string | null;
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  onClose: () => void;
  /** Open straight on "Replace the key" for this server (Home's "Replace the key for …" link, UT2 NEW-3). */
  replaceKeyFor?: string | null;
  /** Called once that has been opened, so a reload doesn't open it again. */
  onOpened?: () => void;
}) {
  const { servers } = usePage();
  const s = servers.find((x) => x.id === id);
  return (
    <Drawer open={!!id} onClose={onClose} title={s ? `${s.label} settings` : "Toolbox settings"} subtitle="Its connected servers, options, and whether it is running." width={820}>
      {id && <Body key={id} id={id} label={s?.label ?? id} tab={tab} onTab={onTab} replaceKeyFor={replaceKeyFor ?? null} onOpened={onOpened} />}
    </Drawer>
  );
}

function Body({
  id,
  label,
  tab,
  onTab,
  replaceKeyFor,
  onOpened
}: {
  id: string;
  label: string;
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  replaceKeyFor: string | null;
  onOpened?: () => void;
}) {
  const file = useResource(() => getGatewayFile(id), [id]);
  const proc = useProcess(id);
  const toast = useToast();
  const { reload: reloadPage } = usePage();
  const live = useLive(id);
  // When this view last wrote; the gateway gets a few seconds to apply it.
  const [changedAt, setChangedAt] = useState<number | null>(null);
  // What the last write said about restarting, for a toolbox that reports no live state.
  const [restartSaid, setRestartSaid] = useState(false);
  const [stale, setStale] = useState(false);
  const [loosen, setLoosen] = useState<{ title: string; body?: string; reasons: string[]; run: () => Promise<void> } | null>(null);
  const [loosenBusy, setLoosenBusy] = useState(false);
  const [loosenError, setLoosenError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);

  const f = file.data;
  const broken = !!f?.broken;
  // A broken file can only be repaired in the raw editor.
  const current: SettingsTab = broken && (tab === "servers" || tab === "options") ? "file" : tab;

  const write: Write = (fn, done, loosenTitle = "Save a change that lets more through?", loosenBody) => {
    if (!f) return Promise.resolve(false);
    const finish = (r: GatewayWriteResult) => {
      toast.show("ok", done);
      // An older backend always says true; a live-aware one says whether it really is.
      // Every write gives a live toolbox a few seconds to apply it before any restart words show.
      setChangedAt(Date.now());
      setRestartSaid((r as { restartNeeded?: boolean }).restartNeeded !== false);
      file.reload();
      live.reload();
      reloadPage();
    };
    return fn(f.digest)
      .then((r) => {
        finish(r);
        return true;
      })
      .catch((err) => {
        if (err instanceof ApiError && err.needsLoosenAck) {
          return new Promise<boolean>((resolve) => {
            setLoosenError(null);
            setLoosen({
              title: loosenTitle,
              body: loosenBody,
              reasons: loosensOf(err),
              run: () =>
                fn(f.digest, { loosens: true }).then((r) => {
                  finish(r);
                  resolve(true);
                })
            });
          });
        }
        if (isStale(err)) setStale(true);
        else toast.show("bad", errorText(err));
        return false;
      });
  };

  const p = proc.data;
  const running = !!p && (p.externallyRunning || p.state === "running" || p.state === "starting");
  const l = live.data;
  const refused = !!l?.processes.some((x) => x.refusal);
  const needRestart =
    running &&
    (l && l.running
      ? refused || (!l.applied && (changedAt === null || Date.now() - changedAt > 6000))
      : restartSaid || (f && !f.broken && f.restartNeededFor.length > 0));

  const tabs = broken
    ? [
        { id: "file" as const, label: "Settings file" },
        { id: "run" as const, label: "Run" }
      ]
    : [
        { id: "servers" as const, label: "Connected servers", count: f?.config?.upstreams.length },
        { id: "options" as const, label: "Toolbox options" },
        { id: "run" as const, label: "Run" },
        { id: "file" as const, label: "Settings file" }
      ];

  return (
    <div className="flex flex-col gap-5">
      {needRestart && (
        <Banner
          tone="warn"
          role="status"
          title="Restart needed for changes to take effect"
          actions={
            p?.managed && !p.externallyRunning ? (
              <Button
                size="sm"
                variant="primary"
                icon="refresh"
                loading={restarting}
                onClick={() => {
                  setRestarting(true);
                  restartGateway(id)
                    .then(() => {
                      toast.show("ok", `${label} restarted with the new settings.`);
                      setChangedAt(null);
                      proc.reload();
                      file.reload();
                    })
                    .catch((err) => toast.show("bad", errorText(err)))
                    .finally(() => setRestarting(false));
                }}
              >
                Restart toolbox
              </Button>
            ) : undefined
          }
        >
          {refused && f && f.restartNeededFor.length > 0
            ? `${f.restartNeededFor[0]}`
            : refused
              ? "The running toolbox can only take this change when it starts again. "
              : "The running toolbox hasn't picked up this change. "}
          {refused && f && f.restartNeededFor.length > 0
            ? ""
            : p?.externallyRunning
              ? "An AI app runs it: quit that app completely and open it again."
              : "It still uses the old settings until it restarts."}
        </Banner>
      )}
      {stale && (
        <Banner
          tone="warn"
          title="This changed since you opened it. Reload and try again."
          actions={
            <Button
              size="sm"
              icon="refresh"
              onClick={() => {
                setStale(false);
                file.reload();
              }}
            >
              Reload settings
            </Button>
          }
        />
      )}
      {f?.broken && (
        <Banner tone="danger" role="alert" title="This toolbox's settings file can't be loaded">
          {f.broken}
        </Banner>
      )}

      <Tabs items={tabs} value={current} onChange={onTab} label="Toolbox settings" />
      <div role="tabpanel" id={tabPanelId(current)} aria-labelledby={tabId(current)}>
        {current === "run" ? (
          <ProcessControl id={id} label={label} />
        ) : file.error && !f ? (
          <Banner tone="danger" title="The toolbox's settings file could not be read" actions={<Button size="sm" icon="refresh" onClick={file.reload}>Try again</Button>}>
            {errorText(file.error)}
          </Banner>
        ) : !f ? (
          <Skeleton lines={6} />
        ) : current === "file" ? (
          <FileEditor id={id} file={f} write={write} />
        ) : f.broken === null && current === "servers" ? (
          <Servers
            id={id}
            file={f}
            write={write}
            live={l ?? null}
            running={running}
            onReload={() => { setChangedAt(Date.now()); file.reload(); live.reload(); reloadPage(); }}
            start={replaceKeyFor ? { kind: "replace-key", server: replaceKeyFor } : undefined}
            onStarted={onOpened}
          />
        ) : f.broken === null ? (
          <Options key={f.digest} id={id} file={f} write={write} />
        ) : null}
      </div>

      <ConfirmLoosen
        open={!!loosen}
        title={loosen?.title ?? ""}
        onCancel={() => setLoosen(null)}
        confirmLabel="Save anyway"
        busy={loosenBusy}
        error={loosenError}
        consequences={loosen?.reasons}
        onConfirm={() => {
          if (!loosen) return;
          setLoosenBusy(true);
          loosen
            .run()
            .then(() => setLoosen(null))
            .catch((err) => setLoosenError(errorText(err)))
            .finally(() => setLoosenBusy(false));
        }}
      >
        {loosen?.body ?? "This change lets more through than before, so it needs your confirmation."}
      </ConfirmLoosen>
    </div>
  );
}

/* ----------------------------------------------------------------- servers */

/** What the server list opens on: the list itself, one server's form, or an empty form ("Add one by hand"). */
export type ServersStart = { kind: "edit"; server: string } | { kind: "by-hand" } | { kind: "replace-key"; server: string };

export function Servers({
  id,
  file,
  write,
  live,
  running,
  onReload,
  start,
  onStarted
}: {
  id: string;
  file: GatewayFileView;
  write: Write;
  live: LiveResponse | null;
  running: boolean;
  onReload: () => void;
  start?: ServersStart;
  onStarted?: () => void;
}) {
  const ups = file.config.upstreams;
  const { nav } = usePage();
  const toast = useToast();
  const signIns = useSignIns();
  const [adding, setAdding] = useState(false);
  const [fixing, setFixing] = useState<{ upstream: Upstream; action: FixAction; path?: string } | null>(null);
  const [editing, setEditing] = useState<{ original: string | null; draft: ServerDraft } | null>(() => {
    if (start?.kind === "by-hand") return { original: null, draft: emptyServer() };
    const u = start ? ups.find((x) => x.name === start.server) : undefined;
    // "Replace the key" for a server with no single locked key opens its form, where its keys are.
    if (u && start?.kind === "replace-key" && keyOf(u)) return null;
    return u ? { original: u.name, draft: draftFrom(u) } : null;
  });
  // Home's "Replace the key for …" opens the dialog straight away (UT2 NEW-3).
  const [replacing, setReplacing] = useState<string | null>(() => {
    const u = start?.kind === "replace-key" ? ups.find((x) => x.name === start.server) : undefined;
    return u ? keyOf(u) : null;
  });
  useEffect(() => {
    if (start) onStarted?.();
    // Once, on opening.
  }, []);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // Every hook runs before any early return below, so each render calls the same hooks.
  const recent = useRecentFailures(id);

  if (editing) {
    const taken = ups.map((u) => u.name).filter((n) => n !== editing.original);
    const problem = draftProblem(editing.draft, taken);
    const save = () => {
      setTried(true);
      if (problem) return;
      setBusy(true);
      lockKeys(upstreamFrom(editing.draft), file.keptSecret)
        .then((up) =>
          write(
        (digest, ack) => (editing.original ? updateUpstream(id, editing.original, up, digest, ack) : addUpstream(id, up, digest, ack)),
        editing.original ? `${up.name} was saved.` : `${up.name} was added.`,
        "Save this server?"
          )
        )
        .then((ok) => ok && setEditing(null))
        .catch((err) => toast.show("bad", errorText(err)))
        .finally(() => setBusy(false));
    };
    return (
      <div className="flex flex-col gap-5">
        <SubHead sub={editing.original ? "Values shown as kept secret stay as they are unless you type a new one." : undefined}>
          {editing.original ? `Edit ${editing.original}` : "Add a server"}
        </SubHead>
        <ServerEditor
          value={editing.draft}
          onChange={(draft) => setEditing({ ...editing, draft })}
          nameLocked={!!editing.original}
          secret={file.keptSecret}
          literalWarning
        />
        {tried && problem && (
          <p role="alert" className="text-[13px] font-medium text-bad">
            {problem}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 border-t border-faint pt-5">
          <Button variant="ghost" onClick={() => setEditing(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="check" onClick={save} loading={busy}>
            {editing.original ? "Save server" : "Add server"}
          </Button>
        </div>
      </div>
    );
  }

  // "Choose the folder again", "Replace the key", "Sign in again": the same setup screen the add flow uses, saving in place.
  if (fixing)
    return (
      <AddServerFlow
        gatewayId={id}
        fixUpstream={fixing}
        onCancel={() => {
          resetAddServerFlow();
          setFixing(null);
        }}
        onDone={(r) => {
          resetAddServerFlow();
          setFixing(null);
          toast.show("ok", `${r.upstreamName} was saved.`);
          onReload();
        }}
      />
    );

  if (adding)
    return (
      <AddServerFlow
        gatewayId={id}
        onCancel={() => {
          resetAddServerFlow();
          setAdding(false);
        }}
        onDone={(r) => {
          setAdding(false);
          toast.show("ok", `${r.upstreamName} was added.`);
          onReload();
        }}
      />
    );

  const only = ups.length === 1;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13.5px] text-soft">
          The servers this toolbox sits in front of. <Help term="connectedServer" />
        </p>
        <span className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon="edit"
            onClick={() => {
              setTried(false);
              setEditing({ original: null, draft: emptyServer() });
            }}
          >
            Add one by hand
          </Button>
          <Button size="sm" variant="primary" icon="plus" onClick={() => setAdding(true)}>
            Add a server
          </Button>
        </span>
      </div>
      <MoveKeysBanner id={id} upstreams={ups} digest={file.digest} onMoved={onReload} />
      <ReplaceKeyDialog
        secret={replacing}
        onClose={() => setReplacing(null)}
        onSaved={() => {
          setReplacing(null);
          toast.show("ok", "The new key is saved. The server is tried again with it.");
          onReload();
        }}
      />
      <ul className="flex flex-col gap-2">
        {ups.map((u) => {
          const liveState = liveOf(live, u.name);
          /*
           * Connected, but its calls fail (a wrong key, most often): shown with
           * the fix Home pointed at, not as a healthy row (UT2 NEW-3, UT3).
           */
          const failedCalls = (recent.data ?? []).find((f) => f.server === u.name);
          const state =
            liveState && liveState.state === "connected" && failedCalls
              ? { ...liveState, state: "failed" as const, problem: problemFromFailures(u, failedCalls) }
              : liveState;
          const failing = running && !!live?.running && !!state && (state.state === "failed" || state.state === "needs-sign-in");
          const ended = !failing && signInEnded(u, signIns.data ?? null);
          return (
          <li key={u.name} className="flex flex-wrap items-center gap-3 rounded-[18px] border border-line p-3.5">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-sunken text-muted">
              <Icon name={u.transport === "http" ? "external" : "server"} size={18} />
            </span>
            <span className="min-w-0 flex-1">
              <code className="mono text-[14px] font-semibold">{u.name}</code>
              <span className="mt-0.5 block truncate text-[12.5px] text-soft">
                {u.transport === "http" ? `Remote server · ${u.url}` : `Runs on this computer · ${[u.command, ...(u.args ?? [])].join(" ")}`}
              </span>
              <span className="mt-1 block" role="status">
                <ServerDot live={live} running={running} state={state} />
              </span>
            </span>
            {u.on_injection && <Pill>{INJECTION[u.on_injection].label}</Pill>}
            <span className="flex gap-1">
              <Button
                size="sm"
                variant="ghost"
                icon="edit"
                onClick={() => {
                  setTried(false);
                  setEditing({ original: u.name, draft: draftFrom(u) });
                }}
              >
                Edit
              </Button>
              <IconButton
                icon="trash"
                label={only ? `${u.name} is the only server and can't be removed` : `Remove ${u.name}`}
                size={36}
                disabled={only}
                onClick={() => setRemoving(u.name)}
              />
            </span>
            {failing && state && (
              <ServerProblem
                gatewayId={id}
                upstream={u}
                state={state}
                onEdit={(action) => {
                  if (action === "choose-folder" || action === "replace-key" || action === "sign-in") {
                    const path = (state.problem?.detail as { path?: string } | undefined)?.path;
                    setFixing({ upstream: u, action, ...(path ? { path } : {}) });
                    return;
                  }
                  setTried(false);
                  setEditing({ original: u.name, draft: draftFrom(u) });
                }}
                onFixed={onReload}
                onAllowAddress={() => go(pageHref(nav, "/protection", { server: id }))}
              />
            )}
            {ended && (
              // The locked keys say the sign-in has ended, even if the server has not failed yet.
              <ServerProblem
                gatewayId={id}
                upstream={u}
                state={{ name: u.name, state: "needs-sign-in", since: "", attempts: 0, tool_count: 0 }}
                onEdit={(action) => (action === "sign-in" ? setFixing({ upstream: u, action }) : setEditing({ original: u.name, draft: draftFrom(u) }))}
                onFixed={onReload}
                onAllowAddress={() => undefined}
              />
            )}
          </li>
          );
        })}
      </ul>
      {only && (
        <p className="text-[13px] text-soft">
          A toolbox needs at least one server, so the last one can't be removed. Add another first, or remove the whole toolbox from the console.
        </p>
      )}
      <Dialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        tone="danger"
        title={`Remove ${removing}?`}
        description={removeWords(ups.find((u) => u.name === removing))}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRemoving(null)} disabled={busy}>
              Keep server
            </Button>
            <Button
              variant="danger"
              loading={busy}
              onClick={() => {
                const name = removing!;
                setBusy(true);
                write((digest) => removeUpstream(id, name, digest), `${name} was removed.`)
                  .then(() => setRemoving(null))
                  .finally(() => setBusy(false));
              }}
            >
              Remove server
            </Button>
          </>
        }
      />
    </div>
  );
}

/** What removing a server does, exactly: its rules go, its locked keys stay until removed in Settings. */
function removeWords(u: { env?: Record<string, unknown>; headers?: Record<string, unknown>; oauth?: unknown } | undefined): string {
  const refs = [...Object.values(u?.env ?? {}), ...Object.values(u?.headers ?? {}), u?.oauth]
    .map((v) => (v && typeof v === "object" && typeof (v as { secret?: unknown }).secret === "string" ? (v as { secret: string }).secret : null))
    .filter((v): v is string => v !== null);
  const keys = [...new Set(refs)];
  return (
    "Your AI app loses this server's tools, and the protection rules made for them are removed too." +
    (keys.length > 0
      ? ` Its locked ${keys.length === 1 ? "key" : "keys"} (${keys.join(", ")}) ${keys.length === 1 ? "stays" : "stay"} saved; remove ${keys.length === 1 ? "it" : "them"} under Settings & help, Locked keys, if you no longer need ${keys.length === 1 ? "it" : "them"}.`
      : "")
  );
}

/**
 * Values whose names say they are keys (TOKEN, KEY, SECRET, PASSWORD...) go
 * into the locked keys before the server is saved, and the settings file only
 * names them: the same rule the Add a server form's Advanced tab follows, so
 * "Add one by hand" never writes a key out as plain text.
 */
async function lockKeys<U extends { name: string; env?: Record<string, unknown>; headers?: Record<string, unknown> }>(up: U, kept?: string): Promise<U> {
  const lock = async (record: Record<string, unknown> | undefined): Promise<Record<string, unknown> | undefined> => {
    if (!record) return record;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string" && value !== "" && value !== kept && !/\$\{[^}]*\}/.test(value) && isKeyName(key)) {
        const prefix = /^(Bearer|Basic|Token) /i.exec(value)?.[0];
        const secret = prefix ? value.slice(prefix.length) : value;
        // No name asked for: the console picks one that is free, so no other server's key is overwritten.
        const made = await onboardingApi.createSecret({ label: `${up.name} ${key}`, value: secret });
        out[key] = prefix ? { secret: made.name, prefix } : { secret: made.name };
      } else out[key] = value;
    }
    return out;
  };
  const env = await lock(up.env);
  const headers = await lock(up.headers);
  return { ...up, ...(env ? { env } : {}), ...(headers ? { headers } : {}) };
}

/* ----------------------------------------------------------------- options */

function Row({ title, help, technical, children, onSave, dirty, busy, onReset }: {
  title: ReactNode;
  help: ReactNode;
  technical: string;
  children: ReactNode;
  onSave?: () => void;
  dirty?: boolean;
  busy?: boolean;
  onReset?: () => void;
}) {
  return (
    <div className="grid gap-3 border-b border-faint py-5 first:pt-0 last:border-b-0 md:grid-cols-[1fr_minmax(0,300px)]">
      <div className="min-w-0">
        <p className="flex flex-wrap items-baseline gap-x-2 text-[14.5px] font-semibold">
          {title} <code className="mono text-[11.5px] font-normal text-soft">{technical}</code>
        </p>
        <div className="mt-1 text-[13px] text-soft">{help}</div>
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        {children}
        {(onSave || onReset) && (
          <div className="flex flex-wrap justify-end gap-2">
            {onReset && (
              <Button size="sm" variant="ghost" onClick={onReset} disabled={busy}>
                Use the default
              </Button>
            )}
            {onSave && (
              <Button size="sm" variant="primary" onClick={onSave} disabled={!dirty} loading={busy}>
                Save setting
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Options({ id, file, write }: { id: string; file: GatewayFileView; write: Write }) {
  const c: GatewayConfig = file.config;
  const raw = (file.text ?? "").match(/^(\w+):/gm)?.map((k) => k.slice(0, -1)) ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const save = (path: Parameters<typeof setGatewaySetting>[1], value: unknown, done: string, loosenTitle?: string) => {
    setBusy(path);
    return write((digest, ack) => setGatewaySetting(id, path, value, digest, ack), done, loosenTitle).finally(() => setBusy(null));
  };

  const [name, setName] = useState(c.name);
  const [timeout, setTimeoutS] = useState<number | null>(c.connect_timeout_ms / 1000);
  const [injection, setInjection] = useState<InjectionMode>(c.on_injection);
  const [overrides, setOverrides] = useState<[string, InjectionMode | "accept"][]>(Object.entries(c.injection_overrides));
  const [maxLen, setMaxLen] = useState<number | null>(c.max_tool_name_length ?? null);
  const notify = c.notify === undefined ? "auto" : c.notify ? "on" : "off";
  const overridesValue = Object.fromEntries(overrides.filter(([t]) => t.trim()).map(([t, m]) => [t.trim(), m]));

  return (
    <div className="flex flex-col">
      <Row
        title="Name"
        technical="name"
        help={
          <>
            Shown in the activity log and to your AI app. Renaming moves the toolbox to a new identity: tools you turned off, pre-approvals and reviewed tool
            changes are stored under the old name and stop applying, so it counts as loosening.
          </>
        }
        dirty={name.trim() !== c.name && !!name.trim()}
        busy={busy === "name"}
        onSave={() => save("name", name.trim(), "The toolbox was renamed.", "Rename this toolbox?")}
      >
        <TextInput value={name} onChange={setName} mono aria-label="Toolbox name" />
      </Row>
      <Row
        title="Time to wait for each server to start"
        technical="connect_timeout_ms"
        help="Your toolbox connects every server before serving any tool. A slow server gets this long before the toolbox gives up and says which one failed."
        dirty={timeout !== null && timeout * 1000 !== c.connect_timeout_ms}
        busy={busy === "connect_timeout_ms"}
        onSave={() => save("connect_timeout_ms", Math.round(timeout! * 1000), "The start-up wait was saved.")}
        onReset={raw.includes("connect_timeout_ms") ? () => save("connect_timeout_ms", null, "The start-up wait is back to 20 seconds.") : undefined}
      >
        <NumberInput value={timeout} onChange={setTimeoutS} min={1} unit="seconds" aria-label="Seconds to wait" />
      </Row>
      <Row
        title={<>Hidden instructions in tool descriptions <Help term="HMCP005" /></>}
        technical="on_injection"
        help={INJECTION[injection].explain + " Each server can have its own setting too."}
        dirty={injection !== c.on_injection}
        busy={busy === "on_injection"}
        onSave={() => save("on_injection", injection, "Hidden-instruction handling was saved.", "Handle hidden instructions less strictly?")}
      >
        <Select
          value={injection}
          onChange={setInjection}
          aria-label="Hidden instructions"
          options={(["strip", "deny", "annotate"] as const).map((m) => ({ value: m, label: INJECTION[m].label }))}
        />
      </Row>
      <Row
        title="Descriptions you checked"
        technical="injection_overrides"
        help="For a tool whose description was flagged by mistake. Name the tool as your AI app sees it, such as files__read_file."
        dirty={JSON.stringify(overridesValue) !== JSON.stringify(c.injection_overrides)}
        busy={busy === "injection_overrides"}
        onSave={() => save("injection_overrides", overridesValue, "Checked descriptions were saved.", "Trust these descriptions?")}
      >
        <div className="flex flex-col gap-2">
          {overrides.map(([tool, mode], i) => (
            <div key={i} className="flex items-center gap-2">
              <TextInput
                value={tool}
                onChange={(v) => setOverrides(overrides.map((o, j) => (j === i ? [v, o[1]] : o)))}
                mono
                aria-label={`Tool ${i + 1}`}
                placeholder="files__read_file"
              />
              <IconButton icon="trash" label={`Remove ${tool || `row ${i + 1}`}`} size={34} onClick={() => setOverrides(overrides.filter((_, j) => j !== i))} />
            </div>
          )).flatMap((row, i) => [
            row,
            <Select
              key={`m${i}`}
              value={overrides[i]![1]}
              onChange={(v) => setOverrides(overrides.map((o, j) => (j === i ? [o[0], v] : o)))}
              aria-label={`How to treat tool ${i + 1}`}
              options={(["accept", "annotate", "strip", "deny"] as const).map((m) => ({ value: m, label: INJECTION[m].label }))}
            />
          ])}
          <div>
            <Button size="sm" variant="ghost" icon="plus" onClick={() => setOverrides([...overrides, ["", "accept"]])}>
              Add a tool
            </Button>
          </div>
        </div>
      </Row>
      <Row
        title="Put the server's name in front of each tool"
        technical="namespace"
        help="Tools are shown as server__tool, so two servers can't offer look-alike tools. Turning it off renames every tool, so rules and switches naming them stop applying."
      >
        <Toggle
          checked={c.namespace}
          disabled={busy === "namespace"}
          onChange={(v) => save("namespace", v, v ? "Tool names now include the server." : "Tool names no longer include the server.", "Rename every tool?")}
          label={c.namespace ? "On" : "Off"}
        />
      </Row>
      <Row
        title="Apply protection changes without a restart"
        technical="policy_reload"
        help="When the protection settings file changes, the running toolbox picks it up straight away. A file with a mistake is ignored and the old settings stay in force."
      >
        <Toggle
          checked={c.policy_reload}
          disabled={busy === "policy_reload"}
          onChange={(v) => save("policy_reload", v, v ? "Protection changes now apply straight away." : "Protection changes now wait for a restart.")}
          label={c.policy_reload ? "On" : "Off"}
        />
      </Row>
      <Row
        title="Longest tool name"
        technical="max_tool_name_length"
        help="AI services refuse a request if any tool name is too long, which breaks every tool at once. A tool with a longer name is held back instead. Empty means no limit."
        dirty={(maxLen ?? undefined) !== c.max_tool_name_length}
        busy={busy === "max_tool_name_length"}
        onSave={() => save("max_tool_name_length", maxLen, maxLen ? "The name limit was saved." : "The name limit was removed.")}
      >
        <NumberInput value={maxLen} onChange={setMaxLen} min={1} unit="letters" aria-label="Longest tool name" />
      </Row>
      <Row
        title="Desktop notifications"
        technical="notify"
        help="Show a notification on this computer when a call waits for you. Automatic means on when an app runs the toolbox on this computer, off when it serves over a web address."
      >
        <Select
          value={notify}
          aria-label="Desktop notifications"
          onChange={(v) => save("notify", v === "auto" ? null : v === "on", "Notification setting saved.")}
          options={[
            { value: "auto", label: "Automatic" },
            { value: "on", label: "On" },
            { value: "off", label: "Off" }
          ]}
        />
      </Row>

      <div className="mt-2 rounded-[18px] bg-sunken/60 p-4">
        <p className="flex items-center gap-2 text-[14.5px] font-semibold">
          <Icon name="lock" size={17} /> Settings the console can't change
        </p>
        <p className="mt-1 text-[13px] text-soft">
          These decide what the console itself may do. If the console could change them, it could give itself permission, so they can only be changed by
          editing the file outside the console.
        </p>
        <dl className="mt-3 grid gap-2 text-[13.5px] sm:grid-cols-2">
          <Guard term="Console may change protection rules" technical="policy_writes" on={file.guarded.policy_writes} />
          <Guard term="Console may reverse an existing decision" technical="policy_overrides" on={file.guarded.policy_overrides} />
        </dl>
      </div>
    </div>
  );
}

function Guard({ term, technical, on }: { term: string; technical: string; on: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl bg-surface px-3 py-2.5">
      <dt>
        {term}
        <code className="mono block text-[11.5px] text-soft">{technical}</code>
      </dt>
      <dd>
        <Pill tone={on ? "ok" : "neutral"}>{on ? "Allowed" : "Not allowed"}</Pill>
      </dd>
    </div>
  );
}

/* -------------------------------------------------------------------- file */

function FileEditor({ id, file, write }: { id: string; file: FileView; write: Write }) {
  const [text, setText] = useState(file.text ?? "");
  const [preview, setPreview] = useState<GatewayFilePreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(file.text ?? "");
    setPreview(null);
  }, [file.digest]);

  if (file.text === null) {
    return (
      <EmptyState icon="file" title="This file has to be fixed in a text editor">
        It isn't readable as a settings file at all, so the console can't show it. Open it in a text editor, fix it, then reopen these settings.
        <span className="mt-2 block">
          <Path>{file.path}</Path>
        </span>
      </EmptyState>
    );
  }

  const check = () => {
    setChecking(true);
    setError(null);
    previewGatewayFile(id, text)
      .then(setPreview)
      .catch((err) => setError(errorText(err)))
      .finally(() => setChecking(false));
  };
  const save = () => {
    setSaving(true);
    write(
      (digest, ack) => saveGatewayFile(id, text, digest, ack),
      file.broken ? "The settings file was repaired." : "The settings file was saved.",
      file.broken ? "Save the repaired settings file?" : "Save the edited settings file?",
      file.broken ? "This file couldn't be loaded, so the console can't compare what your fix changes. Check it carefully before saving." : undefined
    ).finally(() => setSaving(false));
  };
  const dirty = text !== file.text;
  const checked = preview && dirty;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13.5px] text-soft">
        The toolbox's whole settings file, for changes the forms don't cover. Keys in your locked keys appear only by name. A
        key still written out in the file shows as <code className="mono">[kept secret]</code>; leave that marker and the stored value is kept.
        The protection-settings entry and the two settings the console can't change are refused here.
        <span className="mt-1 block">
          <Path>{file.path}</Path>
        </span>
      </p>
      <YamlEditor
        value={text}
        onChange={(v) => {
          setText(v);
          setPreview(null);
        }}
        label="Settings file"
        rows={18}
        error={preview && !preview.valid ? preview.error : null}
      />
      {error && (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      )}
      {checked && preview.valid && (
        <>
          <SubHead>What changes</SubHead>
          <DiffView before={file.text ?? ""} after={text} label="Changes to the settings file" />
          {file.broken ? (
            <Banner tone="warn" title="Saving needs your confirmation">
              This file couldn't be loaded, so the console can't compare what your fix changes.
            </Banner>
          ) : (
            preview.loosens.length > 0 && (
              <Banner tone="warn" title="This lets more through">
                <ul className="mt-1 list-disc pl-5">
                  {preview.loosens.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              </Banner>
            )
          )}
        </>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="ghost"
          onClick={() => {
            setText(file.text ?? "");
            setPreview(null);
          }}
          disabled={!dirty}
        >
          Undo my edits
        </Button>
        {checked && preview.valid ? (
          <Button variant="primary" icon="check" onClick={save} loading={saving}>
            {file.broken ? "Save repaired file" : "Save settings file"}
          </Button>
        ) : (
          <Button variant="primary" onClick={check} loading={checking} disabled={!dirty}>
            Check changes
          </Button>
        )}
      </div>
      <p className="text-[12.5px] text-soft">Changes to servers reach a running toolbox straight away; anything else applies the next time it starts. {fmt.plural(text.split("\n").length, "line")}.</p>
    </div>
  );
}
