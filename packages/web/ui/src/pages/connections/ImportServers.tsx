import { useState } from "react";
import {
  connectApi,
  type AppServer,
  type ConnectClient,
  type ConnectImportResult,
  type ConnectImportUndoResult,
  type ConnectScope
} from "../../api/connect";
import { Banner, Button, Checkbox, ConfirmLoosen, Dialog, Icon, Pill, Skeleton, useResource } from "../../kit";
import {
  CLOUD_CONNECTORS_NOTE,
  appLabel,
  bringLabel,
  errorText,
  importTicked,
  importedTitle,
  loosensOf,
  plain,
  quitFirst,
  sentence,
  serverKey,
  stillOnNote,
  switchOffSteps
} from "./words";

/**
 * "Bring in servers": the servers an AI app runs by itself, moved into the
 * toolbox it is connected to, so every call they make is checked.
 *
 * Each chosen server is tested first. The ones that connect are added to the
 * toolbox and taken out of the app's own settings (a backup is kept); the
 * ones that don't stay in the app as they were, with why. A Claude Desktop
 * extension is never changed: the person switches it off in Claude, and this
 * shows "Still on" until they have.
 *
 * It loads its own copy of the app list, so "Check again" after switching an
 * extension off is one reload, wherever this is shown.
 */

/*
 * The last result per app, kept outside React: the page around this reloads
 * after a change, and a remount must not take away what was done and the
 * steps still to do.
 */
const kept: Record<string, ConnectImportResult | undefined> = {};

