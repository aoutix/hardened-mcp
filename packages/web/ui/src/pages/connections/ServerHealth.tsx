import { useState } from "react";
import { api } from "../../api";
import { failuresByServer } from "../home/words";
import type { LiveResponse, SecretsResponse, UpstreamLiveState } from "../../api/onboarding";
import type { Upstream } from "../../api/runtime";
import type { FixAction } from "../../copy-onboarding";
import { Banner, Button, Dialog, SecretInput, StatusDot, fmt, useResource, useToast } from "../../kit";
import { onboardingApi } from "../add/client";
import { ProblemCard } from "../add/Problem";
import { SignIn } from "../add/SignIn";
import { Path } from "./shared";
import { LIVE_STATE, errorText, hasLiteralKeys } from "./words";

/*
 * How each connected server is doing, and the buttons that fix it. The live
 * state comes from the running gateway (polled every five seconds); when
 * nothing runs the gateway there is nothing to show, and the rows say so.
 */

/** The gateway's live state, polled; null data while nothing answers (an older console, or not running). */
export function useLive(id: string) {
  return useResource<LiveResponse | null>(() => onboardingApi.live(id).catch(() => null), [id], 5000);
}

/** Calls that failed in the last hour, by server: a server can be connected and fail every call. */
export function useRecentFailures(id: string) {
  return useResource(
    () =>
      api
        .audit(id, { outcome: "error", limit: "50", since: new Date(Date.now() - 3_600_000).toISOString() })
        .then((p) => failuresByServer(p.records))
        .catch(() => []),
    [id],
    30_000
  );
}

/** Sign-in status per locked-key name, for the "sign in again" warning. */
export function useSignIns() {
  return useResource<SecretsResponse | null>(() => onboardingApi.secrets().catch(() => null), [], 30_000);
}

export function liveOf(live: LiveResponse | null, name: string): UpstreamLiveState | null {
  return live?.upstreams.find((u) => u.name === name) ?? null;
}

/** The dot and words for one server's row. */
export function ServerDot({ live, running, state }: { live: LiveResponse | null; running: boolean; state: UpstreamLiveState | null }) {
  if (!live || !live.running || !running) return <StatusDot state="unknown" label="Starts when your AI app opens" />;
  if (!state) return <StatusDot state="connecting" label="Waiting to start" />;
  const extra = state.state === "connected" ? ` · ${fmt.plural(state.tool_count, "tool")}` : "";
  return <StatusDot state={state.state} label={`${LIVE_STATE[state.state].label}${extra}`} />;
}

/**
 * The problem under a failing server, with "Fix it" doing the fix and "Try
 * again" asking the running gateway to reconnect it now.
 */
export function ServerProblem({
  gatewayId,
  upstream,
  state,
  onEdit,
  onFixed,
  onAllowAddress
}: {
  gatewayId: string;
  upstream: Upstream;
  state: UpstreamLiveState;
  /** Open the server's form, for the fix that needs it (folder, address, a key or sign-in it can't do here). */
  onEdit: (action: FixAction) => void;
  /** Something changed; reload the live state. */
  onFixed: () => void;
  onAllowAddress: () => void;
}) {
  const toast = useToast();
  const [retrying, setRetrying] = useState(false);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [signIn, setSignIn] = useState(false);
  const retry = () => {
    setRetrying(true);
    return onboardingApi
      .retry(gatewayId, upstream.name)
      .then(() => {
        toast.show("ok", `Trying ${upstream.name} again.`);
        onFixed();
      })
      .catch((err) => toast.show("bad", errorText(err)))
      .finally(() => setRetrying(false));
  };
  const problem = state.problem ?? (state.state === "needs-sign-in" ? { code: "needs-sign-in" as const, message: "The sign-in ended." } : { code: "unknown" as const, message: "No reason was given." });
  const oauthSecret = upstream.transport === "http" ? (upstream.oauth?.secret ?? problem.detail?.secret) : undefined;
  const onFix = (action: FixAction) => {
    switch (action) {
      case "retry":
        return void retry();
      case "replace-key":
        return problem.detail?.secret ? setKeyFor(problem.detail.secret) : onEdit(action);
      case "sign-in":
        return upstream.transport === "http" && oauthSecret ? setSignIn(true) : onEdit(action);
      case "choose-folder":
      case "check-address":
        return onEdit(action);
      case "allow-address":
        return onAllowAddress();
      default:
        return; // install steps and details are shown inside the card
    }
  };
  return (
    <div className="w-full">
      <ProblemCard
        compact
        problem={problem}
        onFix={onFix}
        fixBusy={retrying}
        extra={
          <Button size="sm" icon="refresh" loading={retrying} onClick={() => void retry()}>
            Try again
          </Button>
        }
      />
      {state.next_retry_at && (
        <p className="mt-1.5 pl-1 text-[12.5px] text-soft">
          It tries again by itself {fmt.relativeTime(state.next_retry_at)}
          {state.attempts > 1 ? ` (${state.attempts} tries so far)` : ""}.
        </p>
      )}
      <ReplaceKeyDialog
        secret={keyFor}
        onClose={() => setKeyFor(null)}
        onSaved={() => {
          setKeyFor(null);
          void retry();
        }}
      />
      <Dialog open={signIn} onClose={() => setSignIn(false)} title={`Sign in to ${upstream.name} again`} width={560} footer={<Button onClick={() => setSignIn(false)}>Close</Button>}>
        {upstream.transport === "http" && oauthSecret && (
          <SignIn
            serverUrl={upstream.url}
            secretName={oauthSecret}
            name={upstream.name}
            signedIn={false}
            onSignedIn={(ok) => {
              if (!ok) return;
              setSignIn(false);
              void retry();
            }}
          />
        )}
      </Dialog>
    </div>
  );
}

