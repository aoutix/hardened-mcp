import { useEffect, useRef, useState } from "react";
import { connectApi, type ConnectClient, type ConnectScope } from "../../api/connect";
import type { AttachResponse } from "../../api/onboarding";
import { Banner, Button, Icon, LinkButton, Pill, Skeleton, cx, useResource } from "../../kit";
import { onboardingApi } from "../add/client";
import { Path } from "./shared";
import { ImportServers, ImportServersButton } from "./ImportServers";
import { UndoConnection } from "./UndoConnection";
import { refreshedLine } from "./connect-app-words";
import { APP_DOWNLOADS, appLabel, attachLine, canAttach, connectedLine, connectionOf, errorText, labelWithFolder, plain, runningDirectly, sentence } from "./words";

/**
 * Connect a gateway to an AI app in one click (Claude Desktop, Claude Code,
 * Cursor, VS Code, Windsurf): lists the apps found, writes the entry, says
 * "Restart <app> once". Used by the Connect wizard and by /start.
 */
export interface AttachAppProps {
  gatewayId: string;
  onDone: (result: AttachResponse & { appLabel: string; scope: ConnectScope }) => void;
  compact?: boolean;
  /** Offer only this app (the wizard's "Connect it to your toolbox" on one card). */
  scope?: string;
}

/*
 * The last result, kept outside React: connecting can register things the
 * shell notices, and a remount must not take away the "restart once" words.
 */
const kept: { done: (AttachResponse & { appLabel: string; scope: ConnectScope }) | null } = { done: null };

