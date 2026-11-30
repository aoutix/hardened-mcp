import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError } from "../../api";
import {
  connectApi,
  type ConnectApplyResult,
  type ConnectClient,
  type ConnectOptions,
  type ConnectPlan,
  type ConnectScope,
  type ConnectTool,
  type ConnectVerdict
} from "../../api/connect";
import { GLOSSARY, MODE, STANCE, ruleTitle, type GlossaryKey, type Stance } from "../../copy";
import {
  Banner,
  Button,
  Dialog,
  Drawer,
  EffectIcon,
  EmptyState,
  Field,
  Help,
  Icon,
  Pill,
  Segmented,
  Skeleton,
  Spinner,
  Stepper,
  TextInput,
  Toggle,
  Wizard,
  cx,
  fmt,
  useDebounced,
  useResource,
  type IconName
} from "../../kit";
import { go, pageHref, withQuery } from "../../router";
import { usePage } from "../../shell/PageContext";
import { ChoiceCards, More, PairsEditor, Path, SubHead } from "./shared";
import { AttachApp } from "./AttachApp";
import { ImportServersButton } from "./ImportServers";
import { UndoConnection } from "./UndoConnection";
import { appName, canAttach, connectedFallbackLine, connectedLine, connectionOf, decidedByLabel, errorText, isClaudeCode, labelWithFolder, plain, plainSkip, sentence } from "./words";

const STEPS = ["Choose an app", "Choose how it starts", "Check what will happen", "Connect"];

interface Choices {
  mode: "observe" | "enforce";
  posture: Stance;
  onUnclassified: "deny" | "approve";
  packs: boolean;
  clientAllow: boolean;
  gatewayName: string;
  entryName: string;
  rename: [string, string][];
  copyEnv: boolean;
  allowLocalHttp: boolean;
  strictEgress: boolean;
  relativeConfig: boolean;
  outDir: string;
  id: string;
}

const DEFAULTS: Choices = {
  mode: "observe",
  posture: "approve-writes",
  onUnclassified: "approve",
  packs: true,
  clientAllow: false,
  gatewayName: "",
  entryName: "",
  rename: [],
  copyEnv: false,
  allowLocalHttp: false,
  strictEgress: false,
  relativeConfig: false,
  outDir: "",
  id: ""
};

function optionsFor(scope: ConnectScope, projectDir: string, projectScoped: boolean, c: Choices): ConnectOptions {
  const rename = Object.fromEntries(c.rename.filter(([a, b]) => a.trim() && b.trim()).map(([a, b]) => [a.trim(), b.trim()]));
  return {
    scope,
    ...(projectScoped && projectDir ? { projectDir } : {}),
    mode: c.mode,
    posture: c.posture,
    onUnclassified: c.onUnclassified,
    packs: c.packs,
    ...(isClaudeCode(scope) && c.mode === "enforce" ? { clientAllow: c.clientAllow } : {}),
    ...(c.gatewayName.trim() ? { gatewayName: c.gatewayName.trim() } : {}),
    ...(c.entryName.trim() ? { entryName: c.entryName.trim() } : {}),
    ...(Object.keys(rename).length ? { rename } : {}),
    copyEnv: c.copyEnv,
    allowLocalHttp: c.allowLocalHttp,
    strictEgress: c.strictEgress,
    relativeConfig: c.relativeConfig,
    ...(c.outDir.trim() ? { outDir: c.outDir.trim() } : {}),
    ...(c.id.trim() ? { id: c.id.trim() } : {})
  };
}

/** The Connect wizard: pick an app, choose how it starts, check the plan, connect. */
/*
 * Results that must outlive a remount. Connecting registers a gateway, and the
 * shell remounts the page when the gateway list changes (its own poll finds
 * the new one within 30 seconds), which would wipe the success screen before
 * anyone read it. Kept here, they are shown again until the wizard is closed.
 */
const kept: { done: ConnectApplyResult | null; undo: ConnectClient | null } = { done: null, undo: null };

export function ConnectWizard({ open, onClose: close }: { open: boolean; onClose: () => void }) {
  const onClose = () => {
    kept.done = null;
    kept.undo = null;
    close();
  };
  return (
    <Drawer open={open} onClose={onClose} title="Connect an app" subtitle="Put your toolbox between one of your AI apps and the servers it uses." width={880}>
      {open && <WizardBody onClose={onClose} />}
    </Drawer>
  );
}

