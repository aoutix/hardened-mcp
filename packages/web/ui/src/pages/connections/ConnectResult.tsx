import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../api";
import { connectApi, type ConnectAppInfo, type ConnectAppResult, type ConnectAppUndoResult } from "../../api/connect";
import { Banner, Button, Icon, LinkButton, Pill, useResource } from "../../kit";
import { ImportServers } from "./ImportServers";
import { Path } from "./shared";
import { errorText, plain, sentence, switchOffSteps } from "./words";
import {
  GUARD_ON_LINE,
  GUARD_REMOVED_LINE,
  HOSTS_TITLE,
  HOSTS_WHY,
  NOT_RECORDED_TITLE,
  REVIEW_TITLE,
  count,
  keptLine,
  leftTitle,
  movedLine,
  needsServerBody,
  needsServerTitle,
  otherAppsLine,
  refreshedLine,
  removedLine,
  resultTitle,
  stepsLeftTitle,
  switchOffTitle,
  takenOutLine,
  undoLabel,
  undoneLine,
  undoneTitle,
  watchingLine
} from "./connect-app-words";

/** A link or a button: the guide moves between its own steps, the console between pages. */
export type Go = { href: string; onClick?: never } | { onClick: () => void; href?: never };

export interface ConnectResultProps {
  app: Pick<ConnectAppInfo, "id" | "label" | "scope">;
  result: ConnectAppResult;
  /** Where "See tools" goes, for this toolbox. */
  toolsHref: string;
  /** "Protect me": the protection page, or the guide's own step. */
  protect: Go;
  /** For "needs a server": the add-server step. */
  addServer: Go;
  /** Open links to other pages in a new tab (inside the guide, which is a page of its own). */
  newTab?: boolean;
  /** Whether a Claude Desktop extension is switched on now, from a fresh read; undefined: as the click left it. */
  extensionOn?: (id: string) => boolean | undefined;
  onCheckAgain?: () => void;
  /** Undo went through: the parent shows `UndoneView`. */
  onUndone: (u: ConnectAppUndoResult) => void;
  /** "Connect another app". */
  onAnother?: () => void;
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-[15px] font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function GoButton({ go, icon, variant, newTab, children }: { go: Go; icon: "shield-check" | "plus"; variant?: "primary"; newTab?: boolean; children: ReactNode }) {
  if (go.href !== undefined) {
    return (
      <LinkButton href={go.href} size="sm" variant={variant} icon={icon} external={newTab}>
        {children}
      </LinkButton>
    );
  }
  return (
    <Button size="sm" variant={variant} icon={icon} onClick={go.onClick}>
      {children}
    </Button>
  );
}

/**
 * One-click Undo, shared by the result screen and the picker's cards. A
 * second press while the first is on its way does nothing.
 */
export function useUndoApp(onUndone: (u: ConnectAppUndoResult, app: Pick<ConnectAppInfo, "id">) => void) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ app: string; text: string } | null>(null);
  const run = (app: Pick<ConnectAppInfo, "id">) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(app.id);
    setError(null);
    connectApi
      .undoApp(app.id)
      .then((u) => onUndone(u, app))
      .catch((err) => setError({ app: app.id, text: errorText(err) }))
      .finally(() => {
        inFlight.current = false;
        setBusy(null);
      });
  };
  return { busy, error, run };
}

