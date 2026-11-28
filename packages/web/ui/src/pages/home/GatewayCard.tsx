import { useState } from "react";
import { api, type GatewayStatus, type ServerProtection, type VerifyResult } from "../../api";
import type { GatewayProcess, ToolChanges } from "../../api/runtime";
import { Button, Card, Icon, LinkButton, Skeleton, fmt, useResource, useToast, type IconName } from "../../kit";
import { intercept } from "../../router";
import { onboardingApi } from "../add/client";
import { failureSentence, healthWithFailures, looksLikeKeyRefused } from "../connections/words";
import { useRecentFailures } from "../connections/ServerHealth";
import { isStale, plainMessage, STALE } from "./words";

/**
 * The deep-green card: is the gateway on, is it protecting, can its log be
 * trusted, and did any tool change under it. Built from `status` (what the
 * running process published) plus the protection view's runtime and log
 * check, because neither alone answers all four.
 */
export function GatewayCard({
  serverId,
  tenant,
  protection,
  status,
  verify,
  changes,
  process,
  connectionsHref,
  loading,
  onChanged
}: {
  serverId: string;
  tenant: string | null;
  protection: ServerProtection | null;
  status: GatewayStatus | null;
  verify: VerifyResult | null;
  changes: ToolChanges | null;
  process: GatewayProcess | null;
  connectionsHref: string;
  loading: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; stale: boolean } | null>(null);
  // How each server is doing, from the running gateway. An older console has no such route: no line then.
  const live = useResource(() => onboardingApi.live(serverId).catch(() => null), [serverId], 10_000);
  // Calls that failed in the last hour: a server can be "connected" and fail every call.
  const failed = useRecentFailures(serverId);

  if (loading && !protection && !status) {
    return (
      <Card tone="hero" title="Toolbox status">
        <div className="space-y-3 opacity-60">
          <Skeleton height={34} width="60%" />
          <Skeleton lines={3} />
        </div>
      </Card>
    );
  }

  const running = status?.running ?? protection?.runtime.running ?? false;
  const enforcement = protection?.enforcement ?? status?.enforcement ?? "enforce";
  const watchOnly = enforcement === "observe";
  // The full chain check when it loaded; the protection view's cheaper one otherwise.
  const logOk = verify ? verify.ok : protection ? protection.audit.verify.ok : null;
  const logOff = protection ? !protection.audit.enabled : false;
  const changed = changes ? changes.changed.length : null;
  const startedAt = status?.startedAt ?? protection?.runtime.startedAt ?? null;
  const write = protection?.policyWrite;
  // The console can start a gateway it is not already watching an app run.
  const canStart = !running && process !== null && !process.externallyRunning;

  async function startProtecting() {
    if (!write) return;
    setBusy(true);
    setError(null);
    try {
      // Tightening: from "everything runs" to "rules apply", so no acknowledgement is asked for.
      const result = await api.setPolicySetting(serverId, "enforcement", "enforce", write.digest, undefined, tenant);
      toast.show("ok", "The toolbox is protecting now. Blocked calls stop, and some calls wait for you.");
      if (result.warning) toast.show("warn", plainMessage(result.warning));
      onChanged();
    } catch (err) {
      setError(isStale(err) ? { text: STALE, stale: true } : { text: plainMessage((err as Error).message), stale: false });
    } finally {
      setBusy(false);
    }
  }

  const facts: { icon: IconName; text: string }[] = [];
  if (running && startedAt) facts.push({ icon: "clock", text: `On since ${fmt.relativeTime(startedAt)}` });
  if (status?.lastCall)
    facts.push({ icon: "activity", text: `Last call ${fmt.relativeTime(status.lastCall.ts)}, to ${status.lastCall.tool}` });
  if (status && status.upstreams.length > 0)
    facts.push({ icon: "server", text: `${fmt.plural(status.upstreams.length, "server")} connected` });
  if (running && status?.policyCurrent === false)
    facts.push({ icon: "warning", text: "Has not picked up your latest settings yet" });
  if (status && status.activeGrants > 0) facts.push({ icon: "key", text: `${fmt.plural(status.activeGrants, "pre-approval")} active` });

  const summary = [
    watchOnly ? "Watch-only" : "Protecting",
    logOff ? "log off" : logOk === null ? null : logOk ? "log intact" : "log damaged",
    changed === null ? null : changed === 0 ? "no changed tools" : `${fmt.plural(changed, "changed tool")}`
  ].filter(Boolean);

  // Green says "all good"; a toolbox nothing is running gets the plain card.
  const soft = running ? "text-on-hero-soft" : "text-soft";

  return (
    <Card tone={running ? "hero" : "plain"} title="Toolbox status">
      <p className="display text-[34px] leading-tight">{running ? "Running" : "Not running"}</p>
      <p className={`mt-1 text-[13px] ${soft}`}>{summary.join(" · ")}</p>
      <Health
        onHero={running}
        live={live.data}
        failures={failed.data ?? []}
        href={`${connectionsHref}${connectionsHref.includes("?") ? "&" : "?"}manage=${encodeURIComponent(serverId)}&tab=servers`}
      />

      {watchOnly && (
        <p className={`mt-3 text-[13px] leading-snug ${soft}`}>
          Every call runs right now. The log notes what would have been blocked or held.
        </p>
      )}
      {!running && (
        <p className={`mt-3 text-[13px] leading-snug ${soft}`}>
          {process?.externallyRunning
            ? "Your AI app starts this toolbox. Open the app to bring it back."
            : status?.lastCall
              ? // It has run (the log says so), so "hasn't used it yet" would contradict the line below (UT2).
                "Your AI app isn't running the toolbox right now. It starts again by itself when the app opens it."
              : "Your AI app hasn't used the toolbox yet. Quit your AI app completely and open it again, and the toolbox starts by itself."}
        </p>
      )}

      {facts.length > 0 && (
        <ul className="mt-4 space-y-1.5 text-[13px]">
          {facts.map((f) => (
            <li key={f.text} className="flex items-center gap-2">
              <Icon name={f.icon} size={15} className={`shrink-0 ${soft}`} />
              <span className="min-w-0 break-words">{f.text}</span>
            </li>
          ))}
        </ul>
      )}

      {error && (
        <div role="alert" className="mt-4 rounded-2xl bg-black/20 px-3 py-2.5 text-[13px]">
          {error.text}
          {error.stale && (
            <button type="button" onClick={onChanged} className="ml-2 font-semibold underline underline-offset-2">
              Reload status
            </button>
          )}
        </div>
      )}

      {(watchOnly || canStart) && (
        <div className="mt-5 flex flex-wrap gap-2">
          {watchOnly && (
            <Button
              variant={running ? "on-hero" : "secondary"}
              icon="shield-check"
              loading={busy}
              disabled={!write?.ok}
              title={write?.ok ? undefined : (write?.why ?? undefined)}
              onClick={() => void startProtecting()}
            >
              Start protecting
            </Button>
          )}
          {canStart && (
            <LinkButton variant={running ? "on-hero" : "secondary"} icon="plug" href={connectionsHref}>
              Open connections
            </LinkButton>
          )}
        </div>
      )}
      {watchOnly && write && !write.ok && write.why && (
        <p className={`mt-2 text-[12px] ${soft}`}>{plainMessage(write.why)}</p>
      )}
    </Card>
  );
}

