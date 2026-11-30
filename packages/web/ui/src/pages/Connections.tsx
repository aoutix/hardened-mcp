import { useEffect, useState } from "react";
import { api, type AuditRecord, type ServerSummary } from "../api";
import { getProcess, stopGateway } from "../api/runtime";
import { MODE, STANCE, decisionLabel, type Stance } from "../copy";
import {
  Banner,
  Button,
  Card,
  Dialog,
  Drawer,
  EmptyState,
  Help,
  Icon,
  IconButton,
  LinkButton,
  PageHeader,
  Pill,
  Segmented,
  Skeleton,
  StatCard,
  VerdictPill,
  fmt,
  useResource,
  useToast
} from "../kit";
import { intercept, pageHref, replace, withQuery } from "../router";
import { usePage } from "../shell/PageContext";
import { cx } from "../kit/util";
import { serverName } from "../lib/server-name";
import { AddServerFlow, resetAddServerFlow } from "./add/AddServerFlow";
import { AppPicker, resetAppPicker } from "./connections/AppPicker";
import { ConnectWizard } from "./connections/ConnectWizard";
import { ADVANCED_HINT, ADVANCED_TITLE, PICKER_LEAD, PICKER_TITLE } from "./connections/connect-app-words";
import { CreateGateway } from "./connections/CreateGateway";
import { GithubDoorsCard } from "./connections/GithubDoors";
import { GuardCard } from "./connections/GuardCard";
import { GatewaySettings, type SettingsTab } from "./connections/GatewaySettings";
import { processState } from "./connections/ProcessControl";
import { LIVE_STATE, errorText, healthWithFailures, plain, sentence } from "./connections/words";
import { toolWords } from "./approvals/plain";
import { liveOf, useLive, useRecentFailures } from "./connections/ServerHealth";

const DOT = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", neutral: "bg-soft" } as const;

/**
 * Connections: the gateways that protect your AI apps, and the way in for
 * someone with nothing set up yet. Not scoped to one gateway, so it renders
 * with none registered.
 *
 * Connecting an AI app in one click, the older connect wizard (under
 * Advanced), the create form and a gateway's settings are overlays whose
 * open state lives in the address (`?connect=1`, `?connect=advanced`,
 * `?add=1`, `?manage=<id>`), so the sidebar card and the "no gateway" page
 * can link straight to them.
 */
export function ConnectionsPage() {
  const { nav, servers, serverId, reload } = usePage();
  const toast = useToast();
  const q = nav.query;
  const close = (...keys: string[]) => replace(withQuery(nav, Object.fromEntries(keys.map((k) => [k, null]))));
  const manage = q.get("manage");
  const tab = (q.get("tab") as SettingsTab | null) ?? "servers";

  const usable = servers.filter((s) => s.ok);
  const running = usable.filter((s) => s.running).length;
  const protecting = usable.filter((s) => s.enforcement === "enforce").length;
  const serverCount = usable.reduce((n, s) => n + (s.upstreams?.length ?? 0), 0);
  const tools = usable.reduce((n, s) => n + (s.toolCount ?? 0), 0);

  return (
    <>
      <PageHeader
        title="Connections"
        subtitle="The toolboxes that protect your AI apps, and the apps and servers they connect."
        actions={
          <>
            <LinkButton href={withQuery(nav, { connect: "1" })} variant="primary" icon="plug">
              {PICKER_TITLE}
            </LinkButton>
            <LinkButton href={withQuery(nav, { add: "server" })} icon="plus">
              Add a server
            </LinkButton>
            <LinkButton href={withQuery(nav, { add: "1" })} variant="ghost" icon="shield">
              Create a toolbox
            </LinkButton>
          </>
        }
      />

      {servers.length === 0 ? (
        <Welcome />
      ) : (
        <div className="flex flex-col gap-4 lg:gap-5">
          <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4 lg:gap-5">
            <StatCard
              tone="hero"
              title="Toolboxes"
              value={usable.length}
              sub={usable.length ? `${protecting} protecting · ${usable.length - protecting} watch-only` : "None can be loaded"}
            />
            <StatCard title="Running now" value={running} sub={running === usable.length ? "All of them" : `${usable.length - running} not running`} />
            <StatCard title="Connected servers" value={serverCount} sub="The servers your toolboxes hold" />
            <StatCard title="Tools" value={fmt.num(tools)} sub="Offered to your AI apps" />
          </div>

          <section aria-labelledby="gateways-h">
            <h2 id="gateways-h" className="sr-only">
              Toolboxes
            </h2>
            <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3 lg:gap-5">
              {servers.map((s) => (s.ok ? <GatewayCard key={s.id} server={s} /> : <BrokenCard key={s.id} server={s} />))}
            </div>
          </section>

          <GithubDoorsCard />
          <GuardCard servers={servers} serverId={serverId} />

          <Activity servers={servers} />
        </div>
      )}

      <ConnectAppDrawer open={q.get("connect") === "1"} onClose={() => close("connect")} />
      <ConnectWizard open={q.get("connect") === "advanced"} onClose={() => close("connect")} />
      <CreateGateway open={q.get("add") === "1"} onClose={() => close("add")} />
      <AddServerDrawer
        open={q.get("add") === "server"}
        gatewayId={addTarget(q.get("gateway"), serverId, usable)}
        onClose={() => close("add", "gateway")}
        onDone={(name, created) => {
          close("add", "gateway");
          toast.show("ok", created ? `${name} was added, and your toolbox was set up.` : `${name} was added.`);
          reload();
        }}
      />
      <GatewaySettings
        id={manage && servers.some((s) => s.id === manage) ? manage : null}
        tab={tab}
        onTab={(t) => replace(withQuery(nav, { tab: t }))}
        onClose={() => close("manage", "tab", "key")}
        replaceKeyFor={q.get("key")}
        onOpened={() => close("key")}
      />
    </>
  );
}

