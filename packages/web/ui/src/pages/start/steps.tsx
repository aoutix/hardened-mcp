import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { onboardingApi, type AttachResponse, type CatalogEntry, type InstallResponse, type Runtime, type RuntimeCheck } from "../../api/onboarding";
import { INSTALL, OS_LABEL, RUNTIME_ORDER, osOf, type Os } from "../../copy-onboarding";
import { Banner, Button, Help, Icon, LinkButton, Pill, Segmented, Skeleton, cx, useResource, type IconName } from "../../kit";
import { AddServerFlow } from "../add/AddServerFlow";
import { AppPicker } from "../connections/AppPicker";
import { AttachApp } from "../connections/AttachApp";
import { ADVANCED_HINT, ADVANCED_TITLE, PICKER_LEAD } from "../connections/connect-app-words";
import type { ConnectAppConnected, ConnectAppInfo, ConnectScope } from "../../api/connect";
import { ChoiceCards, CopyButton } from "../connections/shared";
import { api } from "../../api";
import { DiagramMcp, Rich } from "./Diagram";
import { entryForServer, neededBy, tryPrompt } from "./progress";

/* --------------------------------------------------------------- shared */

function Lead({ children }: { children: ReactNode }) {
  return <p className="max-w-2xl text-[15.5px] leading-relaxed text-muted">{children}</p>;
}

function Point({ icon, title, children }: { icon: IconName; title: ReactNode; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ok-tint text-ok">
        <Icon name={icon} size={17} />
      </span>
      <span className="min-w-0 pt-0.5">
        <span className="block text-[15px] font-medium">{title}</span>
        <span className="mt-0.5 block text-[13.5px] leading-relaxed text-soft">{children}</span>
      </span>
    </li>
  );
}

/* --------------------------------------------------------------- 1 welcome */

