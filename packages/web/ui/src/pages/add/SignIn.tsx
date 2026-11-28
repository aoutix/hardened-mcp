import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api";
import { Banner, Button, Field, Icon, SecretInput, Spinner, TextInput } from "../../kit";
import { More } from "../connections/shared";
import { errorText } from "../connections/words";
import { onboardingApi } from "./client";

/*
 * "Sign in with Notion": ask the console to start a sign-in, open the
 * provider's page in a new tab, and wait here until the console says it
 * finished. The provider sends the browser back to the console's own
 * /oauth/callback page in that tab, which completes it; this screen only
 * watches the flow's status.
 */

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; state: string; url: string; provider: string; blocked: boolean }
  | { kind: "done"; provider: string }
  | { kind: "failed"; text: string };

export function SignIn({
  serverUrl,
  secretName,
  name,
  signedIn,
  onSignedIn,
  startNonce
}: {
  serverUrl: string;
  /** The locked-key name the sign-in is stored under. */
  secretName: string;
  /** The service, e.g. "Notion". */
  name: string;
  signedIn: boolean;
  onSignedIn: (ok: boolean) => void;
  /** Start again when this changes (the "Sign in again" fix). */
  startNonce?: number;
}) {
  const [phase, setPhase] = useState<Phase>(signedIn ? { kind: "done", provider: name } : { kind: "idle" });
  const [needsAppId, setNeedsAppId] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const tab = useRef<Window | null>(null);

  const start = () => {
    // Open the tab now, inside the click, so the browser does not block it as
    // a pop-up; it is pointed at the provider once the console answers.
    let w: Window | null = null;
    try {
      w = window.open("about:blank", "_blank");
      if (w) w.opener = null;
    } catch {
      w = null;
    }
    tab.current = w;
    setPhase({ kind: "starting" });
    onSignedIn(false);
    onboardingApi
      .oauthStart({ serverUrl, secretName, label: name, ...(clientId.trim() ? { clientId: clientId.trim(), ...(clientSecret ? { clientSecret } : {}) } : {}) })
      .then((r) => {
        if (w && !w.closed) w.location.href = r.authorizeUrl;
        setPhase({ kind: "waiting", state: r.state, url: r.authorizeUrl, provider: r.provider || name, blocked: !w });
      })
      .catch((err) => {
        // Never leave the blank tab behind.
        const close = () => {
          try {
            if (w && !w.closed) w.close();
          } catch {
            /* already gone */
          }
        };
        close();
        setTimeout(close, 50);
        if (err instanceof ApiError && err.code === "no-dynamic-registration") {
          setNeedsAppId(true);
          setPhase({ kind: "failed", text: `${name} needs an app ID before you can sign in. Add one under Advanced below, then sign in again.` });
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          setPhase({ kind: "failed", text: `A saved key already uses the name ${secretName}. Change the name under More options, then sign in again.` });
          return;
        }
        setPhase({ kind: "failed", text: errorText(err) });
      });
  };

  useEffect(() => {
    if (startNonce) start();
  }, [startNonce]);

  // Ask every 1.5 seconds whether the other tab finished.
  useEffect(() => {
    if (phase.kind !== "waiting") return;
    let live = true;
    const id = setInterval(() => {
      onboardingApi
        .oauthFlow(phase.state)
        .then((f) => {
          if (!live) return;
          if (f.status === "done") {
            setPhase({ kind: "done", provider: phase.provider });
            onSignedIn(true);
          } else if (f.status === "failed") setPhase({ kind: "failed", text: f.problem ?? "The sign-in didn't finish." });
          else if (f.status === "expired") setPhase({ kind: "failed", text: "The sign-in took too long and was stopped. Start it again." });
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [phase.kind === "waiting" ? phase.state : null]);

  return (
    <div className="flex flex-col gap-3">
      <div role="status" aria-live="polite">
        {phase.kind === "done" ? (
          <div className="flex flex-wrap items-center gap-3 rounded-[18px] bg-ok-tint p-4">
            <Icon name="check" size={20} className="text-ok" strokeWidth={2.2} />
            <span className="min-w-0 flex-1 text-[14px] font-medium">Signed in with {phase.provider}</span>
            <Button size="sm" variant="ghost" onClick={start}>
              Sign in again
            </Button>
          </div>
        ) : phase.kind === "waiting" ? (
          <div className="flex flex-col gap-3 rounded-[18px] border border-line p-4">
            <p className="flex items-center gap-2.5 text-[14.5px] font-medium">
              <Spinner size={18} /> Waiting for you to finish signing in with {phase.provider}…
            </p>
            <p className="text-[13.5px] text-muted">
              {phase.blocked
                ? "Your browser stopped the new tab from opening. Open it with the button below."
                : `Finish in the ${phase.provider} tab that just opened. This page notices by itself when you are done.`}
            </p>
            <div className="flex flex-wrap gap-2">
              <a href={phase.url} target="_blank" rel="noreferrer noopener" className="btn btn-sm btn-secondary">
                <span>Open the sign-in page</span>
                <Icon name="external" size={16} strokeWidth={2} />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
              <Button size="sm" variant="ghost" icon="refresh" onClick={start}>
                I closed the tab — try again
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div>
              <Button variant="primary" icon="user" onClick={start} loading={phase.kind === "starting"}>
                Sign in with {name}
              </Button>
            </div>
            <p className="text-[13px] text-soft">A new tab opens where you sign in. Your password stays with {name}. The sign-in is kept in your locked keys on this computer only.</p>
          </div>
        )}
      </div>
      {phase.kind === "failed" && (
        <Banner tone="danger" role="alert" title="You're not signed in yet">
          {phase.text}
        </Banner>
      )}
      {(needsAppId || clientId) && (
        <More title="Advanced: use your own app ID" defaultOpen={needsAppId}>
          <p className="text-[13px] text-soft">
            Some services ask you to register an app first. Make one in {name}'s developer settings with the address below as its return address, then paste its ID here.
          </p>
          <code className="mono rounded-xl bg-sunken px-3 py-2 text-[12.5px] break-all">{`${location.origin}/oauth/callback`}</code>
          <Field label="App ID" technical="client_id">
            <TextInput value={clientId} onChange={setClientId} mono />
          </Field>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="signin-app-secret" className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-semibold">
              App secret <span className="font-normal text-soft">optional</span>
              <code className="mono text-[11.5px] font-normal text-soft">client_secret</code>
            </label>
            <SecretInput id="signin-app-secret" value={clientSecret} onChange={setClientSecret} placeholder="Only if the service gave you one" />
          </div>
          <div>
            <Button size="sm" variant="primary" icon="user" disabled={!clientId.trim()} onClick={start}>
              Sign in with this app ID
            </Button>
          </div>
        </More>
      )}
    </div>
  );
}