/* ------------------------------------------------------------ add a server */

/** Which gateway "Add a server" adds to: the one asked for, the one on screen, or the first. Null creates one. */
function addTarget(asked: string | null, current: string | null, usable: ServerSummary[]): string | null {
  if (asked && usable.some((s) => s.id === asked)) return asked;
  if (current && usable.some((s) => s.id === current)) return current;
  return usable[0]?.id ?? null;
}

function AddServerDrawer({
  open,
  gatewayId,
  onClose,
  onDone
}: {
  open: boolean;
  gatewayId: string | null;
  onClose: () => void;
  onDone: (name: string, created: boolean) => void;
}) {
  const { servers } = usePage();
  const label = servers.find((s) => s.id === gatewayId)?.label;
  return (
    <Drawer
      open={open}
      onClose={() => {
        resetAddServerFlow();
        onClose();
      }}
      title="Add a server"
      subtitle={label ? `It joins ${label}. You test it before anything is saved.` : "You test it before anything is saved."}
      width={920}
    >
      {open && <AddServerFlow gatewayId={gatewayId} onCancel={onClose} onDone={(r) => onDone(r.upstreamName, r.created)} />}
    </Drawer>
  );
}

/* ------------------------------------------------------- connect an AI app */

/** The main way to connect: pick the app, and its servers come with it. The older wizard is under Advanced. */
function ConnectAppDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { nav, reload } = usePage();
  // However the drawer closes (its button, Escape, the browser's Back), the next opening starts at the apps.
  useEffect(() => {
    if (!open) resetAppPicker();
  }, [open]);
  const close = () => {
    resetAppPicker();
    onClose();
  };
  return (
    <Drawer open={open} onClose={close} title={PICKER_TITLE} subtitle={PICKER_LEAD} width={880}>
      {open && (
        <div className="flex flex-col gap-6">
          <AppPicker
            toolsHref={(id, app) => pageHref(nav, "/tools", { server: id, app })}
            protect={(id) => ({ href: pageHref(nav, "/protection", { server: id }) })}
            addServer={{ href: withQuery(nav, { connect: null, add: "server" }) }}
            onConnected={reload}
            onUndone={reload}
          />
          <details className="rounded-[18px] border border-line p-4">
            <summary className="cursor-pointer text-[14px] font-semibold select-none">{ADVANCED_TITLE}</summary>
            <p className="mt-2 text-[13.5px] text-muted">{ADVANCED_HINT}</p>
            <div className="mt-3">
              <LinkButton href={withQuery(nav, { connect: "advanced" })} size="sm" icon="settings">
                Connect step by step
              </LinkButton>
            </div>
          </details>
        </div>
      )}
    </Drawer>
  );
}