/** One line: "3 of 4 servers working — Fix GitHub", or a server whose calls keep failing. */
function Health({
  live,
  failures,
  href,
  onHero
}: {
  onHero: boolean;
  live: Awaited<ReturnType<typeof onboardingApi.live>> | null;
  failures: NonNullable<ReturnType<typeof useRecentFailures>["data"]>;
  href: string;
}) {
  const h = healthWithFailures(live?.upstreams ?? [], live?.running ?? false, failures) ?? (failures[0] ? healthWithFailures([], false, failures) : null);
  if (!h) return null;
  const failing = h.failing;
  const soft = onHero ? "text-on-hero-soft" : "text-soft";
  // A key the service turned down is fixed by replacing the key, so the link says so and opens that server.
  const fixLabel = failing?.error && looksLikeKeyRefused(failing.error) ? `Replace the key for ${h.fix}` : `Fix ${h.fix}`;
  // That link opens "Replace the key" for the server straight away (UT2 NEW-3).
  const fixHref = fixLabel.startsWith("Replace the key") && failing ? `${href}&key=${encodeURIComponent(failing.server)}` : href;
  return (
    <div role="status" className="mt-3 min-w-0 text-[13.5px]">
      <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
          <span
            aria-hidden
            className="mr-2 inline-block h-2.5 w-2.5 shrink-0 rounded-full align-[-1px]"
            style={{ background: h.tone === "ok" ? "var(--mark-allow)" : h.tone === "bad" ? "var(--mark-deny)" : "var(--mark-approve)" }}
          />
          {h.text}
        </span>
        {h.fix && (
          <>
            <span aria-hidden className={soft}>—</span>
            <a href={fixHref} onClick={intercept} className="font-semibold underline underline-offset-2">
              {fixLabel}
            </a>
          </>
        )}
      </p>
      {failing?.error && (
        <div className={`mt-1 text-[12.5px] ${soft}`}>
          <p>{failureSentence(failing.server, failing.error)}</p>
          <details className="mt-0.5">
            <summary className="cursor-pointer select-none">Technical details</summary>
            <p className="mono mt-1 text-[11.5px] [overflow-wrap:anywhere]">{plainMessage(failing.error).slice(0, 400)}</p>
          </details>
        </div>
      )}
    </div>
  );
}