export function ImportServers({ scope, projectDir }: { scope: ConnectScope; projectDir?: string }) {
  const clients = useResource(() => connectApi.clients(projectDir), [projectDir]);
  const client = clients.data?.clients.find((c) => c.scope === scope) ?? null;
  const [ticked, setTicked] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loosens, setLoosens] = useState<string[] | null>(null);
  const [result, setResultState] = useState<ConnectImportResult | null>(kept[scope] ?? null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undone, setUndone] = useState<ConnectImportUndoResult | null>(null);
  const setResult = (r: ConnectImportResult | null) => {
    kept[scope] = r ?? undefined;
    setResultState(r);
  };

  if (!client) {
    if (clients.error) return <Banner tone="danger">{errorText(clients.error)}</Banner>;
    return <Skeleton lines={3} />;
  }
  // Only a toolbox connected from here has servers brought into it this way.
  if (!client.attachedTo) return null;

  const app = appLabel(scope);
  const servers = client.servers ?? [];
  const extensionNow = (id: string) => servers.find((s) => s.source === "extension" && s.extensionId === id);
  const chosen = ticked ?? new Set(importTicked(servers));
  const pickable = servers.filter((s) => s.importable && !(s.source === "extension" && s.inToolbox));
  const picked = pickable.filter((s) => chosen.has(serverKey(s)));
  const toggle = (s: AppServer, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(serverKey(s));
    else next.delete(serverKey(s));
    setTicked(next);
  };

  const bring = (acknowledged: boolean) => {
    setBusy(true);
    setError(null);
    connectApi
      .importServers({
        scope,
        names: picked.filter((s) => s.source === "config").map((s) => s.name),
        extensions: picked.filter((s) => s.source === "extension").map((s) => s.extensionId!),
        ...(client.projectScoped && clients.data?.projectDir ? { projectDir: clients.data.projectDir } : {}),
        acknowledged
      })
      .then((r) => {
        setLoosens(null);
        setTicked(null);
        setResult(r);
        clients.reload();
      })
      .catch((err) => {
        const needs = (err as { detail?: { needs?: string } }).detail?.needs === "loosens";
        if (needs && !acknowledged) setLoosens(loosensOf(err));
        else {
          setLoosens(null);
          setError(errorText(err));
        }
      })
      .finally(() => setBusy(false));
  };

  const undo = () => {
    setBusy(true);
    setError(null);
    connectApi
      .undoImport(scope, client.projectScoped ? clients.data?.projectDir : undefined)
      .then((r) => {
        setConfirmUndo(false);
        setResult(null);
        setUndone(r);
        clients.reload();
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };

  const undoPanel = confirmUndo && (
    <Banner
      tone="warn"
      title={`Give these servers back to ${app}?`}
      actions={
        <>
          <Button size="sm" variant="secondary" onClick={() => setConfirmUndo(false)} disabled={busy}>
            Keep them in the toolbox
          </Button>
          <Button size="sm" variant="danger" onClick={undo} loading={busy}>
            Give them back
          </Button>
        </>
      }
    >
      They are taken out of your toolbox and put back in {app}'s own settings, the way they were. Keys saved for them are removed if nothing else uses them.
    </Banner>
  );

  if (result) {
    const switchOff = result.extensionsToSwitchOff.map((e) => ({ ...e, enabled: extensionNow(e.id)?.enabled ?? e.enabled }));
    return (
      <section className="flex flex-col gap-4" aria-label="Servers brought in">
        <div role="status" className="flex flex-col gap-2 rounded-[18px] bg-ok-tint p-5">
          <p className="flex items-center gap-2.5 text-[16px] font-medium">
            <Icon name="check" size={19} className="text-ok" strokeWidth={2.2} />
            {importedTitle(app, result.imported.length + result.takenOut.length)}
          </p>
          {switchOff.some((e) => e.enabled) && (
            <p className="text-[14px] text-muted">{stillOnNote(switchOff.filter((e) => e.enabled).map((e) => e.name))}</p>
          )}
          {result.imported.length + result.takenOut.length > 0 && (
            <ul className="space-y-1 text-[14px]">
              {result.imported.map((i) => (
                <li key={`i-${i.name}`}>
                  <span className="font-medium">{i.name}</span>
                  <span className="text-muted">
                    {" "}
                    — as “{i.upstream}”, {i.tools === 1 ? "1 tool" : `${i.tools} tools`}
                    {i.keysLocked.length > 0 ? `; ${i.keysLocked.join(", ")} kept in your locked keys` : ""}
                  </span>
                </li>
              ))}
              {result.takenOut.map((t) => (
                <li key={`t-${t.name}`}>
                  <span className="font-medium">{t.name}</span>
                  <span className="text-muted"> — your toolbox already had it; {app}'s own copy was taken out</span>
                </li>
              ))}
            </ul>
          )}
          {result.restartHint && <p className="text-[14px] font-medium">{sentence(plain(result.restartHint))}</p>}
        </div>

        {result.failures.length > 0 && (
          <Banner tone="warn" title={`${result.failures.length === 1 ? "This one stayed" : "These stayed"} in ${app}`}>
            {result.failures.length === 1 ? "It" : "They"} didn't connect when tested, so nothing about {result.failures.length === 1 ? "it" : "them"} was changed.
            <ul className="mt-2 space-y-1">
              {result.failures.map((f) => (
                <li key={f.name}>
                  <span className="font-medium">{f.name}:</span> {sentence(plain(f.message))}
                </li>
              ))}
            </ul>
          </Banner>
        )}

        {switchOff.length > 0 && (
          <div className="flex flex-col gap-3 rounded-[18px] border-[1.5px] border-line p-4">
            <p className="text-[15px] font-semibold">Switch these off in Claude</p>
            <ul className="flex flex-col gap-3">
              {switchOff.map((e) => (
                <li key={e.id} className="flex flex-col gap-1">
                  <span className="flex items-center gap-2">
                    <span className="text-[14px] font-medium">{e.name}</span>
                    {e.enabled ? <Pill tone="warn">Still on</Pill> : <Pill tone="ok">Switched off</Pill>}
                  </span>
                  {e.enabled && <span className="text-[13.5px] text-muted">{switchOffSteps(e.name)}</span>}
                </li>
              ))}
            </ul>
            <div>
              <Button size="sm" variant="secondary" icon="refresh" loading={clients.loading} onClick={clients.reload}>
                Check again
              </Button>
            </div>
          </div>
        )}

        {result.otherApps.length > 0 && (
          <p className="text-[13.5px] text-soft">
            {result.otherApps.join(" and ")} {result.otherApps.length === 1 ? "uses" : "use"} this toolbox too, so {result.otherApps.length === 1 ? "it gets" : "they get"} these servers as well.
          </p>
        )}
        {result.warning && <Banner tone="warn">{sentence(plain(result.warning))}</Banner>}
        {error && (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        )}
        {undoPanel}
        <div className="flex flex-wrap gap-2">
          {client.canUndoImport && !confirmUndo && (
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => setConfirmUndo(true)}>
              Undo
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setResult(null)}>
            Done
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4" aria-label={`Servers ${app} runs itself`}>
      <div>
        <p className="text-[15px] font-semibold">Bring its servers into your toolbox</p>
        <p className="mt-1 text-[13.5px] text-muted">
          {servers.length > 0
            ? `${app} runs these servers itself, so your toolbox doesn't check what they do. Each one you choose is tested first; the ones that connect run through your toolbox instead and are taken out of ${app}'s own settings. A backup is kept, so you can undo it.`
            : `${app} has no servers of its own to bring in.`}
        </p>
      </div>

      {undone && (
        <Banner tone="ok" role="status" title={`Given back to ${app}`}>
          {undone.restored.length > 0 ? `${undone.restored.join(", ")} ${undone.restored.length === 1 ? "is" : "are"} back in ${app}'s own settings. ` : ""}
          {undone.extensions.length > 0
            ? `Switch ${undone.extensions.map((e) => e.name).join(" and ")} back on in Claude, under Settings, then Extensions, if you want Claude to run ${undone.extensions.length === 1 ? "it" : "them"} itself. `
            : ""}
          {sentence(plain(undone.restartHint))}
        </Banner>
      )}

      {servers.length > 0 && <p className="text-[13.5px] text-soft">{quitFirst(app)}</p>}

      {servers.length > 0 && (
        <ul className="flex flex-col gap-3">
          {servers.map((s) => (
            <li key={serverKey(s)} className="rounded-[14px] border border-line p-3">
              <ServerRow server={s} app={app} checked={chosen.has(serverKey(s))} onChange={(on) => toggle(s, on)} />
            </li>
          ))}
        </ul>
      )}

      {scope === "claude-desktop" && <p className="text-[13px] text-soft">{CLOUD_CONNECTORS_NOTE}</p>}

      {(client.imported?.length ?? 0) > 0 && !undone && (
        <p className="text-[13.5px] text-muted">
          Brought in earlier: {client.imported!.map((i) => i.name).join(", ")}.
        </p>
      )}

      {error && (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      )}
      {undoPanel}

      <div className="flex flex-wrap gap-2">
        {pickable.length > 0 && (
          <Button size="sm" variant="primary" icon="plug" disabled={picked.length === 0 || (busy && !loosens)} loading={busy && !loosens} onClick={() => bring(false)}>
            {busy && !loosens ? "Testing each one…" : bringLabel(picked.length)}
          </Button>
        )}
        {client.canUndoImport && !confirmUndo && (
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => setConfirmUndo(true)}>
            Undo bringing them in
          </Button>
        )}
      </div>

      <ConfirmLoosen
        open={loosens !== null}
        onCancel={() => setLoosens(null)}
        onConfirm={() => bring(true)}
        title="Let your toolbox reach these servers?"
        consequences={loosens ?? []}
        confirmLabel="Bring them in"
        cancelLabel="Don't bring them in"
        busy={busy}
      >
        At least one of these servers runs on this computer or your local network, which your toolbox only reaches once its allowed addresses
        are widened.
      </ConfirmLoosen>
    </section>
  );
}

function ServerRow({ server: s, app, checked, onChange }: { server: AppServer; app: string; checked: boolean; onChange: (on: boolean) => void }) {
  const pills = (
    <span className="ml-2 inline-flex flex-wrap gap-1.5 align-middle">
      {s.source === "extension" && <Pill>Extension</Pill>}
      {s.inToolbox && s.source === "config" && <Pill tone="warn">In both</Pill>}
      {s.inToolbox && s.source === "extension" && (s.enabled ? <Pill tone="warn">Still on</Pill> : <Pill tone="ok">Switched off</Pill>)}
      {!s.importable && <Pill>Can't be brought in</Pill>}
    </span>
  );
  const description = !s.importable
    ? sentence(plain(s.reason ?? "It can't be brought in."))
    : s.inToolbox && s.source === "config"
      ? `Your toolbox already has it (as “${s.inToolbox}”), and ${app} still runs its own copy. Tick it to take ${app}'s copy out.`
      : s.inToolbox
        ? s.enabled
          ? `Your toolbox already has it. ${switchOffSteps(s.name)}`
          : "Your toolbox has it, and it is switched off in Claude."
        : [
            s.source === "extension" ? "A Claude extension. It isn't changed here; you switch it off in Claude afterwards." : null,
            s.keysLocked.length > 0 ? `${s.keysLocked.join(", ")} ${s.keysLocked.length === 1 ? "goes" : "go"} into your locked keys.` : null,
            s.needsLocalHttp ? "It runs on this computer or your local network, so you'll be asked to confirm." : null,
            s.upstreamName && s.upstreamName !== s.name ? `In your toolbox it will be called “${s.upstreamName}”.` : null
          ]
            .filter(Boolean)
            .join(" ");
  // An extension the toolbox already has is only switched off in Claude: there is nothing to tick.
  if (!s.importable || (s.inToolbox && s.source === "extension")) {
    return (
      <div className="flex flex-col gap-1 text-[14px]">
        <span className={!s.importable ? "font-medium text-soft" : "font-medium"}>
          {s.name}
          {pills}
        </span>
        <span className="text-[13px] text-soft">{description}</span>
      </div>
    );
  }
  return (
    <Checkbox
      checked={checked}
      onChange={onChange}
      label={
        <span className="font-medium">
          {s.name}
          {pills}
        </span>
      }
      description={description || undefined}
    />
  );
}

/** "Bring in servers" on an app's card: the same, in a dialog. */
export function ImportServersButton({ client, projectDir }: { client: ConnectClient; projectDir?: string }) {
  const [open, setOpen] = useState(false);
  if (!client.attachedTo) return null;
  const app = appLabel(client.scope);
  return (
    <>
      <Button size="sm" variant="secondary" icon="plus" onClick={() => setOpen(true)}>
        Bring in servers
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Bring ${app}'s servers into your toolbox`}
        width={640}
        footer={<Button onClick={() => setOpen(false)}>Close</Button>}
      >
        <ImportServers scope={client.scope} {...(projectDir ? { projectDir } : {})} />
      </Dialog>
    </>
  );
}