/* ----------------------------------------------------------------- welcome */

function Welcome() {
  const { nav } = usePage();
  const steps: [string, string][] = [
    ["Connect your AI app", "Pick Claude Desktop, Claude Code, Codex, the ChatGPT desktop app, Cursor, VS Code or another app. The servers it already has move into your toolbox in one click. Restart the app once."],
    ["Add a server", "Want more tools? Pick one from the list, such as Files on this computer or GitHub. You're walked through it, and you test it before anything is saved."],
    ["Decide what needs you", "Tools that only look run freely. Changes wait for you to say yes, and you can adjust that any time."]
  ];
  return (
    <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr] lg:gap-5">
      <Card tone="hero" className="flex flex-col p-7 md:p-8">
        <span className="grid h-12 w-12 place-items-center rounded-full bg-white/15">
          <Icon name="shield-check" size={24} />
        </span>
        <h2 className="display mt-5 text-[30px] md:text-[36px]">Give your AI app its first tools</h2>
        <p className="mt-2 max-w-lg text-[15px] text-on-hero-soft">
          Your toolbox sits between your AI app and the servers that give it tools, and decides what runs, what waits for you, and what is blocked. The
          getting-started guide walks you through it in a few minutes.
        </p>
        <div className="mt-7 flex flex-wrap gap-2.5">
          <LinkButton href="/start" variant="on-hero" icon="arrow-right">
            Start the guide
          </LinkButton>
          <LinkButton href={withQuery(nav, { connect: "1" })} variant="on-hero" icon="plug" className="!bg-transparent !text-white ring-1 ring-white/50">
            {PICKER_TITLE}
          </LinkButton>
        </div>
        <p className="mt-4 text-[13px] text-on-hero-soft">
          No servers in your app yet?{" "}
          <a href={withQuery(nav, { add: "server" })} onClick={intercept} className="font-semibold text-white underline underline-offset-2">
            Add a server
          </a>{" "}
          and your toolbox is made with it.
        </p>
      </Card>
      <Card title="How it works">
        <ol className="flex flex-col gap-4">
          {steps.map(([title, body], i) => (
            <li key={title} className="flex gap-3.5">
              <span className="tnum grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ok-tint text-[14px] font-bold text-ok">{i + 1}</span>
              <span>
                <span className="block text-[15px] font-medium">{title}</span>
                <span className="mt-0.5 block text-[13.5px] text-soft">{body}</span>
              </span>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

/* ----------------------------------------------------------- gateway cards */

function GatewayCard({ server: s }: { server: ServerSummary }) {
  const { nav, reload } = usePage();
  const toast = useToast();
  const proc = useResource(() => getProcess(s.id), [s.id], 15_000);
  const [stopping, setStopping] = useState(false);
  const [removing, setRemoving] = useState(false);
  const p = proc.data;
  const state = p ? processState(p) : s.running ? { label: "Running", tone: "ok" as const } : { label: "Not running", tone: "neutral" as const };
  const mode = MODE[s.enforcement ?? "enforce"];
  const ups = s.upstreams ?? [];
  const managed = !!p?.managed && (p.state === "running" || p.state === "starting");
  const settings = (tab: SettingsTab) => withQuery(nav, { manage: s.id, tab });
  // Each server's health, from the running toolbox: a broken one shows here, not only in Settings.
  const live = useLive(s.id);
  // With the log's recent failures, so this says what Home says (UT3: "memory: Working" here, "3 calls failed" there).
  const recent = useRecentFailures(s.id);
  const health = healthWithFailures(live.data?.upstreams ?? [], !!live.data?.running, recent.data ?? []);

  return (
    <article className="card flex min-w-0 flex-col gap-5 p-6">
      <header className="flex items-start gap-3">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-sunken text-muted">
          <Icon name="shield" size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[19px] leading-tight font-medium tracking-[-0.02em]" title={s.id}>{s.label}</h3>
          {/* The file it was added from, as a detail under the name rather than as the name. */}
          {s.configPath && <p className="mono mt-1 truncate text-[12px] text-soft" title={s.configPath}>{s.configPath}</p>}
        </div>
        <IconButton icon="trash" label={`Remove ${s.label} from the console`} size={36} onClick={() => setRemoving(true)} />
      </header>

      <div className="flex flex-wrap gap-2">
        <Pill tone={state.tone} icon="power">
          {state.label}
        </Pill>
        <Pill tone={mode.tone} icon={s.enforcement === "observe" ? "eye" : "shield-check"} title={mode.explain}>
          {mode.label}
        </Pill>
        {s.posture && s.posture in STANCE && <Pill>{STANCE[s.posture as Stance].label}</Pill>}
      </div>

      <dl className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-sunken/60 px-4 py-3">
          <dt className="text-[12.5px] text-soft">Tools</dt>
          <dd className="display tnum text-[28px]">{s.toolCount ?? "–"}</dd>
        </div>
        <div className="rounded-2xl bg-sunken/60 px-4 py-3">
          <dt className="text-[12.5px] text-soft">
            Connected servers <Help term="connectedServer" />
          </dt>
          <dd className="display tnum text-[28px]">{ups.length}</dd>
        </div>
      </dl>
      {ups.length > 0 && (
        <ul className="-mt-2 flex flex-wrap gap-1.5" aria-label="Its servers">
          {ups.map((u) => {
            const st = live.data?.running ? liveOf(live.data, u) : null;
            const callsFail = st?.state === "connected" && (recent.data ?? []).some((f) => f.server === u);
            const tone = callsFail ? "bad" : st ? LIVE_STATE[st.state].tone : null;
            return (
              <li key={u} className="flex items-center gap-1.5 rounded-full bg-sunken px-2.5 py-0.5 text-[12px]">
                {tone && <span aria-hidden className={cx("h-2 w-2 rounded-full", DOT[tone])} />}
                <span title={u}>{serverName(u, s.displayNames)}</span>
                {callsFail ? (
                  <span className="text-muted">· calls failing</span>
                ) : (
                  st && st.state !== "connected" && <span className="text-muted">· {LIVE_STATE[st.state].label.toLowerCase()}</span>
                )}
                {st && !callsFail && <span className="sr-only">: {LIVE_STATE[st.state].label}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {health && (
        <p className={cx("-mt-2 flex flex-wrap items-center gap-x-2 text-[13px] font-medium", health.tone === "bad" ? "text-bad" : health.tone === "warn" ? "text-warn" : "text-ok")}>
          {health.text}
          {health.fix && (
            <a href={settings("servers")} onClick={intercept} className="underline underline-offset-2">
              Fix {health.fix}
            </a>
          )}
        </p>
      )}
      {s.toolCount === null && (
        <p className="-mt-2 text-[12.5px] text-soft">
          {s.provisionalToolCount
            ? `${fmt.plural(s.provisionalToolCount, "tool")} found when its servers were tested. They're counted for real once the toolbox has run.`
            : "Tools are counted once the toolbox has run."}
        </p>
      )}
      {s.tenantError && <Banner tone="warn">{sentence(plain(s.tenantError))}</Banner>}
      {p?.externallyRunning && <p className="-mt-2 text-[12.5px] text-soft">An AI app runs this toolbox. Restarting the app restarts it.</p>}

      <div className="mt-auto flex flex-wrap gap-2 border-t border-faint pt-4">
        <LinkButton href={pageHref(nav, "/", { server: s.id })} variant="primary" size="sm" iconRight="arrow-right">
          Open
        </LinkButton>
        <LinkButton href={settings("servers")} size="sm" icon="settings">
          Settings
        </LinkButton>
        {managed ? (
          <Button
            size="sm"
            variant="ghost"
            icon="stop"
            loading={stopping}
            onClick={() => {
              setStopping(true);
              stopGateway(s.id)
                .then(() => {
                  toast.show("ok", `${s.label} stopped.`);
                  proc.reload();
                  reload();
                })
                .catch((err) => toast.show("bad", errorText(err)))
                .finally(() => setStopping(false));
            }}
          >
            Stop toolbox
          </Button>
        ) : (
          !p?.externallyRunning && (
            <LinkButton href={settings("run")} size="sm" variant="ghost" icon="play">
              Start toolbox
            </LinkButton>
          )
        )}
      </div>
      <RemoveDialog server={removing ? s : null} onClose={() => setRemoving(false)} />
    </article>
  );
}

function BrokenCard({ server: s }: { server: ServerSummary }) {
  const { nav } = usePage();
  const [removing, setRemoving] = useState(false);
  return (
    <article className="card flex min-w-0 flex-col gap-4 border-[1.5px] border-bad/40 p-6">
      <header className="flex items-start gap-3">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-bad-tint text-bad">
          <Icon name="warning" size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[19px] leading-tight font-medium tracking-[-0.02em]" title={s.id}>{s.label}</h3>
          {/* The file it was added from, as a detail under the name rather than as the name. */}
          {s.configPath && <p className="mono mt-1 truncate text-[12px] text-soft" title={s.configPath}>{s.configPath}</p>}
        </div>
        <Pill tone="bad">Can't be loaded</Pill>
      </header>
      <p className="text-[14px] text-muted">The console couldn't read this toolbox, so it can't show or protect anything for it.</p>
      <p className="rounded-2xl bg-sunken/60 px-4 py-3 text-[13px] break-words text-muted">{sentence(plain(s.error ?? "No reason was given."))}</p>
      <div className="mt-auto flex flex-wrap gap-2 border-t border-faint pt-4">
        <LinkButton href={withQuery(nav, { manage: s.id, tab: "file" })} size="sm" variant="primary" icon="edit">
          Fix toolbox settings file
        </LinkButton>
        <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(true)}>
          Remove from console
        </Button>
      </div>
      <RemoveDialog server={removing ? s : null} onClose={() => setRemoving(false)} />
    </article>
  );
}

function RemoveDialog({ server, onClose }: { server: ServerSummary | null; onClose: () => void }) {
  const { reload } = usePage();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!server) return null;
  return (
    <Dialog
      open
      onClose={onClose}
      tone="danger"
      dismissable={!busy}
      title={`Remove ${server.label} from the console?`}
      description="The console stops showing it. Nothing is deleted."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Keep it
          </Button>
          <Button
            variant="danger"
            loading={busy}
            onClick={() => {
              setBusy(true);
              api
                .removeServer(server.id)
                .then(() => {
                  toast.show("ok", `${server.label} was removed from the console.`);
                  onClose();
                  reload();
                })
                .catch((err) => toast.show("bad", errorText(err)))
                .finally(() => setBusy(false));
            }}
          >
            Remove from console
          </Button>
        </>
      }
    >
      <ul className="flex flex-col gap-2 text-[14px] text-muted">
        <li className="flex gap-2">
          <Icon name="file" size={17} className="mt-0.5 shrink-0 text-soft" />
          Its files on this computer are kept: the toolbox's settings file, its protection settings, waiting calls and the activity log.
        </li>
        <li className="flex gap-2">
          <Icon name="power" size={17} className="mt-0.5 shrink-0 text-soft" />
          If this console was running it, it is stopped. If an AI app runs it, it keeps running and keeps protecting that app.
        </li>
        <li className="flex gap-2">
          <Icon name="plus" size={17} className="mt-0.5 shrink-0 text-soft" />
          You can add it back later with Create a toolbox, using its settings file.
        </li>
      </ul>
    </Dialog>
  );
}

/* ---------------------------------------------------------------- activity */

/** Plain titles for the log entries the console and the gateway write about themselves. */
const ADMIN: Record<string, string> = {
  "connect.apply": "App connected",
  "connect.revert": "Connection undone",
  "connect.create": "Toolbox created",
  "gateway.setting": "Toolbox option changed",
  "gateway.upstream.add": "Server added",
  "gateway.upstream.update": "Server changed",
  "gateway.upstream.remove": "Server removed",
  "gateway.file": "Toolbox settings file edited",
  "gateway.process.start": "Toolbox started",
  "gateway.process.stop": "Toolbox stopped",
  "policy.reload": "Protection settings reloaded",
  "exposure.disable": "Tool turned off",
  "exposure.enable": "Tool turned back on",
  "approval.decide": "Call answered",
  "standing_grant.create": "Pre-approval given",
  "standing_grant.revoke": "Pre-approval withdrawn",
  "github.claude-code.block": "GitHub blocked in Claude Code",
  "github.claude-code.unblock": "GitHub block in Claude Code undone",
  "github.changes.on": "GitHub changes switched on",
  "github.changes.off": "GitHub set back to only looking"
};

function Activity({ servers }: { servers: ServerSummary[] }) {
  const { nav } = usePage();
  const [filter, setFilter] = useState<"noteworthy" | "all">("noteworthy");
  const ids = servers.filter((s) => s.ok).map((s) => s.id).join(",");
  const feed = useResource(
    () => (ids ? api.combinedAudit({ servers: ids, limit: "12", ...(filter === "noteworthy" ? { noteworthy: "1" } : {}) }) : Promise.resolve(null)),
    [ids, filter],
    30_000
  );
  const labelOf = (id: string | null | undefined) => servers.find((s) => s.id === id)?.label ?? id ?? "A toolbox";
  const d = feed.data;

  return (
    <Card
      title="Recent activity across toolboxes"
      actions={
        <Segmented
          label="Which activity"
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "noteworthy", label: "Needs a look" },
            { value: "all", label: "All" }
          ]}
        />
      }
    >
      <div className="flex flex-col gap-3">
        {d?.sharedPaths.map((sp) => (
          <Banner key={sp.path} tone="info" title={`${sp.servers.map(labelOf).join(" and ")} share one activity log`}>
            That's how they were set up, and it's safe: the tamper check covers them together. Give each toolbox its own log only if you want to check them apart.
          </Banner>
        ))}
        {d?.broken.map((b) => (
          <Banner key={b.id} tone="info">
            {labelOf(b.id)}'s activity couldn't be read: {sentence(plain(b.error))}
          </Banner>
        ))}
        {feed.error && !d ? (
          <Banner tone="danger" title="Activity could not be loaded" actions={<Button size="sm" icon="refresh" onClick={feed.reload}>Try again</Button>}>
            {errorText(feed.error)}
          </Banner>
        ) : feed.loading && !d ? (
          <Skeleton lines={5} height={18} />
        ) : !d || d.records.length === 0 ? (
          <EmptyState icon="activity" title={filter === "noteworthy" ? "Nothing needs a look" : "No activity yet"} compact>
            {filter === "noteworthy"
              ? "No blocked, held or failed calls lately."
              : "Calls appear here once an AI app uses a toolbox's tools."}
          </EmptyState>
        ) : (
          <ul className="flex flex-col">
            {d.records.map((r) => (
              <ActivityRow key={`${r.serverId}-${r.seq}-${r.id}`} record={r} gateway={labelOf(r.serverId)} href={pageHref(nav, "/activity", { server: r.serverId ?? "", seq: String(r.seq) })} />
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function ActivityRow({ record: r, gateway, href }: { record: AuditRecord; gateway: string; href: string }) {
  const admin = r.tool.startsWith("(") || ADMIN[r.rule_id] !== undefined;
  const title = admin ? (ADMIN[r.rule_id] ?? "Console change") : toolWords(r.tool).label;
  return (
    <li className="border-b border-faint last:border-b-0">
      <a href={href} onClick={intercept} className="-mx-2 flex items-center gap-3 rounded-2xl px-2 py-2.5 transition-colors hover:bg-faint">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-sunken text-muted">
          <Icon name={admin ? "settings" : "tool"} size={17} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium" title={admin ? undefined : r.tool}>{title}</span>
          <span className="block truncate text-[12.5px] text-soft">
            {gateway} · {fmt.relativeTime(r.ts)}
          </span>
        </span>
        {!admin && (
          <span className="shrink-0">
            {r.observe ? <Pill tone="neutral" title="Watch-only: it ran anyway">Would be: {decisionLabel(r.decision)}</Pill> : <VerdictPill decision={r.decision} />}
          </span>
        )}
      </a>
    </li>
  );
}