/** After Undo: what went back, what stayed, and whether Claude Code's own actions are still recorded. */
export function UndoneView({ app, undone, onAnother }: { app: Pick<ConnectAppInfo, "label">; undone: ConnectAppUndoResult; onAnother?: () => void }) {
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="flex flex-col gap-4">
      <div ref={heading} tabIndex={-1} className="outline-none">
        <Banner tone="ok" role="status" title={undoneTitle(app.label, undone.disconnected)}>
          {undoneLine(undone)} {undone.note && sentence(plain(undone.note))} {sentence(plain(undone.restartHint))}
        </Banner>
      </div>
      {(undone.removed.length > 0 || undone.keptInToolbox.length > 0 || undone.guardRemoved) && (
        <div className="flex flex-col gap-1 text-[14px] text-muted">
          {undone.removed.length > 0 && <p>{removedLine(undone.removed)}</p>}
          {undone.keptInToolbox.length > 0 && <p>{keptLine(undone.keptInToolbox)}</p>}
          {undone.guardRemoved && <p>{GUARD_REMOVED_LINE}</p>}
        </div>
      )}
      {undone.warning && <Banner tone="warn">{sentence(plain(undone.warning))}</Banner>}
      {onAnother && (
        <div>
          <Button size="sm" variant="ghost" icon="arrow-left" onClick={onAnother}>
            Back to the apps
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * What one click did, as the mockup lays it out: what moved (with its tools),
 * what was left and why, the web addresses that were allowed, the steps left,
 * what still isn't recorded, and how to restart the app. Undo and Protect me
 * at the bottom.
 */
export function ConnectResult(props: ConnectResultProps) {
  const { result } = props;
  if (result.status === "needs-server") return <NeedsServer {...props} result={result} />;
  return <Connected {...props} result={result} />;
}

function NeedsServer({ app, result, addServer, newTab, onAnother }: ConnectResultProps & { result: Extract<ConnectAppResult, { status: "needs-server" }> }) {
  // The Connect button is gone: focus goes to what the click found.
  const banner = useRef<HTMLDivElement>(null);
  useEffect(() => banner.current?.focus(), []);
  const anyLeft = result.left.length > 0;
  return (
      <div className="flex flex-col gap-4" role="status">
        <div ref={banner} tabIndex={-1} className="outline-none">
          <Banner
            tone="info"
            title={needsServerTitle(app.label, anyLeft)}
            actions={
              <GoButton go={addServer} icon="plus" variant="primary" newTab={newTab}>
                Add a server
              </GoButton>
            }
          >
            {needsServerBody(app.label, anyLeft)}
          </Banner>
        </div>
        {anyLeft && (
          <Section title={`Why ${app.label}'s servers stay where they are`}>
            <LeftList left={result.left} />
          </Section>
        )}
        {onAnother && (
          <div>
            <Button size="sm" variant="ghost" icon="arrow-left" onClick={onAnother}>
              Back to the apps
            </Button>
          </div>
        )}
      </div>
  );
}

function LeftList({ left }: { left: readonly { name: string; why: string }[] }) {
  return (
    <ul className="flex flex-col gap-1.5 text-[14px]">
      {left.map((l) => (
        <li key={l.name} className="flex gap-2">
          <Icon name="minus" size={16} className="mt-0.5 shrink-0 text-soft" />
          <span>
            <span className="font-medium">{l.name}</span>
            <span className="text-muted"> — {sentence(plain(l.why))}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function Connected({
  app,
  result: r,
  toolsHref,
  protect,
  newTab,
  extensionOn,
  onCheckAgain,
  onUndone,
  onAnother
}: ConnectResultProps & { result: Extract<ConnectAppResult, { status: "connected" }> }) {
  const protection = useResource(() => api.protection(r.toolbox.id), [r.toolbox.id]);
  const undo = useUndoApp((u) => onUndone(u));
  const [review, setReview] = useState(false);
  // The pressed Connect button is gone; a keyboard or screen-reader user lands on what it did.
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const error = undo.error?.text ?? null;

  const needsOk = r.left.some((l) => l.kind === "needs-ok");
  const switchOff = r.extensionsToSwitchOff.map((e) => ({ ...e, enabled: extensionOn?.(e.id) ?? e.enabled }));
  const watching = watchingLine(protection.data?.enforcement);

  return (
    <div className="flex flex-col gap-5">
      <div ref={heading} tabIndex={-1} role="status" className="flex flex-col gap-1 rounded-[18px] bg-ok-tint p-5 outline-none focus-visible:outline-2 focus-visible:outline-[var(--focus)]">
        <p className="flex items-center gap-2.5 text-[17px] font-medium">
          <Icon name="check" size={20} className="text-ok" strokeWidth={2.2} />
          {resultTitle(r, app.label)}
        </p>
        {r.refreshed && <p className="text-[14px] font-medium">{refreshedLine(app.label, r.refreshed)}</p>}
        <p className="text-[14px] font-medium">→ {sentence(plain(r.restartHint))}</p>
      </div>

      <Section title={movedLine(r, app.label)}>
        {r.imported.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <ul className="flex min-w-0 flex-1 flex-wrap gap-1.5" aria-label="Servers that moved">
              {r.imported.map((i) => (
                <li key={i.upstream} className="rounded-full bg-sunken px-2.5 py-0.5 text-[13px]">
                  {i.name} <span className="text-soft">· {count(i.tools, "tool")}</span>
                </li>
              ))}
            </ul>
            <LinkButton href={toolsHref} size="sm" iconRight="arrow-right" external={newTab}>
              See tools
            </LinkButton>
          </div>
        )}
        {r.takenOut.length > 0 && <p className="text-[13.5px] text-muted">{takenOutLine(app.label, r.takenOut.map((t) => t.name))}</p>}
      </Section>

      {r.left.length > 0 && (
        <Section title={leftTitle(app.label)}>
          <LeftList left={r.left} />
          {needsOk && !review && (
            <div>
              <Button size="sm" icon="eye" onClick={() => setReview(true)}>
                Review
              </Button>
            </div>
          )}
          {needsOk && review && (
            <div className="flex flex-col gap-2 rounded-[18px] border border-line p-4">
              <p className="text-[14px] font-medium">{REVIEW_TITLE}</p>
              <ImportServers scope={app.scope} />
            </div>
          )}
        </Section>
      )}

      {r.allowedHosts.length > 0 && (
        <Section title={HOSTS_TITLE}>
          <p className="text-[13.5px] text-muted">{HOSTS_WHY}</p>
          <ul className="flex flex-wrap gap-1.5" aria-label={HOSTS_TITLE}>
            {r.allowedHosts.map((h) => (
              <li key={h} className="mono rounded-full bg-sunken px-2.5 py-0.5 text-[12.5px]">
                {h}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {switchOff.some((e) => e.enabled) && (
        <Section title={stepsLeftTitle(switchOff.filter((e) => e.enabled).length)}>
          <ul className="flex flex-col gap-2">
            {switchOff.map((e) => (
              <li key={e.id} className="flex flex-col gap-1">
                <span className="flex flex-wrap items-center gap-2 text-[14px] font-medium">
                  {switchOffTitle(e.name)}
                  {e.enabled ? <Pill tone="warn">Still on</Pill> : <Pill tone="ok">Switched off</Pill>}
                </span>
                {e.enabled && <span className="text-[13.5px] text-muted">{switchOffSteps(e.name)}</span>}
              </li>
            ))}
          </ul>
          {onCheckAgain && (
            <div>
              <Button size="sm" variant="ghost" icon="refresh" onClick={onCheckAgain}>
                Check again
              </Button>
            </div>
          )}
        </Section>
      )}

      {r.notRecorded.length > 0 && (
        <Section title={NOT_RECORDED_TITLE}>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-[13.5px] text-muted">
            {r.notRecorded.map((n) => (
              <li key={n}>{sentence(n)}</li>
            ))}
          </ul>
        </Section>
      )}

      {(r.guard || watching || r.otherApps.length > 0) && (
        <div className="flex flex-col gap-1 text-[14px] text-muted">
          {r.guard && <p>{GUARD_ON_LINE}</p>}
          {watching && <p>{watching}</p>}
          {r.otherApps.length > 0 && <p>{otherAppsLine(r.otherApps)}</p>}
        </div>
      )}

      {r.warning && <Banner tone="warn">{sentence(plain(r.warning))}</Banner>}
      {error && (
        <p role="alert" className="text-[13.5px] font-medium text-bad">
          {error}
        </p>
      )}

      <div className="flex flex-wrap gap-2 border-t border-faint pt-4">
        <GoButton go={protect} icon="shield-check" variant="primary" newTab={newTab}>
          Protect me
        </GoButton>
        {r.undoable && (
          <Button size="sm" variant="ghost" icon="refresh" loading={undo.busy === app.id} onClick={() => undo.run(app)}>
            {undoLabel(app.label)}
          </Button>
        )}
        {onAnother && (
          <Button size="sm" variant="ghost" icon="plug" onClick={onAnother}>
            Connect another app
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-1 text-[12.5px] text-soft">
        <span>
          Changed: <Path>{r.configPath}</Path>
        </span>
        <span>
          Backup of how it was: <Path>{r.backupPath}</Path>
        </span>
      </div>
    </div>
  );
}