function WizardBody({ onClose }: { onClose: () => void }) {
  const { nav, reload } = usePage();
  const [step, setStep] = useState(0);
  const [projectDir, setProjectDir] = useState("");
  const touched = useRef(false);
  const dir = useDebounced(projectDir.trim(), 450);
  const clients = useResource(() => connectApi.clients(dir || undefined), [dir]);
  useEffect(() => {
    if (clients.data && !touched.current && !projectDir) setProjectDir(clients.data.projectDir);
  }, [clients.data]);

  const [scope, setScope] = useState<ConnectScope | null>(null);
  const client = clients.data?.clients.find((c) => c.scope === scope) ?? null;
  const [choices, setChoices] = useState<Choices>(DEFAULTS);
  const [attachFor, setAttachFor] = useState<ConnectClient | null>(null);
  const [undoing, setUndoingState] = useState<ConnectClient | null>(kept.undo);
  const setUndoing = (c: ConnectClient | null) => {
    kept.undo = c;
    setUndoingState(c);
  };

  const options = useMemo(
    () => (client ? optionsFor(client.scope, clients.data?.projectDir ?? "", client.projectScoped, choices) : null),
    [client, clients.data?.projectDir, choices]
  );
  const key = JSON.stringify(options);

  // The plan, kept with the options it answers, so going back and changing
  // nothing does not cost another forty seconds of starting servers.
  const [plan, setPlan] = useState<{ key: string; data: ConnectPlan | null; error: string | null } | null>(null);
  const planning = step >= 2 && options && plan?.key !== key;
  useEffect(() => {
    if (step < 2 || !options || plan?.key === key) return;
    let live = true;
    connectApi
      .plan(options)
      .then((data) => live && setPlan({ key, data, error: null }))
      .catch((err) => live && setPlan({ key, data: null, error: errorText(err) }));
    return () => {
      live = false;
    };
  }, [step, key]);

  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<{ text: string; blocking?: string[]; idTaken?: boolean } | null>(null);
  const [done, setDone] = useState<ConnectApplyResult | null>(kept.done);

  const apply = () => {
    if (!options) return;
    setApplying(true);
    setApplyError(null);
    connectApi
      .apply(options)
      .then((r) => {
        kept.done = r;
        setDone(r);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 409) {
          setApplyError({ text: "A toolbox with that name is already in the console. Choose another name and try again.", idTaken: true });
          return;
        }
        const detail = (err as ApiError).detail as { blocking?: string[]; report?: ConnectPlan } | undefined;
        if (detail?.report) setPlan({ key, data: detail.report, error: null });
        setApplyError({ text: errorText(err), blocking: detail?.blocking });
      })
      .finally(() => setApplying(false));
  };

  if (done) return <Success
        result={done}
        onClose={() => {
          onClose();
          reload();
        }}
        onOpen={(id) => {
          onClose();
          reload();
          go(pageHref(nav, "/", { server: id }));
        }}
      />;

  const pd = plan?.key === key ? plan : null;
  const blocked = !!pd?.data && pd.data.blocking.length > 0;
  const canNext =
    step === 0 ? !!client && client.exists && !client.error && (client.serverCount > 0 || client.alreadyAdopted)
    : step === 1 ? true
    : !!pd?.data && !blocked;

  return (
    <>
      <Wizard
        steps={STEPS}
        step={step}
        onStep={(i) => setStep(Math.max(0, i))}
        canNext={canNext && !applying}
        nextLabel={step === 2 ? "Review and connect" : "Continue"}
        finishLabel={client ? `Connect ${appName(client.scope)}` : "Connect app"}
        onFinish={apply}
        busy={applying || !!planning}
      >
        {step === 0 && (
          <ChooseApp
            clients={clients}
            projectDir={projectDir}
            onProjectDir={(v) => {
              touched.current = true;
              setProjectDir(v);
            }}
            scope={scope}
            onScope={setScope}
            onUndo={setUndoing}
            onAttach={setAttachFor}
          />
        )}
        {step === 1 && client && <ChooseStart client={client} choices={choices} onChange={setChoices} found={pd?.data?.serversFound ?? plan?.data?.serversFound ?? []} />}
        {step === 2 &&
          (planning || !pd ? (
            <Planning />
          ) : pd.error ? (
            <Banner tone="danger" title="The check could not finish" role="alert" actions={<Button size="sm" icon="refresh" onClick={() => setPlan(null)}>Check again</Button>}>
              {pd.error}
            </Banner>
          ) : (
            <PlanView plan={pd.data!} app={appName(client!.scope)} />
          ))}
        {step === 3 && pd?.data && client && (
          <ConfirmStep
            plan={pd.data}
            client={client}
            error={applyError}
            id={choices.id}
            onId={(id) => setChoices({ ...choices, id })}
          />
        )}
      </Wizard>
      <AttachDialog client={attachFor} onClose={() => setAttachFor(null)} onDone={() => clients.reload()} />
      <UndoConnection
        client={undoing}
        projectDir={clients.data?.projectDir}
        onClose={() => setUndoing(null)}
        onDone={() => {
          clients.reload();
          reload();
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------ step 1: app */

function ChooseApp({
  clients,
  projectDir,
  onProjectDir,
  scope,
  onScope,
  onUndo,
  onAttach
}: {
  clients: ReturnType<typeof useResource<Awaited<ReturnType<typeof connectApi.clients>>>>;
  projectDir: string;
  onProjectDir: (v: string) => void;
  scope: ConnectScope | null;
  onScope: (s: ConnectScope) => void;
  onUndo: (c: ConnectClient) => void;
  onAttach: (c: ConnectClient) => void;
}) {
  const list = clients.data?.clients ?? [];
  const dirError = clients.error && !clients.data ? null : clients.error;
  return (
    <div className="flex flex-col gap-5">
      <p className="text-[14px] text-muted">
        Pick the app whose tools you want your toolbox to check. The servers it already uses keep working; they are reached through your toolbox
        instead of directly.
      </p>
      <Field
        label="Project folder"
        help="Some apps keep a server list per project. This is the project they are read from. Use the full path."
        error={dirError ? errorText(dirError) : null}
      >
        <TextInput value={projectDir} onChange={onProjectDir} mono placeholder="/Users/me/my-project" />
      </Field>
      {clients.error && !clients.data ? (
        <Banner tone="danger" title="Your apps could not be checked" actions={<Button size="sm" icon="refresh" onClick={clients.reload}>Check again</Button>}>
          {errorText(clients.error)}
        </Banner>
      ) : !clients.data ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="rounded-[18px] border border-line p-4">
              <Skeleton lines={3} />
            </div>
          ))}
        </div>
      ) : (
        <div role="radiogroup" aria-label="App to connect" className="grid gap-3 sm:grid-cols-2">
          {[...list].sort((x, y) => rank(x) - rank(y)).map((c) => (
            <AppCard
              key={c.scope}
              client={c}
              projectDir={clients.data?.projectDir}
              selected={scope === c.scope}
              onSelect={() => onScope(c.scope)}
              onUndo={() => onUndo(c)}
              onAttach={() => onAttach(c)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Apps that can be connected first, then connected ones, then the rest. */
const rank = (c: ConnectClient) => (c.error ? 3 : c.alreadyAdopted ? 1 : c.exists && c.serverCount > 0 ? 0 : canAttach(c) ? 2 : 4);

/** An app with nothing to move behind the toolbox: one click adds the toolbox to it instead. */
const attachOnly = (c: ConnectClient) => !c.alreadyAdopted && canAttach(c) && !(c.exists && c.serverCount > 0);

export { labelWithFolder };

function AppCard({
  client: c,
  projectDir,
  selected,
  onSelect,
  onUndo,
  onAttach
}: {
  client: ConnectClient;
  projectDir?: string | undefined;
  selected: boolean;
  onSelect: () => void;
  onUndo: () => void;
  onAttach: () => void;
}) {
  /*
   * A toolbox connected from the console is not one this wizard rewrites
   * (adopt refuses it): its app's servers come in with "Bring in servers"
   * on the card instead.
   */
  const usable = c.exists && !c.error && (c.serverCount > 0 || c.alreadyAdopted) && !c.attachedTo;
  const attach = attachOnly(c);
  const id = useId();
  const label = labelWithFolder(c);
  const status = c.error
    ? { tone: "bad" as const, text: "Can't be read" }
    : !c.exists && !attach
      ? { tone: "neutral" as const, text: "Not found" }
      : c.alreadyAdopted
        ? { tone: "ok" as const, text: "Connected" }
        : c.serverCount === 0
          ? { tone: "neutral" as const, text: "No servers yet" }
          : { tone: "warn" as const, text: "Not protected" };
  return (
    <div
      className={cx(
        "flex min-w-0 flex-col gap-2 rounded-[18px] border-[1.5px] p-4 transition-colors",
        selected ? "border-primary bg-ok-tint" : "border-line",
        !usable && "bg-sunken/40"
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        // Named by the app (and its folder), with the rest as its description, not the whole card read as a name (UT5).
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-status ${id}-desc`}
        disabled={!usable}
        onClick={onSelect}
        className="flex min-w-0 flex-col items-start gap-1 text-left disabled:cursor-not-allowed"
      >
        <span className="flex w-full items-start gap-2">
          <span
            aria-hidden
            className={cx(
              "mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border-[1.5px]",
              selected ? "border-primary bg-primary text-white" : "border-[var(--soft)]",
              !usable && "opacity-40"
            )}
          >
            {selected && <Icon name="check" size={12} strokeWidth={3} />}
          </span>
          <span id={`${id}-name`} className={cx("min-w-0 flex-1 text-[15px] font-semibold", !usable && "text-soft")}>{label}</span>
          <span id={`${id}-status`}>
            <Pill tone={status.tone}>{status.text}</Pill>
          </span>
        </span>
        <span id={`${id}-desc`} className="pl-7 text-[13px] text-soft">
          {c.error
            ? sentence(plain(c.error))
            : attach
              ? "It has no servers yet. Connect it to your toolbox, then add servers there."
              : !c.exists
              ? "This app's settings file isn't on this computer."
              : c.alreadyAdopted
                ? c.servers
                  ? connectedLine(c.servers, connectionOf(c))
                  : connectedFallbackLine(c.serverCount)
                : c.serverCount === 0
                  ? "The app has no servers set up, so there is nothing to protect yet."
                  : `${fmt.plural(c.serverCount, "server")} set up, reached directly with nothing checking them.`}
        </span>
        {c.exists && (
          <span className="pl-7">
            <Path>{c.path}</Path>
          </span>
        )}
      </button>
      {attach && (
        <div className="pl-7">
          <Button size="sm" variant="primary" icon="plug" onClick={onAttach}>
            Connect it to your toolbox
          </Button>
        </div>
      )}
      {c.attachedTo && (
        <div className="pl-7">
          <ImportServersButton client={c} {...(projectDir ? { projectDir } : {})} />
        </div>
      )}
      {c.canRevert && (
        <div className="pl-7">
          <Button size="sm" variant="ghost" icon="refresh" onClick={onUndo}>
            Undo connection
          </Button>
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------- step 2: start */

function ChooseStart({ client, choices: c, onChange, found }: { client: ConnectClient; choices: Choices; onChange: (c: Choices) => void; found: string[] }) {
  const set = <K extends keyof Choices>(k: K, v: Choices[K]) => onChange({ ...c, [k]: v });
  const claude = isClaudeCode(client.scope);
  return (
    <div className="flex flex-col gap-7">
      <section>
        <SubHead sub="You can switch at any time on the Protection settings page.">
          How it starts <Help term="watchOnly" />
        </SubHead>
        <ChoiceCards
          label="How it starts"
          value={c.mode}
          onChange={(v) => set("mode", v)}
          options={[
            {
              value: "observe",
              title: MODE.observe.label,
              badge: <Pill tone="ok">Recommended for day one</Pill>,
              body: "Nothing breaks while you settle in. Every call runs, and the activity log shows what would have been blocked or held, so you can adjust before turning protection on."
            },
            {
              value: "enforce",
              title: MODE.enforce.label,
              body: "Rules apply from the first call. Blocked calls stop and changes wait for you, which can interrupt work until the rules fit."
            }
          ]}
        />
      </section>

      <section>
        <SubHead sub="What happens to a call no rule mentions.">
          How careful the toolbox is <Help term="defaultStance" />
        </SubHead>
        <ChoiceCards
          label="How careful the toolbox is"
          columns={3}
          value={c.posture}
          onChange={(v) => set("posture", v)}
          options={(Object.keys(STANCE) as Stance[]).map((s) => ({ value: s, title: STANCE[s].label, body: STANCE[s].explain }))}
        />
      </section>

      <section className="flex flex-col gap-5">
        <Field label={<>Tools nobody has labelled yet <Help term="unknownTools" /></>} help="A tool that hasn't said whether it only looks, makes changes or deletes.">
          <Segmented
            label="Tools nobody has labelled yet"
            value={c.onUnclassified}
            onChange={(v) => set("onUnclassified", v)}
            options={[
              { value: "approve", label: "Ask me first" },
              { value: "deny", label: "Block them" }
            ]}
          />
        </Field>
        <Toggle
          checked={c.packs}
          onChange={(v) => set("packs", v)}
          label="Use ready-made rules for servers your toolbox knows"
          description="For well-known servers such as file system and GitHub, sensible rules are filled in for each tool so you start with less to decide."
        />
        <Toggle
          checked={claude && c.mode === "enforce" && c.clientAllow}
          onChange={(v) => set("clientAllow", v)}
          disabled={!claude || c.mode !== "enforce"}
          label="Don't ask me twice"
          description={
            !claude
              ? `Only Claude Code has this setting. ${appName(client.scope)} keeps asking in its own way.`
              : c.mode !== "enforce"
                ? "Available when protecting. While it only watches, your toolbox never asks, so Claude Code's own question is the only one left."
                : "Claude Code asks before each tool call, and your toolbox asks too when a rule says so. This stops Claude Code asking about your toolbox's tools, so you answer once."
          }
        />
      </section>

      <More title="More options">
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label="Toolbox name" technical="name" optional help="Shown in the console and in the activity log.">
            <TextInput value={c.gatewayName} onChange={(v) => set("gatewayName", v)} mono placeholder="claude-code" />
          </Field>
          <Field label="Name in the app's server list" optional technical="entry name" help="What your toolbox is called inside the app.">
            <TextInput value={c.entryName} onChange={(v) => set("entryName", v)} mono placeholder="hmcp" />
          </Field>
        </div>
        <Field
          label="Rename servers"
          optional
          help={
            found.length
              ? `Found in the app: ${found.join(", ")}. New names use lower-case letters, digits and underscores.`
              : "The name in the app on the left, the name in your toolbox on the right. Lower-case letters, digits and underscores."
          }
        >
          <PairsEditor value={c.rename} onChange={(v) => set("rename", v)} keyLabel="Name in the app" valueLabel="Name in your toolbox" addLabel="Add a rename" />
        </Field>
        <div className="flex flex-col gap-2">
          <Toggle
            checked={c.copyEnv}
            onChange={(v) => set("copyEnv", v)}
            label="Copy keys into the toolbox's settings file"
            description="Gives each server its own copy of the values it needs, such as access keys."
          />
          {c.copyEnv && (
            <Banner tone="warn" title="This writes passwords and keys into a file">
              The toolbox's settings file will hold them in plain text, outside your locked keys. Anyone who can read that file can read them, so don't share it or put it anywhere others can see.
              Leave this off unless a server was left out because of its values.
            </Banner>
          )}
        </div>
        <Toggle
          checked={c.allowLocalHttp}
          onChange={(v) => set("allowLocalHttp", v)}
          label="Allow servers on this computer"
          description="Lets your toolbox reach web servers on this computer or your local network. This adds to your allowed addresses for every web server this toolbox reaches, not just one."
        />
        <Toggle
          checked={c.strictEgress}
          onChange={(v) => set("strictEgress", v)}
          label="Strict allowed addresses"
          description="Each remote server may be reached only at its exact address and port, rather than anywhere on its host."
        />
        <Toggle
          checked={c.relativeConfig}
          onChange={(v) => set("relativeConfig", v)}
          label="Point to the toolbox's settings file by a relative path"
          description="Useful when the project folder is shared or moved, so the app finds the toolbox's settings file wherever the folder lives."
        />
        <Field label="Folder for the toolbox's files" optional help="A full path. By default they go in a .hmcp folder in the project, or in your home folder for apps that aren't per project.">
          <TextInput value={c.outDir} onChange={(v) => set("outDir", v)} mono placeholder="/Users/me/my-project/.hmcp" />
        </Field>
      </More>
    </div>
  );
}

/* ---------------------------------------------------------- step 3: check */

function Planning() {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <div role="status" aria-live="polite" className="flex flex-col items-center gap-4 py-14 text-center">
      <span className="grid h-14 w-14 place-items-center rounded-full bg-ok-tint text-ok">
        <Spinner size={26} />
      </span>
      <div>
        <p className="text-[17px] font-medium">Starting each server to see its tools…</p>
        <p className="mt-1 text-[13.5px] text-soft">
          This can take up to about 40 seconds. Nothing is changed yet. {secs > 2 && <span className="tnum">({secs} s)</span>}
        </p>
      </div>
    </div>
  );
}

const VERDICTS: { key: ConnectVerdict; label: string; icon: IconName; tone: "ok" | "warn" | "bad" | "neutral" }[] = [
  { key: "run", label: "Runs freely", icon: "check", tone: "ok" },
  { key: "ask", label: "Asks first", icon: "clock", tone: "warn" },
  { key: "blocked", label: "Blocked", icon: "x", tone: "bad" },
  { key: "hidden", label: "Hidden", icon: "eye-off", tone: "neutral" }
];

function PlanView({ plan, app }: { plan: ConnectPlan; app: string }) {
  const watch = plan.starting?.mode !== "enforce";
  const suspicious = plan.tools.filter((t) => t.injection);
  return (
    <div className="flex flex-col gap-6">
      {plan.blocking.length > 0 && (
        <Banner tone="danger" role="alert" title="This can't be connected yet">
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {plan.blocking.map((b) => (
              <li key={b}>{sentence(plain(b))}</li>
            ))}
          </ul>
        </Banner>
      )}
      {plan.status === "already-adopted" && plan.blocking.length === 0 && (
        <Banner tone="info" title={`${app} already goes through your toolbox`}>
          Connecting again only applies the change you chose.
        </Banner>
      )}

      <section>
        <SubHead sub={plan.existingGateway ? "New servers are added to the toolbox this app already uses." : undefined}>
          Servers ({plan.upstreams.length})
        </SubHead>
        {plan.upstreams.length === 0 ? (
          <p className="text-[14px] text-soft">No server can go through your toolbox.</p>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {plan.upstreams.map((u) => (
              <li key={u.name} className="flex min-w-0 gap-3 rounded-2xl bg-sunken/60 p-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-surface text-muted">
                  <Icon name={u.transport === "http" ? "external" : "server"} size={17} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <code className="mono text-[13.5px] font-semibold">{u.name}</code>
                    {u.originalName !== u.name && <span className="text-[12px] text-soft">was {u.originalName}</span>}
                    {u.alreadyFronted && <Pill>Already connected</Pill>}
                  </span>
                  <span className="mt-0.5 block truncate text-[12.5px] text-soft">
                    {u.transport === "http" ? `Remote server · ${u.url}` : `Runs on this computer · ${[u.command, ...u.args].join(" ")}`}
                  </span>
                  {(u.envNames.length > 0 || u.passEnv.length > 0 || u.headerNames.length > 0) && (
                    <span className="mt-0.5 block text-[12px] text-soft">
                      Uses <span className="mono">{[...u.envNames, ...u.passEnv, ...u.headerNames].join(", ")}</span>
                    </span>
                  )}
                  {u.warnings.map((w) => (
                    <span key={w} className="mt-1 block text-[12.5px] text-warn">
                      {sentence(plain(w))}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        )}
        {(plan.skipped.length > 0 || plan.malformed.length > 0) && (
          <div className="mt-4">
            <p className="mb-2 text-[13.5px] font-semibold">Left out ({plan.skipped.length + plan.malformed.length})</p>
            <ul className="flex flex-col gap-2">
              {plan.skipped.map((s) => {
                const p = plainSkip(s.reason, s.remedy);
                return (
                  <li key={s.name} className="rounded-2xl border border-line p-3 text-[13.5px]">
                    <code className="mono font-semibold">{s.name}</code>
                    <p className="mt-1 text-muted">{p.reason}</p>
                    <p className="mt-0.5 text-soft">{p.remedy}</p>
                  </li>
                );
              })}
              {plan.malformed.map((m) => (
                <li key={m.name} className="rounded-2xl border border-line p-3 text-[13.5px]">
                  <code className="mono font-semibold">{m.name}</code>
                  <p className="mt-1 text-muted">Its entry in the app's settings could not be read: {sentence(plain(m.message))}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {plan.probeFailures.length > 0 && (
        <Banner tone="danger" title="Some servers didn't start or answer">
          <ul className="mt-1 space-y-1">
            {plan.probeFailures.map((f) => (
              <li key={f.upstream}>
                <code className="mono">{f.upstream}</code>: {sentence(plain(f.message))}
              </li>
            ))}
          </ul>
          <p className="mt-1">Check that each one works in the app on its own, then go back a step and check again.</p>
        </Banner>
      )}

      {plan.tools.length > 0 && (
        <section>
          <SubHead sub={watch ? "For now it only watches, so every call runs. This is what will happen once you turn protection on." : "What happens to each tool from the first call."}>
            Tools ({plan.tools.length})
          </SubHead>
          <div className="grid gap-3 md:grid-cols-2">
            {VERDICTS.map((v) => {
              const tools = plan.tools.filter((t) => t.verdict === v.key);
              if (tools.length === 0) return null;
              return <VerdictGroup key={v.key} label={v.label} icon={v.icon} tone={v.tone} tools={tools} />;
            })}
          </div>
        </section>
      )}

      {(suspicious.length > 0 || plan.findings.length > 0 || plan.namesTooLong.length > 0 || plan.withheld.length > 0) && (
        <section>
          <SubHead>Worth a look</SubHead>
          <ul className="flex flex-col gap-2 text-[13.5px]">
            {suspicious.map((t) => (
              <li key={`inj-${t.name}`} className="flex gap-2 rounded-2xl bg-warn-tint p-3">
                <Icon name="warning" size={17} className="mt-0.5 shrink-0 text-warn" />
                <span>
                  <code className="mono font-semibold">{t.name}</code> has hidden instructions in its description.{" "}
                  {t.hidden ? "The tool will be hidden from your AI app." : "Your toolbox will deal with them as set in its options."}
                </span>
              </li>
            ))}
            {groupFindings(plan.findings).map((g) => (
              <FindingGroup key={g.ruleId} group={g} />
            ))}
            {plan.namesTooLong.map((n) => (
              <li key={`long-${n.name}`} className="flex gap-2 rounded-2xl border border-line p-3">
                <Icon name="warning" size={17} className="mt-0.5 shrink-0 text-warn" />
                <span>
                  <code className="mono font-semibold">{n.name}</code> has a name too long for {app} ({n.length} of {n.limit} letters), so it won't be offered. A shorter
                  server name under More options leaves more room.
                </span>
              </li>
            ))}
            {plan.withheld.map((w) => (
              <li key={`w-${w.name}`} className="flex gap-2 rounded-2xl border border-line p-3">
                <Icon name="eye-off" size={17} className="mt-0.5 shrink-0 text-soft" />
                <span>
                  <code className="mono font-semibold">{w.name}</code> won't be offered: {sentence(plain(w.reason))}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {plan.packs.length > 0 && (
        <section>
          <SubHead>Ready-made rules</SubHead>
          <ul className="flex flex-col gap-2">
            {plan.packs.map((p) => (
              <li key={p.upstreamName} className="flex items-center gap-3 rounded-2xl bg-ok-tint p-3 text-[13.5px]">
                <Icon name="shield-check" size={18} className="shrink-0 text-ok" />
                <span>
                  {p.packLabel} rules for <code className="mono">{p.upstreamName}</code>: {fmt.plural(p.rules.length, "rule")}
                  {p.unmatched.length > 0 && <span className="text-soft"> · {p.unmatched.length} not used by this server</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {plan.warnings.length > 0 && (
        <Banner tone="warn" title="Before you connect">
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {plan.warnings.map((w) => (
              <li key={w}>{sentence(plain(w))}</li>
            ))}
          </ul>
        </Banner>
      )}

      {plan.files && <Files plan={plan} />}
    </div>
  );
}

type Finding = ConnectPlan["findings"][number];

/** One safety-check rule's findings together: a title and a count, details on request. */
function groupFindings(findings: Finding[]): { ruleId: string; high: boolean; items: Finding[] }[] {
  const by = new Map<string, Finding[]>();
  for (const f of findings) by.set(f.ruleId, [...(by.get(f.ruleId) ?? []), f]);
  return [...by.entries()]
    .map(([ruleId, items]) => ({ ruleId, high: items.some((f) => f.severity === "high"), items }))
    .sort((a, b) => Number(b.high) - Number(a.high));
}

function FindingGroup({ group: g }: { group: ReturnType<typeof groupFindings>[number] }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="flex gap-2 rounded-2xl border border-line p-3">
      <Icon name="shield" size={17} className={cx("mt-0.5 shrink-0", g.high ? "text-bad" : "text-warn")} />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2">
          <span className="font-semibold">{ruleTitle(g.ruleId)}</span>
          <span className="mono text-[11.5px] text-soft">{g.ruleId}</span>
          {g.items.length > 1 && <span className="text-soft">· {g.items.length} places</span>}
          {g.ruleId in GLOSSARY && <Help term={g.ruleId as GlossaryKey} />}
        </span>
        <Button size="sm" variant="ghost" className="-ml-3" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide details" : "Show details"}
        </Button>
        {open && (
          <ul className="mt-1 list-disc space-y-1 pl-5 text-[13px] text-muted">
            {g.items.map((f, i) => (
              <li key={i} className="break-words">{sentence(plain(f.message))}</li>
            ))}
          </ul>
        )}
      </span>
    </li>
  );
}

function VerdictGroup({ label, icon, tone, tools }: { label: string; icon: IconName; tone: "ok" | "warn" | "bad" | "neutral"; tools: ConnectTool[] }) {
  const [all, setAll] = useState(tools.length <= 8);
  const shown = all ? tools : tools.slice(0, 8);
  return (
    <div className="rounded-[18px] border border-line p-4">
      <div className="mb-2 flex items-center gap-2">
        <Pill tone={tone} icon={icon}>
          {label}
        </Pill>
        <span className="tnum text-[13px] text-soft">{tools.length}</span>
      </div>
      <ul className="flex flex-col">
        {shown.map((t) => (
          <li key={t.name} className="flex items-center gap-2 border-b border-faint py-1.5 last:border-b-0">
            <EffectIcon effect={t.effect} />
            <code className="mono min-w-0 flex-1 truncate text-[12.5px]" title={t.name}>
              {t.name}
            </code>
            <span className="shrink-0 text-[12px] text-soft" title={t.decidedBy}>
              {decidedByLabel(t.decidedBy)}
            </span>
          </li>
        ))}
      </ul>
      {!all && (
        <Button size="sm" variant="ghost" className="mt-1" onClick={() => setAll(true)}>
          Show all {tools.length} tools
        </Button>
      )}
    </div>
  );
}

function Files({ plan }: { plan: ConnectPlan }) {
  const f = plan.files!;
  const rows: [string, string | null][] = [
    ["The app's settings, changed to use your toolbox", f.clientConfig],
    ["Backup of the app's settings", f.wholeFileBackup],
    ["Record used to undo the connection", f.backupRecord],
    ["The toolbox's settings file", f.gatewayConfig],
    [f.policyKept ? "Protection settings (kept as they are)" : "Protection settings", f.policy],
    ["Claude Code permission for “Don't ask me twice”", f.clientSettings]
  ];
  return (
    <section>
      <SubHead>Files that will be written</SubHead>
      <dl className="flex flex-col gap-2 text-[13px]">
        {rows
          .filter(([, p]) => p)
          .map(([label, p]) => (
            <div key={label} className="grid gap-x-4 sm:grid-cols-[240px_1fr]">
              <dt className="text-muted">{label}</dt>
              <dd>
                <Path>{p}</Path>
              </dd>
            </div>
          ))}
      </dl>
    </section>
  );
}

/* -------------------------------------------------------- step 4: connect */

function ConfirmStep({
  plan,
  client,
  error,
  id,
  onId
}: {
  plan: ConnectPlan;
  client: ConnectClient;
  error: { text: string; blocking?: string[]; idTaken?: boolean } | null;
  id: string;
  onId: (v: string) => void;
}) {
  const app = appName(client.scope);
  const watch = plan.starting?.mode !== "enforce";
  const fresh = plan.upstreams.filter((u) => !u.alreadyFronted).length;
  const items: [IconName, string][] = [
    ["plug", fresh > 0 ? `${fmt.plural(fresh, "server")} in ${client.label} will go through your toolbox.` : "The change you chose is applied to your toolbox."],
    ["file", "A backup of the app's settings is kept, so you can undo this here at any time."],
    [watch ? "eye" : "shield-check", watch ? "For now it only watches: everything runs, and the activity log shows what would have been stopped." : "It starts protecting: your rules apply from the first call."],
    ["refresh", `${app} has to be restarted afterwards to pick up your toolbox.`]
  ];
  return (
    <div className="flex flex-col gap-5">
      <SubHead>When you connect</SubHead>
      <ul className="flex flex-col gap-3">
        {items.map(([icon, text]) => (
          <li key={text} className="flex items-start gap-3 text-[14.5px]">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ok-tint text-ok">
              <Icon name={icon} size={17} />
            </span>
            <span className="pt-1.5">{text}</span>
          </li>
        ))}
      </ul>
      {error && (
        <Banner tone="danger" role="alert" title="It wasn't connected">
          {error.blocking?.length ? (
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {error.blocking.map((b) => (
                <li key={b}>{sentence(plain(b))}</li>
              ))}
            </ul>
          ) : (
            error.text
          )}
        </Banner>
      )}
      {error?.idTaken && (
        <Field label="Toolbox name in the console" technical="id" help="Lower-case letters, digits, dashes and underscores.">
          <TextInput value={id} onChange={onId} mono placeholder="claude-code-2" />
        </Field>
      )}
    </div>
  );
}

function Success({ result, onClose, onOpen }: { result: ConnectApplyResult; onClose: () => void; onOpen: (id: string) => void }) {
  const app = appName(result.scope);
  const a = result.applied;
  return (
    <div className="flex flex-col gap-6">
      <Stepper steps={STEPS} current={STEPS.length} />
      <EmptyState
        icon="check"
        title={`Done. Restart ${app} so it picks up your toolbox.`}
        actions={
          <>
            {result.registryId && (
              <Button variant="primary" icon="arrow-right" onClick={() => onOpen(result.registryId!)}>
                Open this toolbox
              </Button>
            )}
            <Button onClick={onClose}>Close</Button>
          </>
        }
      >
        {a.replaced.length > 0
          ? `${a.replaced.join(", ")} now ${a.replaced.length === 1 ? "goes" : "go"} through your toolbox.`
          : "Your toolbox is set up as you chose."}{" "}
        {result.starting?.mode === "enforce" ? "It is protecting from the first call." : "For now it only watches, so nothing is blocked yet."}
      </EmptyState>
      <div className="flex flex-col gap-2 rounded-[18px] bg-sunken/60 p-4 text-[13px]">
        <p className="font-semibold">What was backed up</p>
        {a.wholeFileBackup && (
          <p>
            A copy of the app's settings as they were: <Path>{a.wholeFileBackup}</Path>
          </p>
        )}
        <p>
          What's needed to undo it: <Path>{a.backupRecord}</Path>
        </p>
        {a.clientAllowAdded && <p>Claude Code won't ask a second time about your toolbox's tools.</p>}
      </div>
      {a.literalSecretsInBackup && (
        <Banner tone="warn" title="The backups hold a password or key">
          A server you connected had a key written out in the app's settings, so both backup files contain it. Keep them private.
        </Banner>
      )}
      {result.warning && <Banner tone="warn">{sentence(plain(result.warning))}</Banner>}
    </div>
  );
}

/* --------------------------------------------- an app with no servers yet */

/**
 * "Connect it to your toolbox": for an app that has no servers to move, add
 * the toolbox to it directly. With more than one toolbox the person picks
 * which; with none, adding a server sets one up first.
 */
function AttachDialog({ client, onClose, onDone }: { client: ConnectClient | null; onClose: () => void; onDone: () => void }) {
  const { servers, serverId, nav } = usePage();
  const usable = servers.filter((s) => s.ok);
  const [chosen, setChosen] = useState<string | null>(null);
  const gatewayId = chosen ?? (usable.some((s) => s.id === serverId) ? serverId : (usable[0]?.id ?? null));
  if (!client) return null;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Connect ${appName(client.scope)} to your toolbox`}
      width={600}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      {!gatewayId ? (
        <EmptyState icon="server" title="You don't have a toolbox yet" compact>
          Adding your first server sets one up. Then come back here and connect {appName(client.scope)}.
          <span className="mt-4 block">
            <Button variant="primary" icon="plus" onClick={() => go(withQuery(nav, { connect: null, add: "server" }))}>
              Add a server
            </Button>
          </span>
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-4">
          {usable.length > 1 && (
            <Field label="Which toolbox">
              <Segmented label="Which toolbox" value={gatewayId} onChange={setChosen} options={usable.map((s) => ({ value: s.id, label: s.label }))} />
            </Field>
          )}
          <AttachApp key={gatewayId} gatewayId={gatewayId} scope={client.scope} onDone={onDone} />
        </div>
      )}
    </Dialog>
  );
}
