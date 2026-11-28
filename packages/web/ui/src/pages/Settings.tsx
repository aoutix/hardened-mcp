import { useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import { onboardingApi, type ConsoleSettings, type SecretsResponse } from "../api/onboarding";
import { DECISION_STEPS, GLOSSARY, MODE, type GlossaryEntry } from "../copy";
import {
  Banner,
  Button,
  Card,
  Dialog,
  EmptyState,
  Help,
  Icon,
  LinkButton,
  Pill,
  PageHeader,
  SecretInput,
  Segmented,
  Skeleton,
  TextInput,
  Toggle,
  fmt,
  useResource,
  useToast,
  type IconName
} from "../kit";
import { go } from "../router";
import { normalise, restart } from "./start/progress";
import { useTheme, type ThemeMode } from "../theme";
import { usePage } from "../shell/PageContext";
import { shown } from "./connections/words";

/**
 * Settings & help: things about this browser and this console, plus the
 * explanations that every other page links into. It renders with no gateway
 * registered, because that is exactly when someone comes looking for help.
 */
export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings & help" subtitle="How the console looks, how your session works, and what every term means." />
      <div className="space-y-5">
        <div className="grid gap-5 lg:grid-cols-2">
          <Appearance />
          <Session />
        </div>
        <ConsoleOptions />
        <LockedKeys />
        <HowItWorks />
        <Glossary />
        <About />
      </div>
    </>
  );
}

function Appearance() {
  const { mode, setMode } = useTheme();
  return (
    <Card title="Appearance">
      <p className="mb-4 text-[14px] text-muted">Choose how the console looks. This is saved in this browser only.</p>
      <Segmented<ThemeMode>
        label="Colour theme"
        value={mode}
        onChange={setMode}
        options={[
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
          { value: "system", label: "Match this computer" }
        ]}
      />
    </Card>
  );
}

function Session() {
  return (
    <Card title="Your session">
      <ul className="space-y-3.5 text-[14px]">
        <Fact icon="lock">The console runs only on this computer. Nobody else on your network can open it.</Fact>
        <Fact icon="clock">You stay signed in for 8 hours, or until the console is restarted.</Fact>
        <Fact icon="refresh">
          If you're signed out, start hardened-mcp again the way you did the first time. It opens this page signed in.
        </Fact>
      </ul>
    </Card>
  );
}

function Fact({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-sunken text-muted">
        <Icon name={icon} size={16} />
      </span>
      <span className="pt-1.5 text-muted">{children}</span>
    </li>
  );
}

/* --------------------------------------------------------- how it works */

