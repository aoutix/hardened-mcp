import { useState } from "react";
import { ApiError } from "../../api";
import { getProcess, restartGateway, startGateway, stopGateway, type GatewayProcess } from "../../api/runtime";
import { Banner, Button, ConfirmLoosen, Dialog, Field, Icon, LogView, NumberInput, Pill, Segmented, Skeleton, TagInput, Toggle, fmt, useResource, useToast } from "../../kit";
import { usePage } from "../../shell/PageContext";
import { CopyButton, More, Path, SubHead } from "./shared";
import { errorText, loosensOf } from "./words";

/** The gateway process, polled every 3 seconds while a view that shows it is open. */
export function useProcess(id: string) {
  return useResource(() => getProcess(id), [id], 3000);
}

/** Plain state of a gateway process, for a pill. */
export function processState(p: GatewayProcess | null): { label: string; tone: "ok" | "warn" | "bad" | "neutral" } {
  if (!p) return { label: "Checking", tone: "neutral" };
  if (p.externallyRunning) return { label: "Run by an AI app", tone: "ok" };
  if (p.state === "running") return { label: "Running here", tone: "ok" };
  if (p.state === "starting") return { label: "Starting", tone: "warn" };
  if (p.state === "exited") return { label: p.exitCode === 0 ? "Stopped" : "Stopped with an error", tone: p.exitCode === 0 ? "neutral" : "bad" };
  return { label: "Not running", tone: "neutral" };
}

/** The token a start created, shown once. */
export function TokenDialog({ token, url, onClose }: { token: string | null; url: string | null; onClose: () => void }) {
  return (
    <Dialog
      open={!!token}
      onClose={onClose}
      dismissable={false}
      title="Copy the password now"
      description="Copy this now; it won't be shown again. Your AI app needs it to connect."
      width={560}
      footer={
        <Button variant="primary" onClick={onClose}>
          I've copied it
        </Button>
      }
    >
      {token && (
        <div className="flex flex-col gap-4 text-[14px]">
          <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-sunken p-3">
            <code className="mono min-w-0 flex-1 text-[13px] break-all">{token}</code>
            <CopyButton text={token} label="Copy password" />
          </div>
          <p className="text-muted">
            In your AI app's server settings, add a header named <code className="mono">Authorization</code> with the value{" "}
            <code className="mono">Bearer</code>, a space, then this password.
            {url && (
              <>
                {" "}
                The server's address is <Path>{url}</Path>
              </>
            )}
          </p>
        </div>
      )}
    </Dialog>
  );
}

