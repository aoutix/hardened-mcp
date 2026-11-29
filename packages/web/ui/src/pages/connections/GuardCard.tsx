import { useState } from "react";
import type { ServerSummary } from "../../api";
import { connectApi } from "../../api/connect";
import { Banner, Button, Card, Pill, useResource, useToast } from "../../kit";
import { errorText } from "./words";

/**
 * "Guard every Claude Code tool with hmcp": one switch for the Claude Code
 * hook, for all projects. The toolbox on screen (or the first one) is the one
 * whose rules check the calls; its "Waiting for you" is where held calls wait.
 */
export function GuardCard({ servers, serverId }: { servers: ServerSummary[]; serverId: string | null }) {
  const toast = useToast();
  const state = useResource(() => connectApi.guard(), [], 30_000);
  const [busy, setBusy] = useState(false);
  const usable = servers.filter((s) => s.ok);
  const target = usable.find((s) => s.id === serverId) ?? usable[0];
  if (!target) return null;
  const on = state.data?.installed === true;
  const via = on ? usable.find((s) => s.id === state.data?.serverId) : undefined;

  const change = (install: boolean) => {
    setBusy(true);
    connectApi
      .setGuard(install, target.id)
      .then((r) => {
        toast.show("ok", `${install ? "Turned on" : "Turned off"}. ${r.restartHint}`);
        if (r.warning) toast.show("warn", r.warning);
        state.reload();
      })
      .catch((err) => toast.show("bad", errorText(err)))
      .finally(() => setBusy(false));
  };

  return (
    <Card title="Guard every Claude Code tool with hmcp">
      <div className="flex flex-col gap-3">
        <p className="text-[14px] text-muted">
          Every tool Claude Code uses — connectors, plugins, the terminal and file edits — is checked by your toolbox
          first. Restart Claude Code after turning this on.
        </p>
        <p className="text-[12.5px] text-soft">
          Reading web pages counts as looking, so it runs without asking. A web address can carry information out, and
          the guard does not stop that unless a rule names <code className="mono">claude-code__WebFetch</code>.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={on ? (state.data?.changedByHand ? "warn" : "ok") : "neutral"} icon="shield">
            {on
              ? `On, checked by ${via?.label ?? "a toolbox"}${state.data?.changedByHand ? " (changed by hand)" : ""}`
              : "Off"}
          </Pill>
          <span className="text-[12.5px] text-soft">All projects</span>
        </div>
        {state.error && <Banner tone="warn">{state.error}</Banner>}
        <div>
          <Button size="sm" variant={on ? "ghost" : "primary"} loading={busy} onClick={() => change(!on)}>
            {on ? "Turn off" : `Turn on, checked by ${target.label}`}
          </Button>
        </div>
      </div>
    </Card>
  );
}
