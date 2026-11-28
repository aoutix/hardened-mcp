import { useEffect, useState } from "react";
import { onboardingApi, type OAuthCompleteResponse } from "../api/onboarding";
import { Banner, Icon, LinkButton, Spinner } from "../kit";
import { providerName } from "./oauth-callback-words";

/**
 * /oauth/callback -- where a sign-in provider sends the browser back.
 *
 * It reads `code`, `state`, `error` and `error_description` from the address,
 * and does nothing with them except hand them to /oauth/complete. That call
 * needs the session cookie and the CSRF header, so a hostile page linking here
 * cannot finish a sign-in for somebody. The address bar is cleared straight
 * after the call is sent, so the one-time code doesn't sit in history, and the
 * code is never put on screen.
 */

type Params = { state: string; code?: string; error?: string; error_description?: string };
type Result = { kind: "done"; res: OAuthCompleteResponse } | { kind: "failed"; problem: string };

/*
 * A state is single use on the server. React's StrictMode runs effects twice
 * in development, and a second /complete would turn a success into "this
 * sign-in has already been used". Keep one promise per state for the page's life.
 */
const inflight = new Map<string, Promise<OAuthCompleteResponse>>();

function readParams(): Params | null {
  const q = new URLSearchParams(location.search);
  const state = q.get("state");
  if (!state) return null;
  const opt = (k: string) => q.get(k) ?? undefined;
  return { state, code: opt("code"), error: opt("error"), error_description: opt("error_description") };
}

export function OAuthCallbackPage() {
  // Read once, at mount: the address is cleared right after.
  const [params] = useState(readParams);
  const [result, setResult] = useState<Result | null>(
    params ? null : { kind: "failed", problem: "This page was opened without a sign-in to finish. Start the sign-in again from the console." }
  );

  useEffect(() => {
    if (!params) {
      history.replaceState(null, "", location.pathname);
      return;
    }
    let call = inflight.get(params.state);
    if (!call) {
      call = onboardingApi.oauthComplete(params);
      inflight.set(params.state, call);
      // Only after the call has gone out: nothing sensitive stays in the address bar.
      history.replaceState(null, "", location.pathname);
    }
    let live = true;
    call.then(
      (res) => live && setResult(res.ok ? { kind: "done", res } : { kind: "failed", problem: res.problem ?? "The service didn't let you in." }),
      (err: Error) => live && setResult({ kind: "failed", problem: err.message || "The console couldn't finish the sign-in." })
    );
    return () => {
      live = false;
    };
  }, [params]);

  const provider = result?.kind === "done" ? providerName(result.res.secretName) : null;

  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas p-4 sm:p-6">
      <div className="card w-full max-w-md p-7 sm:p-8" aria-live="polite">
        {!result ? (
          <div role="status" className="flex items-center gap-3 text-[15px] text-muted">
            <Spinner size={20} />
            Finishing sign-in…
          </div>
        ) : result.kind === "done" ? (
          <>
            <span className="grid h-12 w-12 place-items-center rounded-full bg-ok-tint text-ok">
              <Icon name="check" size={24} strokeWidth={2.4} />
            </span>
            <h1 className="display mt-5 text-[28px]">{provider ? `Signed in to ${provider}` : "You're signed in"}</h1>
            <p className="mt-2 text-[15px] text-muted">You can close this tab and go back to the console.</p>
            <div className="mt-6">
              <LinkButton href="/" icon="arrow-left">
                Back to the console
              </LinkButton>
            </div>
          </>
        ) : (
          <>
            <span className="grid h-12 w-12 place-items-center rounded-full bg-bad-tint text-bad">
              <Icon name="warning" size={24} strokeWidth={2} />
            </span>
            <h1 className="display mt-5 text-[28px]">The sign-in didn't finish</h1>
            <div className="mt-4">
              <Banner tone="danger">{plainProblem(result.problem)}</Banner>
            </div>
            <p className="mt-4 text-[14px] text-soft">Go back to the console and press “Sign in” again. Nothing was saved.</p>
            <div className="mt-6">
              <LinkButton href="/" variant="primary" icon="arrow-left">
                Back to the console
              </LinkButton>
            </div>
          </>
        )}
      </div>
    </main>
  );
}

/** Provider error codes, in words. Anything else is shown as the server put it. */
function plainProblem(text: string): string {
  if (/access_denied/i.test(text)) return "Access wasn't allowed on the service's page, so hardened-mcp wasn't signed in.";
  if (/expired|unknown state|not found/i.test(text)) return "This sign-in took too long or was already used. Start it again from the console.";
  return text;
}