function HowItWorks() {
  const { servers } = usePage();
  /*
   * The customer question only exists where one toolbox serves several
   * customers. On a home computer it reads as "why is this asking about my
   * customers?", so it is left out unless a toolbox here keeps customers apart.
   */
  const multiCustomer = servers.some((s) => s.tenantRequired === true || (s.tenantScope ?? "") !== "");
  const steps = DECISION_STEPS.filter((key) => multiCustomer || key !== "step2Customer");
  const [showTechnical, setShowTechnical] = useState(false);
  return (
    <Card title="How protection works">
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <div>
          <p className="mb-5 text-[14px] text-muted">
            Every time your AI app calls a tool, the toolbox asks these questions in order. The first one that has an
            answer decides what happens to the call.
          </p>
          <ol className="relative">
            {steps.map((key, i) => {
              const step = GLOSSARY[key];
              const last = i === steps.length - 1;
              return (
                <li key={key} className="relative flex gap-4 pb-6 last:pb-0">
                  {!last && <span aria-hidden className="absolute top-9 bottom-0 left-[17px] w-0.5 rounded-full bg-line" />}
                  <span className="tnum relative grid h-9 w-9 shrink-0 place-items-center rounded-full bg-green-deep text-[14px] font-bold text-white">
                    {i + 1}
                  </span>
                  <div className="min-w-0 pt-1">
                    <p className="text-[15px] font-medium">{step.plain.replace(/^\d+\.\s*/, "")}</p>
                    <p className="mt-0.5 text-[13.5px] leading-relaxed text-soft">{step.explain}</p>
                    {showTechnical && <code className="mono mt-1 block text-[11.5px] text-soft">{step.technical}</code>}
                  </div>
                </li>
              );
            })}
          </ol>
          <button type="button" className="mt-4 text-[13px] font-medium text-ok underline-offset-2 hover:underline" aria-pressed={showTechnical} onClick={() => setShowTechnical((v) => !v)}>
            {showTechnical ? "Hide technical names" : "Show technical names"}
          </button>
        </div>
        <div className="space-y-4">
          <Explainer icon="eye" title={<>Watch-only mode <Help term="watchOnly" /></>}>
            {MODE.observe.explain} Use it to see what your rules would do before you rely on them. A tool you turned off
            stays off, even in watch-only mode.
          </Explainer>
          <Explainer icon="key" title={<>Pre-approvals <Help term="preApproval" /></>}>
            {GLOSSARY.preApproval.explain} When a call would ask you first, a matching pre-approval lets it run instead.
            Each use is written to the activity log.
          </Explainer>
          <Explainer icon="activity" title={<>The activity log chain <Help term="hashChain" /></>}>
            Every entry in the activity log carries a fingerprint of the entry before it. Editing, removing or reordering
            an entry breaks the chain, and “Check log integrity” on the Activity page finds it. Saving the latest
            fingerprint somewhere else also lets you prove later that nothing was cut from the end.
          </Explainer>
        </div>
      </div>
    </Card>
  );
}

function Explainer({ icon, title, children }: { icon: IconName; title: ReactNode; children: ReactNode }) {
  return (
    <div className="rounded-2xl bg-sunken/60 p-4">
      <p className="flex items-center gap-2 text-[15px] font-medium">
        <Icon name={icon} size={18} className="text-ok" />
        {title}
      </p>
      <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted">{children}</p>
    </div>
  );
}

/* -------------------------------------------------------------- glossary */

/*
 * A few technical names in the glossary are the command that does the job,
 * which this console never asks anyone to type. Those are left out here.
 */
const looksLikeCommand = (t: string) => /^(?:npx\s+)?hmcp[\w-]*\s+\S/.test(t);

function Glossary() {
  const [query, setQuery] = useState("");
  const entries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (Object.entries(GLOSSARY) as [string, GlossaryEntry][])
      .filter(([key]) => !key.startsWith("step"))
      .filter(([, e]) => !needle || `${e.plain} ${e.technical} ${e.explain}`.toLowerCase().includes(needle));
  }, [query]);
  return (
    <Card
      title="Glossary"
      actions={<span className="text-[13px] text-soft">{fmt.plural(entries.length, "term")}</span>}
    >
      <div className="mb-5 max-w-md">
        <TextInput type="search" value={query} onChange={setQuery} aria-label="Search the glossary" placeholder="Search terms, such as pre-approval" />
      </div>
      {entries.length === 0 ? (
        <EmptyState icon="search" title="No term matches that search" compact>
          Try a shorter word, or the name you saw in a file.
        </EmptyState>
      ) : (
        <dl className="grid gap-x-8 md:grid-cols-2">
          {entries.map(([key, e]) => (
            <div key={key} className="border-t border-faint py-3.5">
              <dt className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                <span className="text-[15px] font-medium">{e.plain}</span>
                {!looksLikeCommand(e.technical) && <code className="mono text-[11.5px] text-soft">{e.technical}</code>}
              </dt>
              <dd className="mt-1 text-[13.5px] leading-relaxed text-muted">{e.explain}</dd>
            </div>
          ))}
        </dl>
      )}
    </Card>
  );
}

/* ----------------------------------------------------------------- about */