export function WelcomeStep() {
  return (
    <div className="flex flex-col gap-7">
      <Lead>
        hardened-mcp lets your AI app use tools, like your files, GitHub or Notion. It doesn't give the AI everything.
        You get a toolbox. Your AI app connects to it, and every action goes through it first. When protection is on,
        reading runs freely. Every change asks you first. Anything outside the folders and services you gave it is
        blocked. Everything is written down, so you can always see what your AI did.
      </Lead>

      <div className="rounded-[22px] bg-sunken/60 p-4 sm:p-6">
        <DiagramMcp />
      </div>

      <div className="grid gap-5 md:grid-cols-2">
        <section aria-labelledby="what-mcp" className="rounded-[18px] border border-line p-5">
          <h2 id="what-mcp" className="flex items-center gap-2 text-[16px] font-semibold">
            What's an MCP server? <Help term="mcp" />
          </h2>
          <p className="mt-2 text-[14px] leading-relaxed text-muted">
            It's a small add-on that gives your AI app a set of tools: reading a folder, searching the web, opening an issue on
            GitHub. MCP is a shared standard, so any AI app can use any of them. In a minute you'll bring in the ones your AI
            app already has, or add your first one.
          </p>
        </section>
        <section aria-labelledby="what-expect" className="rounded-[18px] border border-line p-5">
          <h2 id="what-expect" className="text-[16px] font-semibold">
            What to expect
          </h2>
          <ul className="mt-3 flex flex-col gap-3">
            <Point icon="clock" title="About 5 minutes">
              Seven short steps. You can skip any of them and come back later from Settings &amp; help.
            </Point>
            <Point icon="lock" title="Nothing changes until you say so">
              Your AI apps keep working exactly as they do now until you choose to connect one.
            </Point>
            <Point icon="eye" title="It starts by watching">
              At first your toolbox lets everything run and writes down what it would have asked you about or blocked, so
              nothing you rely on breaks. In step 6 you choose whether to turn protection on straight away.
            </Point>
          </ul>
        </section>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- 2 computer */

type Status = { tone: "ok" | "warn" | "neutral"; label: string; icon: IconName };

function statusOf(rt: Runtime, checks: RuntimeCheck[]): { status: Status; check: RuntimeCheck | undefined; state: "ready" | "stopped" | "missing" } {
  const main = checks.find((c) => c.id === rt);
  // npx and uvx are what servers are actually started with; node without npx is not "ready".
  const helper = rt === "node" ? checks.find((c) => c.id === "npx") : rt === "uv" ? checks.find((c) => c.id === "uvx") : undefined;
  const found = !!main?.found && (helper ? helper.found : true);
  if (!found) return { status: { tone: "neutral", label: "Not installed", icon: "minus" }, check: main, state: "missing" };
  if (main?.running === false) return { status: { tone: "warn", label: "Installed, not running", icon: "pause" }, check: main, state: "stopped" };
  return { status: { tone: "ok", label: "Ready", icon: "check" }, check: main, state: "ready" };
}

export function ComputerStep({ entries }: { entries: CatalogEntry[] }) {
  const doctor = useResource(() => onboardingApi.doctor(), []);
  const [checking, setChecking] = useState(false);
  const d = doctor.data;
  const os = osOf(d?.platform);
  const needs = neededBy(entries);

  const again = () => {
    setChecking(true);
    doctor.reload();
    // useResource has no promise to await; the spinner is a short acknowledgement.
    setTimeout(() => setChecking(false), 700);
  };

  const rows = d ? RUNTIME_ORDER.map((rt) => ({ rt, ...statusOf(rt, d.checks) })) : [];
  const missing = rows.filter((r) => r.state !== "ready");
  // Node is all the recommended first server needs, so with it ready nothing is wrong.
  const nodeReady = rows.some((r) => r.rt === "node" && r.state === "ready");

  return (
    <div className="flex flex-col gap-6">
      <Lead>
        Most servers need a free helper program to run, such as Node.js. This looks for them on this computer. It only looks;
        it never installs or changes anything. <Help term="machineCheck" />
      </Lead>

      {doctor.error && !d ? (
        <Banner
          tone="warn"
          title="The check couldn't run"
          actions={
            <Button size="sm" icon="refresh" onClick={again} loading={checking}>
              Check again
            </Button>
          }
        >
          You can skip this step. If a server needs something that's missing, it will tell you when you test it.
        </Banner>
      ) : !d ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Checking your computer">
          <Skeleton height={64} lines={3} />
        </div>
      ) : (
        <>
          <Banner
            tone={missing.length === 0 ? "ok" : nodeReady ? "info" : "warn"}
            role="status"
            title={
              missing.length === 0
                ? "Everything is ready"
                : nodeReady
                  ? "You're ready for your first server"
                  : "Some servers need something installed first"
            }
            actions={
              <Button size="sm" icon="refresh" onClick={again} loading={checking || doctor.loading}>
                Check again
              </Button>
            }
          >
            {missing.length === 0
              ? "This computer has everything servers need."
              : nodeReady
                ? "Some servers need other helpers, listed below. You don't need them unless you add one of those servers."
                : "That's fine. You can carry on and only install something when a server you want needs it."}
          </Banner>

          <ul className="flex flex-col gap-3" aria-label="What this computer has">
            {rows.map((r) => (
              <RuntimeRow key={r.rt} rt={r.rt} status={r.status} check={r.check} state={r.state} os={os} needs={needs[r.rt]} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function RuntimeRow({
  rt,
  status,
  check,
  state,
  os: detected,
  needs
}: {
  rt: Runtime;
  status: Status;
  check: RuntimeCheck | undefined;
  state: "ready" | "stopped" | "missing";
  os: Os;
  needs: string[];
}) {
  const info = INSTALL[rt];
  const [open, setOpen] = useState(false);
  const [os, setOs] = useState<Os>(detected);
  const panel = `install-${rt}`;
  return (
    <li className="rounded-[18px] border border-line p-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">{info.name}</p>
          <p className="mt-0.5 text-[13.5px] text-soft">{info.why}</p>
          {state !== "ready" && needs.length > 0 && (
            <p className="mt-1.5 text-[13px] text-muted">
              <span className="font-medium">Needed by:</span> {needs.join(", ")}
            </p>
          )}
          {state === "ready" && (check?.path || check?.version) && (
            <details className="mt-1 text-[12px] text-soft">
              <summary className="cursor-pointer select-none">Details</summary>
              {check?.version && <span className="mono block">Version {check.version}</span>}
              {check?.path && <code className="mono block break-all">{check.path}</code>}
            </details>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Pill tone={status.tone} icon={status.icon}>
            {status.label}
          </Pill>
          {state !== "ready" && (
            <Button size="sm" variant="ghost" iconRight="chevron" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
              {state === "stopped" ? "How to start it" : "How to install it"}
            </Button>
          )}
        </div>
      </div>
      {open && state !== "ready" && (
        <div id={panel} className="mt-4 border-t border-faint pt-4">
          {state === "stopped" && info.start ? (
            <p className="text-[14px] leading-relaxed text-muted">
              <Rich text={info.start[os]} />
            </p>
          ) : (
            <>
              <Segmented<Os>
                size="sm"
                label={`Install steps for ${info.name}: choose your computer`}
                value={os}
                onChange={setOs}
                options={(["darwin", "win32", "linux"] as Os[]).map((o) => ({ value: o, label: OS_LABEL[o] }))}
              />
              <ol className="mt-4 flex flex-col gap-3">
                {info.steps[os].map((s, i) => (
                  <li key={i} className="flex gap-3">
                    <span className="tnum grid h-6 w-6 shrink-0 place-items-center rounded-full bg-sunken text-[12px] font-bold text-muted">
                      {i + 1}
                    </span>
                    <div className="min-w-0 flex-1 text-[14px] leading-relaxed text-muted">
                      <Rich text={s.text} />
                      {s.copy && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <code className="mono min-w-0 rounded-lg bg-surface px-2.5 py-1.5 text-[12.5px] break-all text-ink">{s.copy}</code>
                          <CopyButton text={s.copy} label="Copy" />
                        </div>
                      )}
                      {s.link && (
                        <div className="mt-2">
                          <LinkButton href={s.link.url} external size="sm" iconRight="external">
                            {s.link.label}
                          </LinkButton>
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      )}
    </li>
  );
}

/* --------------------------------------------------------------- 4 server */

export function ServerStep({
  gatewayId,
  existing,
  added,
  entries,
  onAdded,
  onClosed
}: {
  gatewayId: string | null;
  /** For the servers' own names, rather than their short ids. */
  entries: CatalogEntry[];
  /** Servers already on the toolbox before this visit. */
  existing: string[];
  added: InstallResponse[];
  onAdded: (r: InstallResponse) => void;
  /** The flow was closed without saving (Cancel). */
  onClosed?: () => void;
}) {
  const [adding, setAdding] = useState(added.length === 0 && existing.length === 0);
  const last = added.at(-1);
  return (
    <div className="flex flex-col gap-6">
      <Lead>
        Pick a server to give your AI app its first tools. Each one comes with step-by-step instructions, and you can test it
        before anything is saved. If you're not sure, <strong className="font-semibold text-ink">Files on this computer</strong>{" "}
        is a good first choice: it lets the AI read and edit files in one folder you choose, and nothing outside it.
      </Lead>

      {last && (
        <Banner tone="ok" role="status" title={last.displayName ? `${last.displayName} is in your toolbox` : "Added to your toolbox"}>
          {last.summary.length > 0 ? (
            <ul className="mt-1 list-disc pl-5">
              {last.summary.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          ) : (
            "It's saved in your toolbox."
          )}
        </Banner>
      )}
      {!last && existing.length > 0 && (
        <Banner tone="info" title="You already have servers">
          Your toolbox has {existing.map((n) => entryForServer(entries, n)?.name ?? n).join(", ")}. You can add another or carry
          on.
        </Banner>
      )}

      {adding ? (
        <AddServerFlow
          gatewayId={gatewayId}
          compact
          onDone={(r) => {
            onAdded(r);
            setAdding(false);
          }}
          onCancel={
            added.length > 0 || existing.length > 0
              ? () => {
                  setAdding(false);
                  onClosed?.();
                }
              : undefined
          }
        />
      ) : (
        <div>
          <Button icon="plus" onClick={() => setAdding(true)}>
            Add another server
          </Button>
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------- 3 app */

export type Attached = AttachResponse & { appLabel: string; scope?: ConnectScope };

/** Where "See tools" goes from the guide: the console's Tools page, in a new tab. */
const toolsHref = (id: string, app: string) => `/tools?server=${encodeURIComponent(id)}&app=${encodeURIComponent(app)}`;

/**
 * Pick the AI app; its servers come with it (AppPicker). Connecting a
 * toolbox you already have, one project folder, and the other ways stay
 * under Advanced.
 */
export function AppStep({
  gatewayId,
  onAttached,
  onConnected,
  onUndone,
  onNeedsServer,
  onAddServer,
  onProtect
}: {
  /** A toolbox already made, for Advanced's "add your toolbox to an app". */
  gatewayId: string | null;
  /** Connected from Advanced. */
  onAttached: (r: Attached) => void;
  onConnected: (r: ConnectAppConnected, app: ConnectAppInfo) => void;
  onUndone: () => void;
  /** The app had no servers to bring in, and there is no toolbox yet. */
  onNeedsServer: () => void;
  onAddServer: () => void;
  onProtect: () => void;
}) {
  return (
    <div className="flex flex-col gap-6">
      <Lead>
        {PICKER_LEAD} <Help term="toolbox" />
      </Lead>

      <div className="rounded-[18px] bg-sunken/60 p-4 sm:p-5">
        <p className="flex items-center gap-2 text-[15px] font-semibold">
          <Icon name="refresh" size={17} className="text-ok" />
          Restart your app once
        </p>
        <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted">
          Your AI app only looks for new tools when it starts. After connecting, quit it completely (not just close the
          window) and open it again. You only do this once: servers you add or change later appear on their own.
        </p>
      </div>

      <AppPicker
        newTab
        keep
        toolsHref={toolsHref}
        protect={() => ({ onClick: onProtect })}
        addServer={{ onClick: onAddServer }}
        onConnected={onConnected}
        onNeedsServer={onNeedsServer}
        onUndone={onUndone}
      />

      <details className="rounded-[18px] border border-line p-4">
        <summary className="cursor-pointer text-[14px] font-semibold select-none">{ADVANCED_TITLE}</summary>
        <p className="mt-2 text-[13.5px] text-muted">{ADVANCED_HINT}</p>
        <div className="mt-3">
          {gatewayId ? (
            <AttachApp gatewayId={gatewayId} compact onDone={onAttached} />
          ) : (
            <p className="text-[13.5px] text-muted">These need a toolbox. Connect an app above, or add a server first.</p>
          )}
        </div>
      </details>
    </div>
  );
}

/* --------------------------------------------------------------- 5 try */

export function TryStep({ entries, servers, appLabel }: { entries: CatalogEntry[]; servers: string[]; appLabel: string | null }) {
  const { prompt, entry } = tryPrompt(entries, servers);
  const app = appLabel ?? "your AI app";
  return (
    <div className="flex flex-col gap-6">
      <Lead>
        Open {app} and ask it something that uses your new tools{entry ? ` from ${entry.name}` : ""}. Here's a good first
        one:
      </Lead>

      <figure className="m-0 rounded-[20px] border-[1.5px] border-primary/40 bg-ok-tint p-5">
        <blockquote className="text-[17px] leading-relaxed font-medium text-ink">“{prompt}”</blockquote>
        <figcaption className="mt-4">
          <CopyButton text={prompt} label="Copy this" />
        </figcaption>
      </figure>

      <section aria-labelledby="what-see">
        <h2 id="what-see" className="text-[16px] font-semibold">
          What you'll see
        </h2>
        <ol className="mt-3 flex flex-col gap-3">
          <Point icon="check" title="Looking runs straight away">
            When the AI only reads something, it just happens. Every action is written down under Activity in this
            console.
          </Point>
          <Point icon="eye" title="At first, changes run too">
            A new toolbox starts by watching: everything runs, and Activity notes what would have asked you first or been
            blocked. In the next step you choose whether it should start protecting you.
          </Point>
          <Point icon="clock" title="Once protection is on, every change asks you first">
            If the AI wants to change something, it stops and tells you it's waiting. The request appears under{" "}
            <strong className="font-semibold text-ink">Waiting for you</strong> in this console. Approve it or say no there.
            If you approve, the AI can try again and it goes ahead. Anything outside the folders and services you gave it
            is blocked.
          </Point>
          <Point icon="warning" title="If nothing happens">
            Check that you quit {app} completely and opened it again. If a tool still doesn't show up, open Connections in
            this console: each server says whether it's working, and if not, why and how to fix it.
          </Point>
        </ol>
        <div className="mt-5">
          <LinkButton href="/approvals" external icon="clock" iconRight="external">
            Open Waiting for you
          </LinkButton>
        </div>
      </section>
    </div>
  );
}

/* --------------------------------------------------------------- 6 protect */

type Care = "protect" | "watch";

/** Applies the ticked choice; resolves false when it could not be applied. */
export type ProtectApply = () => Promise<boolean>;

const PROTECT_WORDS =
  "Reading runs straight away. Every change asks you first, here in this console. Anything outside the folders and " +
  "services you gave it is blocked.";

/**
 * A toolbox the guide makes starts by watching: everything runs and is
 * written down. Someone told this product keeps them safe must not leave the
 * guide believing they are protected when they are not, so the guide asks --
 * and recommends protecting now. Turning protection on only tightens, so it
 * needs no "this lets more through" confirmation.
 *
 * The footer's Continue applies the ticked choice too (through `applyRef`):
 * with "Protect me now" ticked, it turns protection on before moving on.
 */
export function ProtectStep({
  gatewayId,
  onAddServer,
  applyRef
}: {
  gatewayId: string | null;
  onAddServer: () => void;
  applyRef?: MutableRefObject<ProtectApply | null>;
}) {
  const [care, setCare] = useState<Care>("protect");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Care | null>(null);
  const current = useResource(() => (gatewayId ? api.protection(gatewayId) : Promise.resolve(null)), [gatewayId]);
  const result = useRef<HTMLDivElement>(null);
  const moved = useRef(false);

  const protecting = current.data?.enforcement === "enforce" || chosen === "protect";
  const blocked = current.data && !current.data.policyWrite.ok ? current.data.policyWrite.why : null;

  const apply: ProtectApply = async () => {
    setError(null);
    if (!gatewayId || protecting || chosen === "watch") return true;
    if (care === "watch") {
      moved.current = true;
      setChosen("watch");
      return true;
    }
    if (!current.data) return false;
    if (blocked) {
      setError(blocked);
      return false;
    }
    setBusy(true);
    try {
      await api.setPolicySetting(gatewayId, "enforcement", "enforce", current.data.policyWrite.digest);
      moved.current = true;
      setChosen("protect");
      current.reload();
      return true;
    } catch (err) {
      setError((err as Error).message || "Protection couldn't be turned on.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  if (applyRef) applyRef.current = apply;
  useEffect(
    () => () => {
      if (applyRef) applyRef.current = null;
    },
    [applyRef]
  );

  // The button just pressed is gone; put focus on what it did.
  useEffect(() => {
    if (moved.current) result.current?.focus();
  }, [protecting, chosen]);

  if (!gatewayId) {
    return (
      <div className="flex flex-col gap-4">
        <Lead>There's nothing to protect yet. Add a server first, then come back here.</Lead>
        <div>
          <Button icon="plus" onClick={onAddServer}>
            Add a server
          </Button>
        </div>
      </div>
    );
  }
  if (current.loading && !current.data) return <Skeleton height={180} />;

  if (protecting) {
    return (
      <div className="flex flex-col gap-5">
        <div ref={result} tabIndex={-1} className="outline-none">
          <Banner tone="ok" title="Your toolbox is protecting you" role="status">
            {PROTECT_WORDS} Requests appear under <strong className="font-semibold">Waiting for you</strong>.
          </Banner>
        </div>
        <ul className="flex flex-col gap-3">
          <Point icon="clock" title="When your AI asks for something">
            It stops and tells you it's waiting. Open this console, look at what it wants to do, and approve it or say no.
          </Point>
          <Point icon="sliders" title="Too many questions?">
            Under <strong className="font-semibold text-ink">Protection settings</strong> you can let a tool you trust run
            freely, or approve one for a while.
          </Point>
        </ul>
      </div>
    );
  }

  if (chosen === "watch") {
    return (
      <div className="flex flex-col gap-5">
        <div ref={result} tabIndex={-1} className="outline-none">
          <Banner tone="warn" title="Your toolbox is only watching for now" role="status">
            Everything your AI does runs and is written down under Activity. Nothing asks you first and nothing is
            blocked, so you're not protected yet.
          </Banner>
        </div>
        <Lead>
          When you're ready, turn protection on under <strong className="font-semibold text-ink">Protection settings</strong>{" "}
          (one switch at the top), or come back to this guide from Settings &amp; help.
        </Lead>
        <div>
          <Button variant="ghost" onClick={() => setChosen(null)}>
            Choose again
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <Lead>
        Right now your toolbox only watches: everything your AI does runs, and is written down. Choose whether it should
        start protecting you now.
      </Lead>
      <ChoiceCards<Care>
        label="How careful should your toolbox be?"
        value={care}
        onChange={setCare}
        options={[
          {
            value: "protect",
            title: "Protect me now",
            badge: <Pill tone="ok">Recommended</Pill>,
            body: PROTECT_WORDS
          },
          {
            value: "watch",
            title: "Watch for a few days first",
            body: "Everything runs and is written down, and nothing asks you first. You can see what would have asked you, then turn protection on later. Until then, you're not protected."
          }
        ]}
      />
      {blocked && (
        <Banner tone="warn" title="This toolbox's protection can't be changed from the console">
          {blocked}
        </Banner>
      )}
      {error && (
        <Banner tone="danger" role="alert" title="Protection wasn't turned on">
          {error}
        </Banner>
      )}
      <div>
        <Button variant="primary" icon={care === "protect" ? "shield-check" : "eye"} loading={busy} disabled={!!blocked && care === "protect"} onClick={() => void apply()}>
          {care === "protect" ? "Turn on protection" : "Keep watching for now"}
        </Button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- 7 done */

const NEXT: { href: string; icon: IconName; title: string; body: string }[] = [
  { href: "/approvals", icon: "clock", title: "Waiting for you", body: "Requests that ask you first. Approve or say no." },
  { href: "/tools", icon: "tool", title: "Tools", body: "Every tool your AI can use, and what each one is allowed to do." },
  { href: "/connections?add=server", icon: "plus", title: "Add more servers", body: "GitHub, Notion, the web and more, with a guide for each." },
  { href: "/protection", icon: "sliders", title: "Protection settings", body: "Choose what runs freely, what asks you first, and what's blocked." }
];

export function DoneStep({ gatewayId, onLeave }: { gatewayId: string | null; onLeave: (href: string) => void }) {
  const current = useResource(() => (gatewayId ? api.protection(gatewayId) : Promise.resolve(null)), [gatewayId]);
  const watching = !!current.data && current.data.enforcement !== "enforce";
  return (
    <div className="flex flex-col gap-6">
      <Lead>Your toolbox is set up. Here's where to go next.</Lead>
      {watching && (
        <Banner tone="warn" title="Protection: off (only watching)">
          Everything your AI does runs and is written down, and nothing asks you first. Turn protection on under{" "}
          <strong className="font-semibold">Protection settings</strong> when you're ready.
        </Banner>
      )}
      <ul className="grid gap-3 sm:grid-cols-2">
        {NEXT.map((n) => (
          <li key={n.href}>
            <a
              href={n.href}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                onLeave(n.href);
              }}
              className={cx("card card-link flex h-full gap-3.5 p-5")}
            >
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-ok-tint text-ok">
                <Icon name={n.icon} size={19} />
              </span>
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-[15.5px] font-semibold">
                  {n.title}
                  <Icon name="arrow-right" size={15} className="text-soft" />
                </span>
                <span className="mt-0.5 block text-[13.5px] text-soft">{n.body}</span>
              </span>
            </a>
          </li>
        ))}
      </ul>
      <Banner tone="info" title="When you need to approve something, open the console">
        Approving requests and signing in to services happen here. Your servers keep working without the console open;
        anything that asks you first waits until you open it again.
      </Banner>
    </div>
  );
}