/** Start, stop and watch the gateway, for the settings view's "Run" tab. */
export function ProcessControl({ id, label }: { id: string; label: string }) {
  const proc = useProcess(id);
  const { reload } = usePage();
  const toast = useToast();
  const [busy, setBusy] = useState<"start" | "stop" | "restart" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<{ token: string; url: string | null } | null>(null);
  const [port, setPort] = useState<number | null>(null);
  const [host, setHost] = useState<"127.0.0.1" | "localhost" | "::1">("127.0.0.1");
  const [allowHosts, setAllowHosts] = useState<string[]>([]);
  const [allowOrigins, setAllowOrigins] = useState<string[]>([]);
  const [requireToken, setRequireToken] = useState(true);
  /** What the server said a start opens up, while it waits for a confirmation. */
  const [loosens, setLoosens] = useState<string[] | null>(null);

  const act = (kind: "start" | "stop" | "restart", acknowledged = false) => {
    setBusy(kind);
    setError(null);
    const call =
      kind === "start"
        ? startGateway(id, {
            ...(port !== null ? { port } : {}),
            host,
            ...(allowHosts.length ? { allowHosts } : {}),
            ...(allowOrigins.length ? { allowOrigins } : {}),
            requireToken,
            ...(acknowledged ? { acknowledged: { loosens: true as const } } : {})
          }).then((r) => r.token && setToken({ token: r.token, url: r.http?.url ?? null }))
        : kind === "stop"
          ? stopGateway(id)
          : restartGateway(id);
    call
      .then(() => {
        toast.show("ok", kind === "start" ? `${label} started.` : kind === "stop" ? `${label} stopped.` : `${label} restarted.`);
        proc.reload();
        reload();
      })
      .catch((err) => {
        if (kind === "start" && !acknowledged && err instanceof ApiError && err.needsLoosenAck) setLoosens(loosensOf(err));
        else setError(errorText(err));
      })
      .finally(() => setBusy(null));
  };

  if (proc.error && !proc.data)
    return (
      <Banner tone="danger" title="Whether your toolbox is running could not be read" actions={<Button size="sm" icon="refresh" onClick={proc.reload}>Try again</Button>}>
        {errorText(proc.error)}
      </Banner>
    );
  const p = proc.data;
  if (!p) return <Skeleton lines={4} />;
  const state = processState(p);
  const live = p.state === "running" || p.state === "starting";

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <span className="grid h-11 w-11 place-items-center rounded-full bg-sunken text-muted">
          <Icon name="power" size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-[16px] font-semibold">
            {label} <Pill tone={state.tone}>{state.label}</Pill>
          </p>
          <p className="text-[13px] text-soft">
            {p.externallyRunning
              ? "Started by an AI app on this computer."
              : live && p.startedAt
                ? `Started ${fmt.relativeTime(p.startedAt)} by this console.`
                : p.state === "exited"
                  ? `It stopped${p.exitCode !== null ? ` with exit code ${p.exitCode}` : p.signal ? ` (${p.signal})` : ""}.`
                  : "Nothing is running it at the moment."}
          </p>
        </div>
        {live && p.managed && (
          <div className="flex flex-wrap gap-2">
            <Button icon="refresh" onClick={() => act("restart")} loading={busy === "restart"} disabled={!!busy}>
              Restart toolbox
            </Button>
            <Button variant="danger" icon="stop" onClick={() => act("stop")} loading={busy === "stop"} disabled={!!busy}>
              Stop toolbox
            </Button>
          </div>
        )}
      </div>

      {error && (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      )}

      {p.externallyRunning ? (
        <Banner tone="info" title="An AI app runs this toolbox">
          The app starts the toolbox itself when it opens and stops it when it closes, so it can't be started or stopped here. To restart the toolbox, for
          example after changing its settings, quit and reopen the app.
        </Banner>
      ) : live && p.http ? (
        <section className="flex flex-col gap-3">
          <SubHead sub="Add this as a server in your AI app's settings. The app then reaches every tool through your toolbox.">Web address</SubHead>
          {p.http.url && (
            <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-sunken p-3">
              <code className="mono min-w-0 flex-1 text-[13px] break-all">{p.http.url}</code>
              <CopyButton text={p.http.url} label="Copy address" />
            </div>
          )}
          <p className="text-[13px] text-soft">
            {p.http.tokenRequired
              ? "A password is required. It was shown once when the toolbox started; restarting keeps the same one."
              : "No password is required, so any program on this computer can reach it."}
          </p>
        </section>
      ) : (
        <section className="flex flex-col gap-5">
          <SubHead sub="Runs your toolbox from this console, so AI apps on this computer can reach it at a web address.">Start toolbox</SubHead>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label="Port" optional help="Leave empty to use 7878.">
              <NumberInput value={port} onChange={setPort} min={1} max={65535} />
            </Field>
            <Field label="Address" help="This computer only. Your toolbox is never reachable from other computers.">
              <Segmented
                label="Address"
                size="sm"
                value={host}
                onChange={setHost}
                options={[
                  { value: "127.0.0.1", label: "127.0.0.1" },
                  { value: "localhost", label: "localhost" },
                  { value: "::1", label: "::1" }
                ]}
              />
            </Field>
          </div>
          <Toggle
            checked={requireToken}
            onChange={setRequireToken}
            label="Require a password"
            description="Your AI app must send it to connect, so other programs on this computer can't use your toolbox's tools."
          />
          <More title="More options">
            <Field label="Other names this computer is reached by" optional help="Only if your app uses a name other than the address above.">
              <TagInput value={allowHosts} onChange={setAllowHosts} placeholder="my-machine.local" />
            </Field>
            <Field label="Web pages allowed to call it" optional help="Only for an AI app that runs in a browser. Scheme, host and port, such as http://localhost:3000.">
              <TagInput value={allowOrigins} onChange={setAllowOrigins} placeholder="http://localhost:3000" />
            </Field>
          </More>
          <div>
            <Button variant="primary" icon="play" onClick={() => act("start")} loading={busy === "start"}>
              Start toolbox
            </Button>
          </div>
        </section>
      )}

      {(p.managed || p.log.length > 0) && (
        <section>
          <SubHead>What it has written</SubHead>
          <LogView lines={p.log} height={260} label={`${label} output`} empty="Nothing yet." />
        </section>
      )}
      <TokenDialog token={token?.token ?? null} url={token?.url ?? null} onClose={() => setToken(null)} />
      <ConfirmLoosen
        open={!!loosens}
        title="Start a toolbox more can reach?"
        onCancel={() => setLoosens(null)}
        confirmLabel="Start toolbox anyway"
        busy={busy === "start"}
        consequences={loosens ?? []}
        onConfirm={() => {
          setLoosens(null);
          act("start", true);
        }}
      >
        Besides AI apps on this computer, your toolbox will also answer the callers listed below.
      </ConfirmLoosen>
    </div>
  );
}