function About() {
  const { servers } = usePage();
  const health = useResource(() => api.health(), []);
  return (
    <Card title="About">
      <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-[200px_1fr]">
        {/* Not the step count from health: that counts internal stages, and
            "How protection works" above already lists the six a person sees. */}
        <dt className="text-[13.5px] text-soft">Console</dt>
        <dd className="text-[14px]">
          {health.loading && !health.data ? (
            <Skeleton width={120} />
          ) : health.data?.ok ? (
            "Running on this computer"
          ) : (
            <span className="text-soft">Not answering. Reload the page.</span>
          )}
        </dd>
        <dt className="text-[13.5px] text-soft">Toolboxes in this console</dt>
        <dd className="text-[14px]">
          {servers.length === 0 ? (
            <span className="text-soft">None yet. Add one from Connections.</span>
          ) : (
            <ul className="space-y-2">
              {servers.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{s.label}</span>
                  <code className="mono text-[11.5px] text-soft">{s.id}</code>
                  {!s.ok ? (
                    <Pill tone="bad" icon="warning">Cannot be read</Pill>
                  ) : s.running ? (
                    <Pill tone="ok" icon="check">Running</Pill>
                  ) : (
                    <Pill>Not running</Pill>
                  )}
                  {s.ok && s.enforcement && <Pill tone={MODE[s.enforcement].tone}>{MODE[s.enforcement].label}</Pill>}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
    </Card>
  );
}

/* ------------------------------------------------- guide and public list */

/*
 * Console settings live in ~/.hmcp/console.json, written by the console
 * server. Both cards here write the whole object back, so each starts from
 * the copy the last save returned rather than from what was first loaded.
 */
function ConsoleOptions() {
  const loaded = useResource(() => onboardingApi.settings().then(normalise), []);
  const [mine, setMine] = useState<ConsoleSettings | null>(null);
  const [busy, setBusy] = useState<"guide" | "registry" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const s = mine ?? loaded.data;

  const write = async (next: ConsoleSettings, what: "guide" | "registry") => {
    setBusy(what);
    setError(null);
    try {
      const saved = normalise(await onboardingApi.saveSettings(next));
      setMine(saved);
      return saved;
    } catch (err) {
      setError((err as Error).message || "That couldn't be saved.");
      return null;
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card title="Getting started guide">
        <p className="text-[14px] text-muted">
          A step-by-step walk through adding a server, connecting your AI app and trying it out. It takes about five minutes,
          and you can leave it at any step.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <LinkButton href="/start" variant="primary" iconRight="arrow-right">
            Open the guide
          </LinkButton>
          <Button
            icon="refresh"
            loading={busy === "guide"}
            disabled={!s}
            onClick={async () => {
              if (!s) return;
              const saved = await write({ ...s, onboarding: restart(s.onboarding) }, "guide");
              if (saved) go("/start");
            }}
          >
            Show the guide again
          </Button>
        </div>
        <p className="mt-3 text-[12.5px] text-soft">
          “Show the guide again” starts it from the top, and the console opens it for you while you have no servers.
        </p>
      </Card>

      <Card
        title={
          <span className="flex items-center gap-2">
            Public server list <Help term="publicList" />
          </span>
        }
      >
        {loaded.error && !s ? (
          <Banner tone="warn">This setting couldn't be read. Reload the page to try again.</Banner>
        ) : !s ? (
          <Skeleton lines={3} />
        ) : (
          <Toggle
            checked={s.registry.enabled}
            disabled={busy === "registry"}
            onChange={async (on) => {
              const saved = await write({ ...s, registry: { enabled: on } }, "registry");
              if (saved) toast.show("ok", on ? "Public server list turned on" : "Public server list turned off");
            }}
            label="Search the public list when adding a server"
            description={
              <>
                When this is on, the words you type in "Search the public list" are sent to the public list of MCP
                servers to find matches. Only those words are sent: nothing about you, this computer or your servers.
                Servers from the list haven't been checked by us. Turn this off to keep every search on this computer.
              </>
            }
          />
        )}
        {error && (
          <div className="mt-4">
            <Banner tone="danger" role="alert">
              {error}
            </Banner>
          </div>
        )}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------ locked keys */

type Secret = SecretsResponse["secrets"][number];

function LockedKeys() {
  const res = useResource(() => onboardingApi.secrets(), []);
  const [replacing, setReplacing] = useState<Secret | null>(null);
  const [removing, setRemoving] = useState<Secret | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const toast = useToast();
  const list = res.data?.secrets ?? [];

  const signInAgain = async (k: Secret) => {
    if (!k.server_url) return;
    setSigningIn(k.name);
    try {
      const flow = await onboardingApi.oauthStart({ serverUrl: k.server_url, secretName: k.name, label: k.label });
      window.open(flow.authorizeUrl, "_blank", "noopener");
      // The sign-in finishes in the other tab; watch for it here.
      const until = Date.now() + 10 * 60_000;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 2000));
        const f = await onboardingApi.oauthFlow(flow.state);
        if (f.status === "done") {
          toast.show("ok", `Signed in to ${k.label ?? k.name} again`);
          break;
        }
        if (f.status !== "waiting") {
          toast.show("bad", f.problem ?? "The sign-in didn't finish. Try again.");
          break;
        }
      }
    } catch (err) {
      toast.show("bad", (err as Error).message || "The sign-in couldn't start.");
    } finally {
      setSigningIn(null);
      res.reload();
    }
  };

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Locked keys <Help term="lockedKey" />
        </span>
      }
      actions={res.data ? <span className="text-[13px] text-soft">{fmt.plural(list.length, "key")}</span> : undefined}
    >
      <p className="mb-4 max-w-3xl text-[14px] text-muted">
        Keys and sign-ins your servers use. They're kept in a file only your user account can open, and the console never
        shows them. You can replace a key or remove one that nothing uses.
      </p>
      {res.error && !res.data ? (
        <Banner tone="warn" actions={<Button size="sm" icon="refresh" onClick={res.reload}>Try again</Button>}>
          Your locked keys couldn't be listed right now.
        </Banner>
      ) : !res.data ? (
        <Skeleton height={48} lines={3} />
      ) : list.length === 0 ? (
        <EmptyState icon="key" title="No locked keys yet" compact>
          When you add a server that needs a key or a sign-in, it's kept here.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-faint">
          {list.map((k) => (
            <li key={k.name} className="flex flex-wrap items-start gap-x-4 gap-y-3 py-4 first:pt-0 last:pb-0">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-sunken text-muted">
                <Icon name={k.kind === "oauth" ? "user" : "key"} size={18} />
              </span>
              <div className="min-w-0 flex-1 basis-56">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="text-[15px] font-medium">{k.label ?? k.name}</span>
                  <code className="mono text-[11.5px] text-soft">{k.name}</code>
                </p>
                <p className="mt-1 flex flex-wrap items-center gap-2 text-[12.5px] text-soft">
                  {k.kind === "oauth" ? (
                    <>
                      <Pill>Sign-in</Pill>
                      {k.status === "needs-sign-in" ? (
                        <Pill tone="warn" icon="warning">Needs signing in again</Pill>
                      ) : (
                        <Pill tone="ok" icon="check">Signed in</Pill>
                      )}
                      {k.status !== "needs-sign-in" && k.expires_at && (
                        <span title={fmt.dateTime(k.expires_at)}>Renews by itself, next {fmt.relativeTime(k.expires_at)}</span>
                      )}
                    </>
                  ) : (
                    <>
                      <Pill>Key</Pill>
                      <span>Changed {fmt.relativeTime(k.updated_at)}</span>
                    </>
                  )}
                </p>
                <p className="mt-1.5 text-[13px] text-muted">
                  {k.usedBy.length === 0
                    ? "Not used by any server."
                    : `Used by ${k.usedBy.map((u) => `${u.upstream} (${u.gatewayId})`).join(", ")}`}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                {k.kind === "oauth" ? (
                  k.server_url && (
                    <Button size="sm" icon="user" loading={signingIn === k.name} onClick={() => void signInAgain(k)}>
                      Sign in again
                    </Button>
                  )
                ) : (
                  <Button size="sm" icon="edit" onClick={() => setReplacing(k)}>
                    Replace
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(k)} aria-label={`Remove ${k.label ?? k.name}`}>
                  Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {res.data?.path && (
        <p className="mt-4 text-[12.5px] text-soft">
          Stored in <code className="mono text-[11.5px] break-all">{res.data.path}</code>
        </p>
      )}

      <ReplaceKey secret={replacing} onClose={() => setReplacing(null)} onSaved={res.reload} />
      <RemoveKey secret={removing} onClose={() => setRemoving(null)} onRemoved={res.reload} />
    </Card>
  );
}

function ReplaceKey({ secret, onClose, onSaved }: { secret: Secret | null; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const close = () => {
    setValue("");
    setError(null);
    onClose();
  };
  const name = secret?.label ?? secret?.name ?? "";
  const submit = async () => {
    if (!secret || !value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onboardingApi.replaceSecret(secret.name, value.trim());
      toast.show("ok", `${name} replaced`);
      onSaved();
      close();
    } catch (err) {
      setError((err as Error).message || "The key couldn't be saved.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!secret}
      onClose={close}
      title={`Replace ${name}`}
      description="Paste the new key. The old one is overwritten, and servers that use it pick up the new one by themselves."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={busy} disabled={!value.trim()}>
            Save the new key
          </Button>
        </>
      }
    >
      {/* The box straight away: the dialog is already the "replace" step, so no second Replace button. */}
      <label htmlFor="replace-key-input" className="mb-1.5 flex flex-wrap items-baseline gap-x-2 block text-[13px] font-semibold">
        New key {secret && <code className="mono text-[11.5px] font-normal text-soft">{secret.name}</code>}
      </label>
      <SecretInput id="replace-key-input" value={value} onChange={setValue} placeholder="Paste the new key here" />
      {error && (
        <div className="mt-3">
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        </div>
      )}
    </Dialog>
  );
}

function RemoveKey({ secret, onClose, onRemoved }: { secret: Secret | null; onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const name = secret?.label ?? secret?.name ?? "";
  const inUse = (secret?.usedBy.length ?? 0) > 0;
  const close = () => {
    setError(null);
    onClose();
  };
  const remove = async () => {
    if (!secret) return;
    setBusy(true);
    setError(null);
    try {
      await onboardingApi.deleteSecret(secret.name);
      toast.show("ok", `${name} removed`);
      onRemoved();
      close();
    } catch (err) {
      // The server refuses a key still in use (409); its message says which servers.
      setError((err as Error).message || "The key couldn't be removed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!secret}
      onClose={close}
      tone="danger"
      title={inUse ? `${name} is still in use` : `Remove ${name}?`}
      description={
        inUse
          ? `${secret!.usedBy.map((u) => shown(u.upstream)).join(", ")} ${secret!.usedBy.length === 1 ? "uses" : "use"} this key, so it can't be removed yet. Remove ${secret!.usedBy.length === 1 ? "that server" : "those servers"} first, or replace the key instead.`
          : "It's deleted from your locked keys. This can't be undone, but you can always add the key again later."
      }
      footer={
        inUse ? (
          <Button variant="primary" onClick={close}>
            OK
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="danger" icon="trash" onClick={() => void remove()} loading={busy}>
              Remove the key
            </Button>
          </>
        )
      }
    >
      {error && (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      )}
    </Dialog>
  );
}
