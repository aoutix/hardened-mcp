import { lazy, Suspense, useEffect, useState } from "react";

import { api, ApiError } from "./api";
import { onboardingApi } from "./api/onboarding";
import { Banner, Button, ToastProvider } from "./kit";
import { OAuthCallbackPage } from "./pages/OAuthCallback";
// The guide is its own download: someone past it never fetches it (R1: the bundle neared the packaging cap).
const StartPage = lazy(() => import("./pages/start/StartPage").then((m) => ({ default: m.StartPage })));
import { normalise, shouldOpenGuide } from "./pages/start/progress";
import { replace, useNav } from "./router";
import { Shell } from "./shell/Shell";

/**
 * Session bootstrap, then the shell.
 *
 * The startup URL carries the token once. It is exchanged for an HttpOnly
 * cookie and then removed from the address bar, so it does not linger in
 * history or in a Referer. Without a token, a 401 from the server list means
 * there is no session (sessions live in memory, so a console restart ends them).
 */
export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    const token = new URLSearchParams(location.search).get("t");
    if (token) {
      api
        .session(token)
        .then(() => {
          const q = new URLSearchParams(location.search);
          q.delete("t");
          const s = q.toString();
          history.replaceState(null, "", s ? `${location.pathname}?${s}` : location.pathname);
          setAuthed(true);
        })
        .catch((err: Error) => {
          setAuthError(err.message);
          setAuthed(false);
        });
      return;
    }
    api
      .servers()
      .then(() => setAuthed(true))
      .catch((err) => {
        if (!(err instanceof ApiError && err.status === 401)) setAuthError(String(err.message));
        setAuthed(false);
      });
  }, []);

  if (authed === null) {
    return (
      <Centered>
        <p className="text-soft" role="status">
          Connecting…
        </p>
      </Centered>
    );
  }
  if (!authed) {
    return (
      <Centered>
        <div className="card w-full max-w-md p-8 text-left">
          <span className="grid h-12 w-12 place-items-center rounded-2xl bg-[#2a2623]">
            <img src="/brand/mark.svg" alt="" width={34} height={34} />
          </span>
          <h1 className="display mt-6 text-[30px]">Open hardened-mcp again to sign in</h1>
          <p className="mt-3 text-[15px] text-muted">
            This page can't sign you in by itself, so that no other website can open your console. To get back in:
          </p>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-[15px] text-muted">
            <li>Open hardened-mcp the same way you did the first time.</li>
            <li>It opens your console in a new tab, already signed in. You can close this one.</li>
          </ol>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <Button variant="primary" icon="refresh" onClick={() => location.reload()}>
              I've opened it, check again
            </Button>
          </div>
          <details className="mt-5 text-[13.5px] text-soft">
            <summary className="cursor-pointer select-none">I started it in Terminal</summary>
            <p className="mt-2">
              Type the same command again in Terminal, for example <code className="mono">npx hardened-mcp</code>. If hardened-mcp is still
              running, that works too: it opens a signed-in page for you.
            </p>
          </details>
          {authError && (
            <div className="mt-5">
              <Banner tone="danger">{authError}</Banner>
            </div>
          )}
        </div>
      </Centered>
    );
  }
  return (
    <ToastProvider>
      <Routed />
    </ToastProvider>
  );
}

/**
 * Two pages live outside the shell, full screen: the getting-started guide
 * and the page a sign-in provider sends the browser back to. Someone with no
 * gateway, or one partway through the guide, who has not put it aside is sent
 * to it from Home.
 */
function Routed() {
  const nav = useNav();
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    if (checked || nav.path !== "/") return;
    setChecked(true);
    Promise.all([api.servers(), onboardingApi.settings()])
      .then(([servers, settings]) => {
        // Back to the guide when it was started and not finished (or there is nothing set up yet),
        // unless the person chose "Go to the console". Closing the browser mid-guide is not choosing.
        if (shouldOpenGuide(normalise(settings).onboarding, servers.length)) replace("/start");
      })
      // No settings yet (an older console, or an error): stay where we are.
      .catch(() => undefined);
  }, [nav.path, checked]);

  if (nav.path === "/oauth/callback") return <OAuthCallbackPage />;
  if (nav.path === "/start")
    return (
      <Suspense fallback={null}>
        <StartPage />
      </Suspense>
    );
  return <Shell />;
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="flex min-h-dvh items-center justify-center p-6">{children}</main>;
}