/** Put a new value in a locked key, then try the server again. */
export function ReplaceKeyDialog({ secret, onClose, onSaved }: { secret: string | null; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!secret) return null;
  const save = () => {
    setBusy(true);
    setError(null);
    onboardingApi
      .replaceSecret(secret, value)
      .then(() => {
        setValue("");
        onSaved();
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };
  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!busy}
      title="Replace the key"
      description="Paste the new key. The old one is replaced in your locked keys, and the server is tried again straight away."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="key" onClick={save} loading={busy} disabled={!value.trim()}>
            Save new key
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor="replace-key-input" className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-semibold">
          New key <code className="mono text-[11.5px] font-normal text-soft">{secret}</code>
        </label>
        <SecretInput id="replace-key-input" value={value} onChange={setValue} />
        {error && (
          <p role="alert" className="text-[12.5px] font-medium text-bad">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** "Sign in again" for a server whose sign-in has ended but which is not failing (yet). */
export function signInEnded(upstream: Upstream, signIns: SecretsResponse | null): boolean {
  if (upstream.transport !== "http" || !upstream.oauth) return false;
  const s = signIns?.secrets.find((x) => x.name === upstream.oauth!.secret);
  return s?.status === "needs-sign-in";
}

/** The banner offering to move keys written out in the gateway file into the locked keys. */
export function MoveKeysBanner({ id, upstreams, digest, onMoved }: { id: string; upstreams: Upstream[]; digest: string; onMoved: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [stillIn, setStillIn] = useState<string[] | null>(null);
  const literal = upstreams.filter((u) => hasLiteralKeys(u as { env?: Record<string, unknown>; headers?: Record<string, unknown> }));
  if (stillIn)
    return stillIn.length ? (
      <Banner tone="warn" title="Old copies of the keys are still in backup files">
        <p>Your toolbox's settings file no longer holds them, but these backups made earlier still do. Delete them, or keep them private:</p>
        <ul className="mt-1 space-y-0.5">
          {stillIn.map((p) => (
            <li key={p}>
              <Path>{p}</Path>
            </li>
          ))}
        </ul>
        <Button size="sm" variant="ghost" className="mt-2" onClick={() => setStillIn(null)}>
          Got it
        </Button>
      </Banner>
    ) : null;
  if (literal.length === 0) return null;
  return (
    <Banner
      tone="warn"
      title="Keys are written out in your toolbox's settings file"
      actions={
        <Button
          size="sm"
          variant="primary"
          icon="lock"
          loading={busy}
          onClick={() => {
            setBusy(true);
            onboardingApi
              .moveSecrets(id, digest)
              .then((r) => {
                toast.show("ok", `${fmt.plural(r.moved.length, "key")} moved to your locked keys.`);
                setStillIn(r.stillIn);
                onMoved();
              })
              .catch((err) => toast.show("bad", errorText(err)))
              .finally(() => setBusy(false));
          }}
        >
          Move keys to your locked keys
        </Button>
      }
    >
      {literal.map((u) => u.name).join(", ")} {literal.length === 1 ? "has a key" : "have keys"} written out in your toolbox's settings file, where anyone who can read that file can read
      {literal.length === 1 ? " it" : " them"}. Your locked keys are a separate file only you can read.
    </Banner>
  );
}
