import { useState } from "react";
import {
  acceptAllToolChanges,
  acceptToolChange,
  getProcess,
  restartGateway,
  type GatewayProcess,
  type ToolChange,
  type ToolChanges
} from "../../api/runtime";
import { EFFECT } from "../../copy";
import { Banner, Button, Card, Dialog, DiffView, EmptyState, Help, Pill, Skeleton, fmt, useToast } from "../../kit";
import { errorText, plainMessage, wrapText } from "./model";

/** What changed, in words. The server names parts: "effect", "description", "input schema", "annotations". */
const PART: Record<string, string> = {
  effect: "What it does (looks, changes or deletes)",
  description: "Its description",
  "input schema": "The inputs it takes",
  annotations: "The hints its server gives about it"
};

function changeWords(c: ToolChange): string[] {
  if (!c.previousKnown) return ["Something changed, but the earlier version wasn't kept, so the toolbox can't show what."];
  if (c.changes.length === 0) return ["Its details changed."];
  return c.changes.map((p) => PART[p] ?? p);
}

/**
 * Pin review: tools whose name, description or inputs changed since someone
 * last accepted them. A changed tool can be an update, or someone slipping in
 * new behaviour, so it is shown side by side with what was accepted before.
 */
export function ChangedTools({
  serverId,
  data,
  error,
  loading,
  reload,
  onAccepted
}: {
  serverId: string;
  data: ToolChanges | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
  onAccepted: () => void;
}) {
  const toast = useToast();
  const [confirm, setConfirm] = useState<{ tool: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [restart, setRestart] = useState<GatewayProcess | "checking" | null>(null);
  const [restarting, setRestarting] = useState(false);

  async function accept(tool: string | null) {
    setBusy(true);
    try {
      const res = tool ? await acceptToolChange(serverId, tool) : await acceptAllToolChanges(serverId);
      toast.show("ok", res.accepted.length === 1 ? `Accepted the change to ${res.accepted[0]}.` : `Accepted ${res.accepted.length} changed tools.`);
      setConfirm(null);
      if (res.restartNeeded) {
        setRestart("checking");
        getProcess(serverId).then(setRestart, () => setRestart(null));
      }
      reload();
      onAccepted();
    } catch (err) {
      toast.show("bad", `Not accepted. ${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function doRestart() {
    setRestarting(true);
    try {
      const res = await restartGateway(serverId);
      toast.show("ok", "The toolbox restarted. Accepted tools are available again.");
      if (res.warning) toast.show("warn", plainMessage(res.warning));
      setRestart(null);
      reload();
      onAccepted();
    } catch (err) {
      toast.show("bad", `The toolbox didn't restart. ${errorText(err)}`);
    } finally {
      setRestarting(false);
    }
  }

  if (error && !data) {
    return (
      <Banner
        tone="danger"
        title="Changed tools couldn't be loaded"
        actions={
          <Button size="sm" icon="refresh" onClick={reload}>
            Try again
          </Button>
        }
      >
        {errorText(error)}
      </Banner>
    );
  }
  if (!data) {
    return (
      <Card>
        <Skeleton lines={5} />
      </Card>
    );
  }

  const changed = data.changed;
  return (
    <div className="space-y-5">
      {restart && (
        <Banner
          tone="warn"
          title="Restart the toolbox to bring accepted tools back"
          actions={
            restart !== "checking" &&
            restart.managed && (
              <Button variant="primary" size="sm" icon="refresh" loading={restarting} onClick={() => void doRestart()}>
                Restart toolbox
              </Button>
            )
          }
        >
          {restart === "checking"
            ? "Checking how this toolbox is running…"
            : restart.managed
              ? "Some accepted tools were held back from your AI. They come back once the toolbox restarts."
              : restart.externalHint
                ? `Some accepted tools were held back from your AI. ${plainMessage(restart.externalHint.replace(/\s+--\s+/g, ", "))}`
                : "Some accepted tools were held back from your AI. They come back the next time the AI app that runs this toolbox starts it again, so restart that app."}
        </Banner>
      )}

      {!data.live && (
        <Banner tone="warn" title="The toolbox isn't running, so changes can't be checked right now">
          The list below is what it reported last time. Changes can be accepted once it is running again.
        </Banner>
      )}

      <Card
        title={
          <span className="flex items-center gap-2">
            Changed tools <Help term="changedTools" />
          </span>
        }
        actions={
          changed.length > 1 && (
            <Button size="sm" variant="primary" icon="check" disabled={!data.live} onClick={() => setConfirm({ tool: null })}>
              Accept all
            </Button>
          )
        }
      >
        <p className="-mt-2 mb-4 text-[13.5px] text-soft">
          {data.onToolChange === "deny"
            ? "A changed tool is held back from your AI until you accept it."
            : "A changed tool keeps working, and the change is noted in the activity log until you accept it."}
        </p>
        {changed.length === 0 ? (
          <EmptyState icon="shield-check" title="No tools have changed" compact>
            Every tool matches what was accepted before. The toolbox checks again each time it starts and when a connected
            server updates its list.
          </EmptyState>
        ) : (
          <ul className="space-y-3">
            {changed.map((c) => (
              <ChangeRow key={c.tool} change={c} live={data.live} loading={loading} onAccept={() => setConfirm({ tool: c.tool })} />
            ))}
          </ul>
        )}
      </Card>

      {data.pins.length > 0 && (
        <Card padded={false}>
          <details className="group p-6">
            <summary className="flex cursor-pointer items-center justify-between gap-3 text-[17px] font-medium tracking-[-0.015em]">
              Reviewed tools
              <span className="text-[13px] font-normal text-soft">{fmt.plural(data.pins.length, "tool")}</span>
            </summary>
            <p className="mt-2 text-[13.5px] text-soft">
              The version of each tool that was last accepted. A tool is compared against this every time the toolbox sees it.
            </p>
            <ul className="mt-3 divide-y divide-faint">
              {data.pins.map((p) => (
                <li key={p.tool} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5">
                  <code className="font-mono text-[13.5px] break-all">{p.tool}</code>
                  <span className="text-[12.5px] text-soft">
                    Accepted {fmt.relativeTime(p.pinnedAt)} by {p.pinnedBy}
                    <span className="ml-2 font-mono text-[11px]">{p.digest.slice(0, 12)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </details>
        </Card>
      )}

      <Dialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm?.tool ? `Accept the change to ${confirm.tool}?` : `Accept all ${changed.length} changed tools?`}
        description="Accepting means you've looked at what changed and you're fine with it. The new version becomes the one future changes are compared against."
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(null)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" icon="check" loading={busy} onClick={() => void accept(confirm?.tool ?? null)}>
              {confirm?.tool ? "Accept change" : "Accept all"}
            </Button>
          </>
        }
      >
        <p className="text-[14px] text-muted">
          Accepting doesn't change what the tool is allowed to do. Your rules still decide that.
          {data.onToolChange === "deny" && " A tool that was held back becomes available again after the toolbox restarts."}
        </p>
      </Dialog>
    </div>
  );
}

function ChangeRow({ change: c, live, loading, onAccept }: { change: ToolChange; live: boolean; loading: boolean; onAccept: () => void }) {
  const was = c.was;
  return (
    <li className="rounded-[20px] border border-line p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <code className="font-mono text-[14.5px] font-medium break-all">{c.tool}</code>
            {c.withheld ? (
              <Pill tone="bad" icon="lock">
                Held back until reviewed
              </Pill>
            ) : (
              <Pill tone="warn" icon="refresh">
                Changed
              </Pill>
            )}
          </div>
          <p className="mt-1 text-[12.5px] text-soft">
            Noticed {fmt.relativeTime(c.detectedAt)} · last accepted {fmt.relativeTime(c.pinnedAt)} by {c.pinnedBy}
          </p>
        </div>
        <Button size="sm" variant="primary" icon="check" onClick={onAccept} disabled={!live || loading}>
          Accept change
        </Button>
      </div>
      <ul className="mt-3 space-y-1">
        {changeWords(c).map((w) => (
          <li key={w} className="flex gap-2 text-[13.5px]">
            <span className="mt-[8px] h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
            {w}
          </li>
        ))}
      </ul>
      {was && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[13px] font-semibold text-soft">See what changed</summary>
          <div className="mt-3 space-y-4">
            {was.effect !== c.now.effect && (
              <p className="text-[13.5px]">
                What it does: <strong>{EFFECT[was.effect ?? "unknown"].label}</strong> →{" "}
                <strong>{EFFECT[c.now.effect ?? "unknown"].label}</strong>
              </p>
            )}
            <div>
              <p className="mb-1.5 text-[12.5px] font-semibold text-soft">Description</p>
              <DiffView before={wrapText(was.description)} after={wrapText(c.now.description)} label={`Description of ${c.tool}, before and after`} />
            </div>
            <div>
              <p className="mb-1.5 text-[12.5px] font-semibold text-soft">Inputs</p>
              <DiffView
                before={JSON.stringify(was.inputSchema ?? {}, null, 2)}
                after={JSON.stringify(c.now.inputSchema ?? {}, null, 2)}
                label={`Inputs of ${c.tool}, before and after`}
              />
            </div>
            {JSON.stringify(was.annotations) !== JSON.stringify(c.now.annotations) && (
              <div>
                <p className="mb-1.5 text-[12.5px] font-semibold text-soft">Hints from its server</p>
                <DiffView
                  before={JSON.stringify(was.annotations ?? {}, null, 2)}
                  after={JSON.stringify(c.now.annotations ?? {}, null, 2)}
                  label={`Hints for ${c.tool}, before and after`}
                />
              </div>
            )}
          </div>
        </details>
      )}
    </li>
  );
}
