import { useEffect, useRef, useState, type RefObject } from "react";
import { ApiError, api } from "../../api";
import type { CatalogEntry, DoctorResponse, DraftServer, FieldValues, InstallResponse, LiveResponse, TestServerResponse, UpstreamLiveState } from "../../api/onboarding";
import { tellAddServer } from "../../api/onboarding";
import { getGatewayFile, type Upstream } from "../../api/runtime";
import { problemWords, type FixAction, type ProblemContext } from "../../copy-onboarding";
import { Banner, Button, ConfirmLoosen, Icon, Skeleton, Spinner, StatusDot, cx } from "../../kit";
import { ServerProblem } from "../connections/ServerHealth";
import { errorText, isStale, loosensOf } from "../connections/words";
import { go, pageHref, useNav } from "../../router";
import { Choose, type ChooseTab } from "./Choose";
import { onboardingApi } from "./client";
import { ProblemCard } from "./Problem";
import { TestResults, Testing } from "./Results";
import { Setup, type FocusRequest } from "./Setup";
import {
  LOCAL_OK_VALUE,
  SAVED_KEY_PREFIX,
  SIGN_IN_VALUE,
  catalogMatch,
  draftFromUpstream,
  valuesFromUpstream,
  strangerLocalAddress,
  initialValues,
  nextLive,
  nameProblem,
  signInSecretName,
  usesSignIn,
  withSignIn,
  validateAll,
  type LiveOutcome
} from "./model";

/**
 * Add a server: Popular / Search the public list / Paste instructions /
 * Advanced, then the setup screen (guide + fields + sign-in), Test it, and
 * Save and turn on. Used by Connections (`?add=server`) and by /start.
 */
export interface AddServerFlowProps {
  /** The gateway to add to; null before any exists (install creates "main"). */
  gatewayId: string | null;
  /** Called once the server is saved (and, when a gateway runs, live). */
  onDone: (result: InstallResponse) => void;
  onCancel?: () => void;
  /** Start on this catalog entry's setup screen. */
  initialCatalogId?: string;
  /** /start shows a shorter catalog ("Popular" only, top picks first). */
  compact?: boolean;
  /**
   * Set a saved server up again, starting on its setup screen with the fix
   * already under way ("Choose the folder again" opens the folder picker).
   * Saving puts it back in its own place. For the Connections page's fix buttons.
   */
  fixUpstream?: { upstream: Upstream; action: FixAction; path?: string };
}

interface Picked {
  draft: DraftServer;
  entry: CatalogEntry | null;
}

type Test = { kind: "running" } | { kind: "done"; res: TestServerResponse } | { kind: "error"; text: string } | null;

interface Saved {
  result: InstallResponse;
  name: string;
  live: LiveOutcome;
  settled: boolean;
}

/*
 * The result screen, kept outside React. Saving can create the first gateway,
 * and the shell remounts the page when it notices a new one, which would wipe
 * the result before anyone read it. Cleared when the flow is left.
 */
const kept: { saved: Saved | null } = { saved: null };

/** Catalog entries whose Test it makes a harmless call that tries the key (their catalog `check`). */
const CHECKED_ENTRIES = new Set(["brave-search"]);

/** Forget a finished flow's result; for a container closed without going through the flow's own buttons. */
export function resetAddServerFlow(): void {
  kept.saved = null;
}

