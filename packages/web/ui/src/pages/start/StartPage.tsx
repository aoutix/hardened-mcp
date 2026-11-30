import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../api";
import {
  onboardingApi,
  watchAddServer,
  type CatalogEntry,
  type ConsoleSettings,
  type InstallResponse,
  type StartStep
} from "../../api/onboarding";
import { Button, Dialog, Icon, Spinner, cx } from "../../kit";
import { go } from "../../router";
import { resetAddServerFlow } from "../add/AddServerFlow";
import {
  ADD_IDLE,
  DEFAULT_SETTINGS,
  STEPS,
  STEP_LABEL,
  STEP_TITLE,
  addFlowAfter,
  broughtServers,
  continueReady,
  dismiss,
  leavingNeedsAsk,
  markDone,
  moveTo,
  nextFrom,
  normalise,
  prevStep,
  resumeStep,
  afterUndo,
  settleAdd,
  withPending,
  type AddFlow
} from "./progress";
import { AppStep, ComputerStep, DoneStep, ProtectStep, ServerStep, TryStep, WelcomeStep, type Attached, type ProtectApply } from "./steps";

/**
 * /start -- the getting-started guide, full screen, outside the shell.
 *
 * Seven steps, each skippable, with progress saved to the console settings so
 * closing the tab and coming back lands on the same step. "Go to the console"
 * is on every step; it marks the guide dismissed so Home stops sending people
 * here, and Settings can bring it back.
 *
 * Saving is best effort: if settings can't be read or written (an older
 * console), the guide still works in this tab, it just won't remember.
 */