export function AttachApp({ gatewayId, onDone, compact, scope }: AttachAppProps) {
  const clients = useResource(() => connectApi.clients(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ scope: string; text: string } | null>(null);
  const [done, setDoneState] = useState(kept.done && (!scope || kept.done.scope === scope) ? kept.done : null);
  const setDone = (d: typeof kept.done) => {
    kept.done = d;
    setDoneState(d);
  };
  const [undoing, setUndoing] = useState<ConnectClient | null>(null);
  /*
   * The pressed "Connect" button goes away with the result, so focus moves to
   * the result itself rather than dropping to the page: a keyboard or screen
   * reader user lands on "Restart <app> once".
   */
  const result = useRef<HTMLDivElement>(null);
  const justConnected = useRef(false);
  useEffect(() => {
    if (done && justConnected.current) {
      justConnected.current = false;
      result.current?.focus();
    }
  }, [done]);

  const all = clients.data?.clients ?? [];
  const list = (scope ? all.filter((c) => c.scope === scope) : all)
    .filter((c) => !compact || c.installed !== false || c.exists)
    .sort((a, b) => rank(a) - rank(b));

  const attach = (c: ConnectClient) => {
    setBusy(c.scope);
    setError(null);
    onboardingApi
      .attach({ gatewayId, scope: c.scope, ...(c.projectScoped && clients.data?.projectDir ? { projectDir: clients.data.projectDir } : {}) })
      .then((r) => {
        const label = appLabel(c.scope);
        justConnected.current = true;
        setDone({ ...r, appLabel: label, scope: c.scope });
        onDone({ ...r, appLabel: label, scope: c.scope });
        clients.reload();
      })
      .catch((err) => setError({ scope: c.scope, text: errorText(err) }))
      .finally(() => setBusy(null));
  };

  if (done) {
    const client = all.find((c) => c.scope === done.scope) ?? null;
    const ownServers = client?.servers ? runningDirectly(client.servers).length : 0;
    return (
      <div className="flex flex-col gap-4">
        <div ref={result} tabIndex={-1} role="status" className="flex flex-col gap-3 rounded-[18px] bg-ok-tint p-5 outline-none focus-visible:outline-2 focus-visible:outline-[var(--focus)]">
          <p className="flex items-center gap-2.5 text-[17px] font-medium">
            <Icon name="check" size={20} className="text-ok" strokeWidth={2.2} />
            {done.refreshed ? `Updated ${done.appLabel}` : done.alreadyConnected ? `${done.appLabel} was already connected` : `Restart ${done.appLabel} once`}
          </p>
          <p className="text-[14px] text-muted">
            {done.refreshed
              ? refreshedLine(done.appLabel, done.refreshed)
              : done.alreadyConnected
              ? `${done.leftAsIs ? `${sentence(plain(done.leftAsIs))} ` : ""}Nothing needed changing.${ownServers > 0 ? " Its own servers still run directly; bring them in below." : ""}`
              : `${done.appLabel} reads its list of servers when it opens, so it needs one restart to find your toolbox. After that, servers you add show up by themselves.`}
          </p>
          {done.restartHint && <p className="text-[14px] font-medium">{sentence(plain(done.restartHint))}</p>}
        </div>
        <div className="flex flex-col gap-1 text-[12.5px] text-soft">
          <span>
            Changed: <Path>{done.configPath}</Path>
          </span>
          {done.backupPath && (
            <span>
              Backup of how it was: <Path>{done.backupPath}</Path>
            </span>
          )}
        </div>
        {client?.attachedTo && <ImportServers scope={client.scope} {...(clients.data?.projectDir ? { projectDir: clients.data.projectDir } : {})} />}
        <div className="flex flex-wrap gap-2">
          {client && (
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => setUndoing({ ...client, canRevert: true })}>
              Undo
            </Button>
          )}
          {!scope && (
            <Button size="sm" variant="ghost" icon="plug" onClick={() => setDone(null)}>
              Connect another app
            </Button>
          )}
        </div>
        <UndoConnection
          client={undoing}
          projectDir={clients.data?.projectDir}
          onClose={() => setUndoing(null)}
          onDone={() => {
            setDone(null);
            clients.reload();
          }}
        />
      </div>
    );
  }

  if (clients.error && !clients.data)
    return (
      <Banner tone="danger" title="Your apps could not be checked" actions={<Button size="sm" icon="refresh" onClick={clients.reload}>Check again</Button>}>
        {errorText(clients.error)}
      </Banner>
    );
  if (!clients.data)
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {[0, 1].map((i) => (
          <div key={i} className="rounded-[18px] border border-line p-4">
            <Skeleton lines={2} />
          </div>
        ))}
      </div>
    );

  return (
    <div className="flex flex-col gap-3">
      {!scope && <p className="text-[14px] text-muted">Pick the app you talk to. One click adds your toolbox to it; nothing else in the app changes.</p>}
      {list.length === 0 && (
        <div className="flex flex-col gap-3 rounded-[18px] border border-line p-4">
          <p className="text-[14px] font-medium">No AI app was found on this computer.</p>
          <p className="text-[13.5px] text-muted">Install one of these, open it once, then come back here and press Check again.</p>
          <div className="flex flex-wrap gap-2">
            {APP_DOWNLOADS.map((a) => (
              <LinkButton key={a.url} href={a.url} external size="sm" iconRight="external">
                Get {a.label}
              </LinkButton>
            ))}
            <Button size="sm" variant="primary" icon="refresh" loading={clients.loading} onClick={clients.reload}>
              Check again
            </Button>
          </div>
        </div>
      )}
      <ul className={cx("grid gap-3", !scope && "sm:grid-cols-2")}>
        {list.map((c) => {
          const ok = canAttach(c);
          const connected = c.alreadyAdopted;
          return (
            <li key={c.scope} className={cx("flex min-w-0 flex-col gap-2 rounded-[18px] border-[1.5px] border-line p-4", !ok && !connected && "bg-sunken/40")}>
              <span className="flex items-start gap-2">
                <span className={cx("min-w-0 flex-1 text-[15px] font-semibold", !ok && !connected && "text-soft")}>{labelWithFolder(c, clients.data?.projectDir)}</span>
                {connected ? <Pill tone="ok">Connected</Pill> : !ok && <Pill>{c.error ? "Can't be read" : "Not found"}</Pill>}
              </span>
              <span className="text-[13px] text-soft">
                {c.error
                  ? sentence(plain(c.error))
                  : connected
                    ? connectedLine(c.servers, connectionOf(c))
                    : ok
                      ? attachLine(c.servers?.length ?? c.serverCount)
                      : "This app isn't on this computer."}
              </span>
              {error?.scope === c.scope && (
                <p role="alert" className="text-[13px] font-medium text-bad">
                  {error.text}
                </p>
              )}
              <div className="mt-auto flex flex-wrap gap-2 pt-1">
                {ok && !connected && (
                  <Button size="sm" variant="primary" icon="plug" loading={busy === c.scope} disabled={!!busy && busy !== c.scope} onClick={() => attach(c)}>
                    Connect {appLabel(c.scope)}
                  </Button>
                )}
                {connected && <ImportServersButton client={c} {...(clients.data?.projectDir ? { projectDir: clients.data.projectDir } : {})} />}
                {c.canRevert && (
                  <Button size="sm" variant="ghost" icon="refresh" onClick={() => setUndoing(c)}>
                    Undo connection
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <UndoConnection client={undoing} projectDir={clients.data.projectDir} onClose={() => setUndoing(null)} onDone={clients.reload} />
    </div>
  );
}

/** Apps that can be connected first, connected ones next, missing ones last. */
const rank = (c: ConnectClient) => (c.error ? 3 : c.alreadyAdopted ? 1 : canAttach(c) ? 0 : 4);