export function AddServerFlow(props: AddServerFlowProps) {
  const { gatewayId, onDone, onCancel, initialCatalogId, compact, fixUpstream } = props;
  const [tab, setTab] = useState<ChooseTab>("popular");
  const [picked, setPicked] = useState<Picked | null>(null);
  const [loadingPick, setLoadingPick] = useState<string | null>(initialCatalogId ?? null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [values, setValues] = useState<FieldValues>({});
  const [name, setName] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  const [tried, setTried] = useState(false);
  const [serverProblems, setServerProblems] = useState<Record<string, string>>({});
  const [test, setTest] = useState<Test>(null);
  const [focus, setFocus] = useState<FocusRequest>(null);
  const [doctor, setDoctor] = useState<DoctorResponse | null>(null);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ text: string; retest?: boolean } | null>(null);
  const [loosen, setLoosen] = useState<string[] | null>(null);
  const [saved, setSavedState] = useState<Saved | null>(kept.saved);
  /** Whether the toolbox only watches (protection off), so the results can say what happens now. */
  const [watching, setWatching] = useState<boolean | null>(null);
  useEffect(() => {
    if (!gatewayId) {
      setWatching(true); // A new toolbox starts by watching.
      return;
    }
    let on = true;
    api
      .protection(gatewayId)
      .then((p) => on && setWatching(p.enforcement !== "enforce"))
      .catch(() => on && setWatching(null));
    return () => {
      on = false;
    };
  }, [gatewayId]);
  /** The saved server this setup takes the place of, when a fix opened it. */
  const [replacing, setReplacing] = useState<string | null>(null);
  const setSaved = (s: Saved | null) => {
    kept.saved = s;
    setSavedState(s);
  };
  const heading = useRef<HTMLHeadingElement>(null);

  const stage = saved ? "done" : test && test.kind !== "error" ? "test" : picked ? "setup" : "choose";
  // Move focus to the new step's heading, so a screen reader hears where it is.
  useEffect(() => {
    heading.current?.focus();
  }, [stage]);

  /* ---- choosing */

  const begin = (draft: DraftServer, entry: CatalogEntry | null, given: FieldValues = {}) => {
    setPicked({ draft, entry });
    setReplacing(null);
    // A saved key chosen for a field (setting a server up again) travels beside the fields.
    const chosen = Object.fromEntries(Object.entries(given).filter(([k]) => k.startsWith(SAVED_KEY_PREFIX)));
    setValues({ ...initialValues(draft, given), ...chosen });
    setName(draft.name);
    setSignedIn(false);
    setTried(false);
    setServerProblems({});
    setTest(null);
    setSaveError(null);
    if (draft.requires.length && !doctor) checkComputer();
  };

  const openEntry = (entry: CatalogEntry, variant?: string, keep?: FieldValues) => {
    setLoadingPick(entry.id);
    setPickError(null);
    onboardingApi
      .catalogDraft(entry.id, variant)
      .then((r) => begin(r.draft, entry, keep))
      .catch((err) => setPickError(errorText(err)))
      .finally(() => setLoadingPick(null));
  };

  /*
   * Setting a saved server up again: from its catalog entry when it came
   * from one (so its ready-made rules follow the new folder), else as it is.
   */
  const [fixBusy, setFixBusy] = useState(false);
  const enterFix = async (up: Upstream, action: FixAction, path?: string) => {
    setFixBusy(true);
    setPickError(null);
    try {
      const entries = (await onboardingApi.catalog()).entries;
      const match = catalogMatch(up, entries);
      let d: DraftServer;
      let given: FieldValues;
      let entry: CatalogEntry | null = null;
      if (match) {
        d = (await onboardingApi.catalogDraft(match.entry.id, match.variant)).draft;
        given = valuesFromUpstream(d, up, path);
        entry = match.entry;
      } else {
        ({ draft: d, values: given } = draftFromUpstream(up, path));
      }
      begin(d, entry, given);
      setReplacing(up.name);
      setName(up.name);
      const now = Date.now();
      const firstOf = (kinds: string[]) => d.fields.find((f) => kinds.includes(f.kind))?.id;
      if (action === "choose-folder") setFocus({ kind: "folder", field: firstOf(["folder", "folders"]), nonce: now });
      else if (action === "replace-key") {
        const f = firstOf(["secret"]);
        if (f) setValues((v) => Object.fromEntries(Object.entries({ ...v, [f]: "" }).filter(([k]) => k !== `${SAVED_KEY_PREFIX}${f}`)));
        setFocus(f ? { kind: "field", field: f, nonce: now } : null);
      } else if (action === "sign-in") setFocus({ kind: "sign-in", nonce: now });
    } catch (err) {
      setPickError(errorText(err));
    } finally {
      setFixBusy(false);
    }
  };
  useEffect(() => {
    if (fixUpstream && !kept.saved) void enterFix(fixUpstream.upstream, fixUpstream.action, fixUpstream.path);
  }, [fixUpstream?.upstream.name, fixUpstream?.action]);

  useEffect(() => {
    if (!initialCatalogId || kept.saved) return;
    onboardingApi
      .catalog()
      .then((c) => {
        const e = c.entries.find((x) => x.id === initialCatalogId);
        if (e) openEntry(e);
        else setLoadingPick(null);
      })
      .catch((err) => {
        setPickError(errorText(err));
        setLoadingPick(null);
      });
  }, [initialCatalogId]);

  const checkComputer = () => {
    setDoctorBusy(true);
    onboardingApi
      .doctor()
      .then(setDoctor)
      .catch(() => undefined) // The machine check is a help, not a gate: Test it says what is missing anyway.
      .finally(() => setDoctorBusy(false));
  };

  /* ---- Test it */

  const draft = picked?.draft ?? null;
  const signIn = draft ? usesSignIn(draft) : false;
  const secretName = signInSecretName(name || draft?.name || "server");

  const runTest = () => {
    if (!draft) return;
    setTried(true);
    setSaveError(null);
    const local = validateAll(draft, values);
    if (Object.keys(local).length || nameProblem(name)) {
      const first = draft.fields.find((f) => local[f.id]);
      if (first) setFocus({ kind: "field", field: first.id, nonce: Date.now() });
      setTest({ kind: "error", text: nameProblem(name) ? "The name under More options needs fixing." : "Some settings need fixing first. They are marked above." });
      return;
    }
    if (signIn && !signedIn) {
      setTest({ kind: "error", text: `Sign in with ${draft.displayName} first.` });
      return;
    }
    if (strangerLocalAddress(draft, values) && values[LOCAL_OK_VALUE] !== true) {
      setTest({ kind: "error", text: "This server's address is on your own computer or network. Tick “This is on my own computer or network” first, or choose another server." });
      return;
    }
    setTest({ kind: "running" });
    setServerProblems({});
    onboardingApi
      .testServer({
        ...(gatewayId ? { gatewayId } : {}),
        draft,
        values: signIn ? { ...values, [SIGN_IN_VALUE]: secretName } : values,
        ...(name.trim() !== draft.name ? { name: name.trim() } : {}),
        ...(replacing ? { replacing } : {})
      })
      .then((res) => {
        if (Object.keys(res.problems).length) {
          setServerProblems(res.problems);
          const first = draft.fields.find((f) => res.problems[f.id]);
          if (first) setFocus({ kind: "field", field: first.id, nonce: Date.now() });
          setTest({ kind: "error", text: "Some settings need fixing first. They are marked above." });
          return;
        }
        setTest({ kind: "done", res });
      })
      .catch((err) => setTest({ kind: "error", text: errorText(err) }));
  };

  const fix = (action: FixAction) => {
    if (!draft) return;
    const now = Date.now();
    const firstOf = (kinds: string[]) => draft.fields.find((f) => kinds.includes(f.kind))?.id;
    switch (action) {
      case "retry":
      case "allow-address":
        return runTest();
      case "install-runtime":
      case "start-runtime":
        return checkComputer();
      case "show-details":
        return;
      case "choose-folder": {
        setTest(null);
        const folderField = firstOf(["folder", "folders"]);
        if (!folderField && draft.launch.transport === "stdio" && picked) {
          // A pasted server has no folder field: its folder is one of its arguments. Make that a folder choice.
          const missingPath = test?.kind === "done" ? test.res.outcome.problem?.detail?.path : undefined;
          const rebuilt = draftFromUpstream({ name: name || draft.name, transport: "stdio", command: draft.launch.command, args: draft.launch.args ?? [] }, missingPath);
          if (rebuilt.draft.fields.some((f) => f.kind === "folders")) {
            const nd: DraftServer = { ...draft, launch: { ...draft.launch, args: (rebuilt.draft.launch as { args?: string[] }).args ?? [] }, fields: [...draft.fields, ...rebuilt.draft.fields] };
            setPicked({ ...picked, draft: nd });
            setValues((v) => ({ ...v, folders: rebuilt.values["folders"] ?? [] }));
            return setFocus({ kind: "folder", field: "folders", nonce: now });
          }
          return setFocus(null);
        }
        return setFocus({ kind: "folder", field: folderField, nonce: now });
      }
      case "replace-key": {
        setTest(null);
        const f = firstOf(["secret"]);
        if (f) setValues((v) => Object.fromEntries(Object.entries({ ...v, [f]: "" }).filter(([k]) => k !== `${SAVED_KEY_PREFIX}${f}`)));
        return setFocus(f ? { kind: "field", field: f, nonce: now } : null);
      }
      case "sign-in":
        // A server found to offer sign-in only by testing it becomes a
        // sign-in server first, so there is a Sign in button to focus.
        if (!usesSignIn(draft) && picked) setPicked({ ...picked, draft: withSignIn(draft) });
        setTest(null);
        setSignedIn(false);
        return setFocus({ kind: "sign-in", nonce: now });
      case "check-address": {
        setTest(null);
        const f = firstOf(["url", "text"]);
        return setFocus(f ? { kind: "field", field: f, nonce: now } : null);
      }
    }
  };

  /*
   * A fix on the "Saved, but it isn't working yet" screen that needs the setup
   * screen again (another folder, a key typed afresh, signing in). The saved
   * server is taken back out first: testing again under the same name would
   * otherwise save a second copy beside the broken one.
   */
  const [reopenError, setReopenError] = useState<string | null>(null);
  const reopen = async (action: FixAction, upstream: Upstream | null, path?: string) => {
    if (!saved) return;
    setReopenError(null);
    const { upstreamName } = saved.result;
    if (picked) {
      // The saved server stays until the new setup is saved in its place.
      setSaved(null);
      setReplacing(upstreamName);
      setName(upstreamName);
      fix(action);
      return;
    }
    // The page was reloaded since saving, so the setup screen is built again from the saved server.
    let up = upstream;
    if (!up) {
      try {
        const file = await getGatewayFile(saved.result.gatewayId);
        up = file.config?.upstreams.find((u) => u.name === upstreamName) ?? null;
      } catch (err) {
        setReopenError(errorText(err));
        return;
      }
    }
    if (!up) {
      setReopenError(`The server "${upstreamName}" isn't in your toolbox any more.`);
      return;
    }
    setSaved(null);
    await enterFix(up, action, path);
  };

  /* ---- Save and turn on */

  // Set at once, not on the next render: a double-click used to send two installs (UT3).
  const savingNow = useRef(false);
  const save = async (acknowledged?: boolean) => {
    if (test?.kind !== "done" || savingNow.current) return;
    savingNow.current = true;
    setSaving(true);
    setSaveError(null);
    let expected: { gateway: string; policy: string } | undefined;
    if (gatewayId) {
      try {
        const [g, p] = await Promise.all([getGatewayFile(gatewayId), api.protection(gatewayId)]);
        expected = { gateway: g.digest, policy: p.policyWrite.digest };
      } catch {
        expected = undefined; // The install checks again on its side.
      }
    }
    try {
      if (!acknowledged) {
        // Ask first what saving would loosen, so the confirmation isn't driven by a refused save.
        const preview = (await onboardingApi.install(gatewayId ?? "main", {
          probeId: test.res.probeId,
          ...(expected ? { expected } : {}),
          preview: true
        })) as unknown as { preview?: boolean; loosens?: string[] };
        if (preview.preview && (preview.loosens ?? []).length > 0) {
          setLoosen(preview.loosens!);
          return;
        }
      }
      const result = await onboardingApi.install(gatewayId ?? "main", {
        probeId: test.res.probeId,
        ...(expected ? { expected } : {}),
        ...(acknowledged ? { acknowledged: { loosens: true as const } } : {})
      });
      setLoosen(null);
      // A save that needs a restart looks once too, to say why straight away.
      const watch = result.apply === "live" || result.apply === "pending" || result.apply === "needs-restart";
      setSaved({ result, name: draft?.displayName ?? result.upstreamName, live: { kind: "waiting" }, settled: !watch });
    } catch (err) {
      if (err instanceof ApiError && err.needsLoosenAck) {
        setLoosen(loosensOf(err));
      } else if (err instanceof ApiError && (err.status === 410 || /probe/i.test(err.code))) {
        setLoosen(null);
        setSaveError({ text: "The test result is too old to save. Test it again, then save.", retest: true });
      } else {
        setLoosen(null);
        setSaveError({ text: isStale(err) ? "The toolbox's settings changed while you were here. Save again to use the latest." : errorText(err) });
      }
    } finally {
      savingNow.current = false;
      setSaving(false);
    }
  };

  /* ---- after saving: watch it come up, for up to 15 seconds */

  useEffect(() => {
    if (!saved || saved.settled) return;
    const started = Date.now();
    const gw = saved.result.gatewayId;
    let live = true;
    const tick = () =>
      onboardingApi
        .live(gw)
        .then((l: LiveResponse) => {
          if (!live) return;
          const { live: o, settled } = nextLive(l, saved.result.upstreamName, saved.result.apply, Date.now() - started, started);
          setSaved({ ...saved, live: o, settled });
        })
        .catch(() => live && (saved.result.apply === "needs-restart" || Date.now() - started >= 15_000) && setSaved({ ...saved, settled: true }));
    const id = setInterval(tick, 1000);
    void tick();
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [saved?.result.upstreamName, saved?.settled]);

  const leave = () => {
    kept.saved = null;
    onCancel?.();
  };
  const finish = () => {
    const r = saved?.result;
    kept.saved = null;
    if (r) onDone(r);
  };

  /* ---- views */

  if (saved)
    return (
      <Done
        saved={saved}
        heading={heading}
        onFinish={finish}
        onRewatch={() => setSaved({ ...saved, live: { kind: "waiting" }, settled: false })}
        onReopen={(a, up, path) => void reopen(a, up, path)}
        reopenError={reopenError}
      />
    );

  if (!picked) {
    return (
      <div className="flex flex-col gap-5">
        <h2 ref={heading} tabIndex={-1} className="text-[17px] font-semibold outline-none">
          {compact ? "Pick a server to add" : "Find the server you want"}
        </h2>
        {pickError && (
          <Banner tone="danger" role="alert">
            {pickError}
          </Banner>
        )}
        {(loadingPick && initialCatalogId) || fixBusy ? (
          <Skeleton lines={5} />
        ) : (
          <div className="relative">
            {loadingPick && (
              <div role="status" className="absolute inset-0 z-10 grid place-items-center rounded-[18px] bg-surface/70">
                <span className="flex items-center gap-2 text-[14px]">
                  <Spinner /> Opening…
                </span>
              </div>
            )}
            <Choose compact={compact} tab={tab} onTab={setTab} onCatalog={(e) => openEntry(e)} onDraft={(d, v) => begin(d, null, v)} />
          </div>
        )}
        {onCancel && (
          <div className="flex justify-end border-t border-faint pt-5">
            <Button variant="ghost" onClick={leave}>
              Cancel
            </Button>
          </div>
        )}
      </div>
    );
  }

  const d = picked.draft;
  const back = (
    <Button variant="ghost" icon="arrow-left" onClick={() => (test ? setTest(null) : (setPicked(null), tellAddServer({ kind: "picker" })))} disabled={test?.kind === "running" || saving}>
      {test && test.kind !== "error" ? "Change its settings" : "Choose another server"}
    </Button>
  );

  const problem =
    test?.kind === "done" && !test.res.outcome.ok
      ? (test.res.outcome.problem ?? { code: "unknown" as const, message: "It did not start, and gave no reason." })
      : null;
  const localApp =
    d.source.kind === "catalog" && d.launch.transport === "http" && /^https?:\/\/(127\.|localhost|\[::1\])/i.test(d.launch.url) ? (picked.entry?.name ?? d.displayName) : undefined;
  const problemContext: ProblemContext = {
    firstSignIn: signIn ? !signedIn : test?.kind === "done" && !!test.res.signInAvailable,
    ...(localApp ? { desktopApp: localApp.replace(/\s*\(desktop app\)\s*$/i, "") } : {}),
    hasFolderField: d.fields.some((f) => f.kind === "folder" || f.kind === "folders") || d.launch.transport === "stdio"
  };

  if (stage === "test" && test) {
    return (
      <div className="flex flex-col gap-5">
        <h2 ref={heading} tabIndex={-1} className="text-[17px] font-semibold outline-none">
          Test {d.displayName}
        </h2>
        {test.kind === "running" ? (
          <Testing transport={d.launch.transport} />
        ) : test.kind === "done" && test.res.outcome.ok ? (
          <>
            <TestResults
              outcome={test.res.outcome}
              name={d.displayName}
              watching={watching}
              keyUnchecked={d.fields.some((f) => f.kind === "secret") && !(d.source.kind === "catalog" && CHECKED_ENTRIES.has(d.source.id))}
            />
            {test.res.egressHosts.length > 0 && (
              <p className="flex items-start gap-2 text-[13px] text-soft">
                <Icon name="shield" size={16} className="mt-0.5 shrink-0" />
                <span>
                  Saving lets the toolbox reach <span className="mono">{test.res.egressHosts.join(", ")}</span>. You'll be asked to confirm.
                </span>
              </p>
            )}
          </>
        ) : test.kind === "done" ? (
          <ProblemCard
            problem={problem!}
            onFix={fix}
            context={problemContext}
            extra={
              <>
                {test.res.signInAvailable && !signIn && test.res.outcome.problem?.code !== "needs-sign-in" && (
                  <Button size="sm" icon="key" onClick={() => fix("sign-in")}>
                    Sign in instead
                  </Button>
                )}
                {problemWords(problem!, problemContext).fix?.action !== "retry" && (
                  <Button size="sm" icon="refresh" onClick={runTest}>
                    Try again
                  </Button>
                )}
              </>
            }
          />
        ) : null}
        {saveError && (
          <Banner
            tone="danger"
            role="alert"
            title="It wasn't saved"
            actions={
              saveError.retest ? (
                <Button size="sm" icon="refresh" onClick={runTest}>
                  Test it again
                </Button>
              ) : undefined
            }
          >
            {saveError.text}
          </Banner>
        )}
        <div className="flex flex-wrap justify-between gap-2 border-t border-faint pt-5">
          {back}
          {test.kind === "done" && test.res.outcome.ok && (
            <Button variant="primary" icon="power" onClick={() => void save()} loading={saving}>
              Save and turn on
            </Button>
          )}
        </div>
        <ConfirmLoosen
          open={!!loosen}
          title={`Save ${d.displayName}?`}
          confirmLabel="Save and turn on"
          consequences={loosen ?? []}
          busy={saving}
          error={saveError?.text ?? null}
          onCancel={() => setLoosen(null)}
          onConfirm={() => void save(true)}
        >
          Adding this server lets your AI apps do more than before. Here is exactly what changes. Nothing is saved until you press Save and turn on.
        </ConfirmLoosen>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <h2 ref={heading} tabIndex={-1} className="sr-only outline-none">
        Set up {d.displayName}
      </h2>
      <Setup
        draft={d}
        entry={picked.entry}
        values={values}
        onValues={(v) => {
          setValues(v);
          setServerProblems({});
        }}
        problems={serverProblems}
        tried={tried}
        onVariant={(variant) => picked.entry && openEntry(picked.entry, variant, values)}
        name={name}
        onName={setName}
        signedIn={signedIn}
        onSignedIn={setSignedIn}
        doctor={doctor}
        doctorBusy={doctorBusy}
        onRecheck={checkComputer}
        focus={focus}
      />
      {test?.kind === "error" && (
        <p role="alert" className="flex items-center gap-1.5 text-[13.5px] font-medium text-bad">
          <Icon name="warning" size={16} strokeWidth={2} /> {test.text}
        </p>
      )}
      <div className="flex flex-wrap justify-between gap-2 border-t border-faint pt-5">
        {back}
        <Button variant="primary" icon="play" onClick={runTest} disabled={!!loadingPick}>
          Test it
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------- done */

function Done({
  saved,
  heading,
  onFinish,
  onRewatch,
  onReopen,
  reopenError
}: {
  saved: Saved;
  heading: RefObject<HTMLHeadingElement | null>;
  onFinish: () => void;
  /** Something was fixed or retried: watch it come up again. */
  onRewatch: () => void;
  /** Back to the setup screen for this fix, with the saved server as the file has it (null until read). */
  onReopen: (action: FixAction, upstream: Upstream | null, path?: string) => void;
  reopenError: string | null;
}) {
  const { result, live, settled, name } = saved;
  const nav = useNav();
  const watching = !settled;
  // The saved server as the toolbox file has it, so the fixes on the
  // Connections page (new key, sign in) work here the same way.
  const [upstream, setUpstream] = useState<Upstream | null>(null);
  const broken = live.kind === "problem" || live.kind === "needs-sign-in";
  useEffect(() => {
    if (!broken || upstream) return;
    let on = true;
    getGatewayFile(result.gatewayId)
      .then((f) => on && f.broken === null && setUpstream(f.config.upstreams.find((u) => u.name === result.upstreamName) ?? null))
      .catch(() => undefined);
    return () => {
      on = false;
    };
  }, [broken, result.gatewayId, result.upstreamName]);
  let title: string;
  let body: string | null = null;
  let icon: "check" | "clock" | "warning" = "check";
  if (live.kind === "live") {
    title = `Live — ${live.tools} ${live.tools === 1 ? "tool" : "tools"} ready`;
    body = `${name} is on. Your AI app can use it now, no restart needed.`;
  } else if (result.apply === "not-running") {
    title = `${name} is saved`;
    body = "It turns on when your AI app opens your toolbox. If you haven't connected an app yet, that's the next step.";
  } else if (result.apply === "needs-restart" || live.kind === "needs-restart") {
    title = `${name} is saved. Restart your AI app once`;
    // The toolbox's own reason when it has given one (which setting), straight away.
    body =
      (live.kind === "needs-restart" ? live.why : undefined) ??
      "The running toolbox couldn't take this change while running. Quit your AI app and open it again.";
    icon = "clock";
  } else if (live.kind === "needs-sign-in") {
    title = "Saved, but it needs you to sign in";
    body = "Press Sign in again below. It turns on as soon as you're signed in.";
    icon = "warning";
  } else if (live.kind === "problem") {
    title = "Saved, but it isn't working yet";
    icon = "warning";
  } else if (watching) {
    title = `Turning on ${name}…`;
    icon = "clock";
  } else {
    title = `${name} is saved`;
    body = "It's still starting. You can see how it's doing on the Connections page.";
    icon = "clock";
  }
  const state: UpstreamLiveState | null =
    live.kind === "problem"
      ? { name: result.upstreamName, state: "failed", problem: live.problem, since: "", attempts: 0, tool_count: 0 }
      : live.kind === "needs-sign-in"
        ? { name: result.upstreamName, state: "needs-sign-in", since: "", attempts: 0, tool_count: 0 }
        : null;
  // Leaving for another page ends the flow, so coming back starts afresh.
  const leaveFor = (path: string) => {
    kept.saved = null;
    go(pageHref(nav, path, { server: result.gatewayId }));
  };
  return (
    <div className="flex flex-col gap-5">
      {/* One title, said once: it is the heading focus moves to, and the live region reads it (UT4/UT6: "Saved Saved"). */}
      <div role="status" aria-live="polite" className="flex flex-col items-center gap-3 py-6 text-center">
        <span
          aria-hidden
          className={cx(
            "grid h-12 w-12 place-items-center rounded-full",
            icon === "check" ? "bg-ok-tint text-ok" : icon === "warning" ? "bg-warn-tint text-warn" : "bg-sunken text-muted"
          )}
        >
          <Icon name={icon} size={22} strokeWidth={2} />
        </span>
        <h2 ref={heading} tabIndex={-1} className="text-[17px] font-semibold outline-none">
          {title}
        </h2>
        <div className="max-w-[46ch] text-[14px] text-muted">
          {watching && live.kind === "waiting" ? (
            <span className="inline-flex items-center gap-2">
              <StatusDot state="connecting" label="Starting" />
            </span>
          ) : (
            body
          )}
        </div>
      </div>
      {state && (
        <ServerProblem
          gatewayId={result.gatewayId}
          // Until the file is read, a stand-in that sends sign-in and keys to the setup screen.
          upstream={upstream ?? ({ name: result.upstreamName, transport: "stdio", command: "" } as Upstream)}
          state={state}
          onEdit={(action) => onReopen(action, upstream, live.kind === "problem" ? live.problem.detail?.path : undefined)}
          onFixed={onRewatch}
          onAllowAddress={() => leaveFor("/protection")}
        />
      )}
      {reopenError && (
        <Banner tone="danger" role="alert" title="The setup screen couldn't be opened again">
          {reopenError} You can change this server on the Connections page instead.
        </Banner>
      )}
      {(result.summary.length > 0 || result.created) && (
        <ul className="flex flex-col gap-2 rounded-[18px] bg-sunken/60 p-4 text-[13.5px]">
          {result.created && (
            <li className="flex gap-2">
              <Icon name="check" size={16} className="mt-0.5 shrink-0 text-ok" /> Your toolbox is ready. Connect your AI app to it next.
            </li>
          )}
          {result.summary.map((s) => (
            <li key={s} className="flex gap-2">
              <Icon name="check" size={16} className="mt-0.5 shrink-0 text-ok" /> {s}
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end border-t border-faint pt-5">
        <Button variant="primary" icon="check" onClick={onFinish}>
          Done
        </Button>
      </div>
    </div>
  );
}