export function StartPage() {
  const [settings, setSettings] = useState<ConsoleSettings | null>(null);
  const [step, setStep] = useState<StartStep>("welcome");
  const [saveTrouble, setSaveTrouble] = useState(false);
  const [gatewayId, setGatewayId] = useState<string | null>(null);
  const [existing, setExisting] = useState<string[]>([]);
  const [added, setAdded] = useState<InstallResponse[]>([]);
  const [attached, setAttached] = useState<Attached | null>(null);
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  // The app had no servers to bring in: after adding one, the guide goes back to the app step to connect it.
  const [backToApp, setBackToApp] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // The protect step's choice, applied by the footer's Continue as well as by its own button.
  const protectApply = useRef<ProtectApply | null>(null);
  const [continuing, setContinuing] = useState(false);
  const moved = useRef(false);
  /*
   * The add-server flow on the server step, as its calls tell it (UT3/UT1): while a
   * server is being set up or tested, the guide's Back is hidden and leaving
   * asks first; once the save comes back, Continue works without Done.
   */
  const [flow, setFlow] = useState<AddFlow>(ADD_IDLE);
  const [asking, setAsking] = useState<null | (() => void)>(null);
  // Read when leaving: a confirmed leave runs later than the render that asked, and a save may have come back since.
  const flowNow = useRef(flow);
  flowNow.current = flow;
  // After an in-step action whose button goes away (Done, Connect), focus goes to Continue, not to <body> (UT4).
  const primary = useRef<HTMLSpanElement>(null);
  const [focusPrimary, setFocusPrimary] = useState(0);
  // Writes go out one after another, so an older save can't land after a newer one.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef<ConsoleSettings>(DEFAULT_SETTINGS);

  /**
   * The toolbox later steps use, and the servers already in it: `prefer` (the
   * one just connected), else "main", else the first. On opening the guide a
   * console with none leaves things as they are; after an Undo it clears them.
   * Resolves to the servers in that toolbox, or null when they couldn't be read.
   */
  const loadServers = useCallback(
    (prefer: string | null, opts: { isLive?: () => boolean; clear?: boolean } = {}): Promise<string[] | null> =>
      api
        .servers()
        .then((list) => {
          const usable = list.filter((s) => s.ok);
          const gw = usable.find((s) => s.id === prefer) ?? usable.find((s) => s.id === "main") ?? usable[0];
          const ups = gw?.upstreams ?? [];
          if (opts.isLive && !opts.isLive()) return ups;
          if (!gw && !opts.clear) return ups;
          setGatewayId(gw?.id ?? null);
          setExisting(ups);
          return ups;
        })
        .catch(() => null),
    []
  );

  useEffect(() => {
    let live = true;
    onboardingApi
      .settings()
      .then(normalise, () => {
        setSaveTrouble(true);
        return DEFAULT_SETTINGS;
      })
      .then((s) => {
        if (!live) return;
        latest.current = s;
        setSettings(s);
        setStep(resumeStep(s.onboarding));
      });
    void loadServers(null, { isLive: () => live });
    onboardingApi
      .catalog()
      .then((c) => live && setEntries(c.entries))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [loadServers]);

  const save = useCallback((onboarding: ConsoleSettings["onboarding"]) => {
    const next = { ...latest.current, onboarding };
    latest.current = next;
    setSettings(next);
    const write = () =>
      onboardingApi.saveSettings(next).then(
        () => setSaveTrouble(false),
        () => setSaveTrouble(true)
      );
    queue.current = queue.current.then(write, write);
    return queue.current;
  }, []);

  /** A save not yet Done'd counts as added, and the flow's kept result is let go, so it isn't shown again elsewhere. */
  const settleFlow = () => {
    const f = flowNow.current;
    if (f.pending) {
      const pending = f.pending;
      setAdded((a) => settleAdd({ added: a, gatewayId: null }, pending).added);
      setGatewayId(pending.gatewayId);
    }
    if (f.state !== "idle") resetAddServerFlow();
    setFlow(ADD_IDLE);
  };

  /** Leaving the server step mid-test asks first; anything else goes straight on. */
  const guarded = (action: () => void) => {
    if (leavingNeedsAsk(step, flow)) setAsking(() => action);
    else action();
  };

  const goTo = (to: StartStep, completed?: StartStep) => {
    if (step === "server" && to !== "server") {
      settleFlow();
      setBackToApp(false);
    }
    moved.current = true;
    setStep(to);
    void save(moveTo(latest.current.onboarding, to, completed));
  };

  const leave = async (href = "/") => {
    if (step === "server") settleFlow();
    // Await the write: Home redirects here again if it reads "not dismissed".
    await save(dismiss(latest.current.onboarding));
    go(href);
  };

  useEffect(() => {
    if (step !== "server") return;
    return watchAddServer((a) => setFlow((f) => addFlowAfter(f, a)));
  }, [step]);

  useEffect(() => {
    if (focusPrimary) primary.current?.querySelector("button")?.focus();
  }, [focusPrimary]);

  // Move focus to the new step's heading, so a screen reader hears where it is
  // and Tab continues from the top of the step, not from a button that's gone.
  useEffect(() => {
    if (!moved.current) return;
    heading.current?.focus();
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
  }, [step]);

  // Say where you are in the tab's title too, for someone switching tabs with a screen reader.
  useEffect(() => {
    const before = document.title;
    document.title = `Step ${STEPS.indexOf(step) + 1} of ${STEPS.length}: ${STEP_LABEL[step]} – hardened-mcp`;
    return () => {
      document.title = before;
    };
  }, [step]);

  const index = STEPS.indexOf(step);
  const done = settings?.onboarding.done ?? [];
  const servers = [...existing, ...withPending(added, flow.pending).map((a) => a.upstreamName)];
  const midAdd = leavingNeedsAsk(step, flow);

  return (
    <div className="min-h-dvh bg-canvas text-ink">
      <header className="sticky top-0 z-20 border-b border-faint bg-canvas/95">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3 sm:px-6">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#2a2623]">
            <img src="/brand/mark.svg" alt="" width={24} height={24} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-semibold">Getting started</span>
            <span className="block text-[12.5px] text-soft">hardened-mcp</span>
          </span>
          <Button variant="ghost" size="sm" iconRight="arrow-right" onClick={() => guarded(() => void leave())}>
            Go to the console
          </Button>
        </div>
      </header>

      {!settings ? (
        <main className="flex min-h-[60dvh] items-center justify-center">
          <p role="status" className="flex items-center gap-3 text-soft">
            <Spinner /> Getting things ready…
          </p>
        </main>
      ) : (
        <div className="mx-auto grid max-w-6xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-10 lg:py-10">
          <nav aria-label="Guide steps" className="lg:sticky lg:top-24 lg:self-start">
            {/* Phone: one line and a bar. Desktop: the whole list. */}
            <div className="lg:hidden">
              <p className="text-[13px] font-semibold text-soft">
                Step {index + 1} of {STEPS.length}
              </p>
              <div
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-line"
                role="progressbar"
                aria-label="Progress through the guide"
                aria-valuemin={1}
                aria-valuemax={STEPS.length}
                aria-valuenow={index + 1}
              >
                <div className="h-full rounded-full bg-primary" style={{ width: `${((index + 1) / STEPS.length) * 100}%` }} />
              </div>
            </div>
            <ol className="hidden flex-col gap-1 lg:flex">
              {STEPS.map((s, i) => {
                const here = s === step;
                const finished = done.includes(s);
                return (
                  <li key={s}>
                    <button
                      type="button"
                      onClick={() => (s === step ? undefined : guarded(() => goTo(s)))}
                      aria-current={here ? "step" : undefined}
                      className={cx(
                        "flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left text-[14px] transition-colors",
                        here ? "bg-surface font-semibold shadow-[var(--shadow-sm)]" : "text-muted hover:bg-faint"
                      )}
                    >
                      <span
                        className={cx(
                          "tnum grid h-7 w-7 shrink-0 place-items-center rounded-full text-[12.5px] font-bold",
                          finished
                            ? "bg-primary text-white"
                            : here
                              ? "border-2 border-[var(--primary)] text-ink"
                              : "border-[1.5px] border-line text-soft"
                        )}
                      >
                        {finished ? <Icon name="check" size={14} strokeWidth={2.6} /> : i + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{STEP_LABEL[s]}</span>
                      {finished && <span className="sr-only">(done)</span>}
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>

          <main className="min-w-0">
            <article className="card p-5 sm:p-8" aria-labelledby="start-step-h">
              <p className="eyebrow text-soft">
                Step {index + 1} · {STEP_LABEL[step]}
              </p>
              <h1 id="start-step-h" ref={heading} tabIndex={-1} className="display mt-2 text-[28px] outline-none sm:text-[34px]">
                {STEP_TITLE[step]}
              </h1>
              <div className="mt-5">
                {step === "welcome" && <WelcomeStep />}
                {step === "computer" && <ComputerStep entries={entries} />}
                {step === "server" && (
                  <ServerStep
                    gatewayId={gatewayId}
                    existing={existing}
                    added={added}
                    entries={entries}
                    onAdded={(r) => {
                      setGatewayId(r.gatewayId);
                      setAdded((a) => withPending(a, r));
                      setFlow(ADD_IDLE);
                      setFocusPrimary((n) => n + 1);
                    }}
                    onClosed={() => setFlow(ADD_IDLE)}
                  />
                )}
                {step === "app" && (
                  <AppStep
                    gatewayId={gatewayId}
                    onAttached={(a) => {
                      setAttached(a);
                      setFocusPrimary((n) => n + 1);
                    }}
                    onConnected={(r, app) => {
                      setAttached({
                        configPath: r.configPath,
                        entryName: "",
                        backupPath: r.backupPath,
                        alreadyConnected: r.alreadyConnected,
                        restartHint: r.restartHint,
                        appLabel: app.label,
                        scope: app.scope
                      });
                      setGatewayId(r.toolbox.id);
                      setBackToApp(false);
                      void loadServers(r.toolbox.id);
                      // The app's own servers came with it: the server step is done already.
                      if (broughtServers(r)) void save(markDone(latest.current.onboarding, "server"));
                      setFocusPrimary((n) => n + 1);
                    }}
                    onUndone={() => {
                      setAttached(null);
                      // The server step stays done only while there are still servers, as the console says now.
                      void loadServers(gatewayId, { clear: true }).then((ups) => {
                        if (ups) void save(afterUndo(latest.current.onboarding, ups.length));
                      });
                    }}
                    onNeedsServer={() => setBackToApp(true)}
                    onAddServer={() => {
                      setBackToApp(true);
                      goTo("server");
                    }}
                    onProtect={() => goTo("protect")}
                  />
                )}
                {step === "try" && <TryStep entries={entries} servers={servers} appLabel={attached?.appLabel ?? null} />}
                {step === "protect" && <ProtectStep gatewayId={gatewayId} onAddServer={() => goTo("server")} applyRef={protectApply} />}
                {step === "done" && <DoneStep gatewayId={gatewayId} onLeave={(href) => void leave(href)} />}
              </div>

              {/*
               * Hidden while a server is being set up or tested: the add flow has
               * its own buttons, and a second row of Skip / Continue under them
               * confused (UT3). It comes back once the server is saved or the
               * setup is closed.
               */}
              <footer className={cx("mt-8 flex-wrap items-center gap-2 border-t border-faint pt-5", midAdd ? "hidden" : "flex")}>
                {index > 0 && (
                  <Button variant="ghost" icon="arrow-left" onClick={() => goTo(prevStep(step))}>
                    Back
                  </Button>
                )}
                <span className="flex-1" />
                {/* Skip passes over the server step rather than sending someone back to the app they skipped. */}
                {step !== "done" && (
                  <Button variant="ghost" onClick={() => guarded(() => goTo(nextFrom(step, done, false)))}>
                    Skip for now
                  </Button>
                )}
                <Primary
                  buttonRef={primary}
                  step={step}
                  ready={continueReady(step, servers.length, !!attached, flow)}
                  busy={continuing}
                  onNext={async () => {
                    /*
                     * On the protect step, Continue does what the ticked choice
                     * says. It used to move on with "Protect me now" ticked and
                     * protection still off, and then mark the step done.
                     */
                    if (step === "protect" && protectApply.current) {
                      setContinuing(true);
                      const applied = await protectApply.current().finally(() => setContinuing(false));
                      if (!applied) return;
                    }
                    goTo(nextFrom(step, done, backToApp), step);
                  }}
                  onFinish={() => void leave()}
                />
              </footer>
            </article>
            <Dialog
              open={!!asking}
              onClose={() => setAsking(null)}
              title="Leave without saving this server?"
              description="You're in the middle of setting up a server. If you leave now, it isn't added, and you'd start it again next time."
              footer={
                <>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      const go = asking;
                      setAsking(null);
                      go?.();
                    }}
                  >
                    Leave without saving
                  </Button>
                  <Button variant="primary" onClick={() => setAsking(null)}>
                    Keep setting it up
                  </Button>
                </>
              }
            />
            {saveTrouble && (
              <p className="mt-3 text-center text-[12.5px] text-soft" role="status">
                Your progress couldn't be saved, so the guide may start over next time. Everything you add is still saved.
              </p>
            )}
          </main>
        </div>
      )}
    </div>
  );
}

/** The main button: says what pressing it means on this step. Only enabled once the step's work is done, except where there's none. */
function Primary({
  buttonRef,
  step,
  ready,
  busy,
  onNext,
  onFinish
}: {
  /** Wraps the button, so focus can be put on it (the kit's Button takes no ref). */
  buttonRef: RefObject<HTMLSpanElement | null>;
  step: StartStep;
  ready: boolean;
  busy: boolean;
  onNext: () => void;
  onFinish: () => void;
}) {
  if (step === "done")
    return (
      <span ref={buttonRef} className="contents">
        <Button variant="primary" iconRight="arrow-right" onClick={onFinish}>
          Go to the console
        </Button>
      </span>
    );
  const label = step === "welcome" ? "Let's start" : step === "try" ? "I've tried it" : "Continue";
  // Said on the page, not only in a hover tooltip a keyboard or screen-reader user never meets.
  const why = ready ? null : step === "server" ? "Add a server first, or skip for now." : "Connect an app first, or skip for now.";
  return (
    <>
      {why && (
        <p id="start-continue-why" className="order-last basis-full text-right text-[13px] text-soft">
          {why}
        </p>
      )}
      <span ref={buttonRef} className="contents">
        <Button
          variant="primary"
          iconRight="arrow-right"
          onClick={onNext}
          disabled={!ready}
          loading={busy}
          aria-describedby={why ? "start-continue-why" : undefined}
        >
          {label}
        </Button>
      </span>
    </>
  );
}
