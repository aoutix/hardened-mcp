import { useState } from "react";
import { api, ApiError, type Grant } from "../api";
import {
  Banner,
  Button,
  Card,
  Dialog,
  EffectIcon,
  EmptyState,
  PageHeader,
  Pill,
  Segmented,
  Skeleton,
  StatCard,
  Table,
  fmt,
  useResource,
  useToast,
  type Column
} from "../kit";
import { useGateway } from "../shell/PageContext";
import { GrantDrawer } from "./approvals/GrantDrawer";
import { limitsInWords, stripCli, toolWords, untilWords, useNow } from "./approvals/plain";

type Filter = "active" | "all";

const STATE: Record<string, { label: string; tone: "ok" | "warn" | "bad" | "neutral" }> = {
  active: { label: "Active", tone: "ok" },
  expired: { label: "Expired", tone: "neutral" },
  exhausted: { label: "Used up", tone: "neutral" },
  revoked: { label: "Revoked", tone: "bad" }
};

/**
 * Pre-approvals (standing grants): a kind of call allowed to skip the
 * question for a while.
 *
 * A pre-approval is only consulted for a call the rules already routed to a
 * person, so it can spare that person a question but never let through
 * something the rules block. Every one expires; most also cap their uses.
 */
export function PreApprovalsPage() {
  const { serverId, tenant, nav, reload: reloadShell } = useGateway();
  const toast = useToast();
  const now = useNow(30_000);
  // `?grant=` comes from "Open pre-approval" on the Waiting page, `?id=` from
  // an activity log entry. One that has ended is only in the full list.
  const focus = nav.query.get("grant") ?? nav.query.get("id");
  const [filter, setFilter] = useState<Filter>(nav.query.get("id") ? "all" : "active");
  const grants = useResource(() => api.grants(serverId, tenant, { state: filter }), [serverId, tenant, filter], 15_000);
  const tools = useResource(() => api.tools(serverId, tenant), [serverId, tenant]);
  const meta = useResource(() => api.redaction(), []);

  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<Grant | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);


  const rows = grants.data ?? [];
  const active = rows.filter((g) => g.state === "active" && g.expiresAt > now);
  const usesSoFar = active.reduce((n, g) => n + g.uses, 0);
  const soonest = active.reduce<number | null>((m, g) => (m === null || g.expiresAt < m ? g.expiresAt : m), null);

  async function revoke() {
    if (!revoking) return;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      const result = await api.revokeGrant(serverId, revoking.id, tenant);
      // Revoking is kept even when the log entry fails; the server says so.
      if (result.warning) toast.show("warn", `Revoked, but ${stripCli(result.warning).replace(/^The grant was revoked but /i, "")}`);
      else toast.show("ok", "Pre-approval revoked. Calls it covered will ask you again.");
      setRevoking(null);
      grants.reload();
      reloadShell();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        toast.show("warn", "This pre-approval had already ended.");
        setRevoking(null);
        grants.reload();
      } else setRevokeError(stripCli((err as Error).message));
    } finally {
      setRevokeBusy(false);
    }
  }

  const columns: Column<Grant>[] = [
    {
      key: "tools",
      header: "Which tools",
      width: "w-[15rem]",
      cell: (g) => {
        const pattern = /[*?{]/.test(g.toolMatch);
        return (
          <span className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 shrink-0">
              <EffectIcon effect={g.effect} />
            </span>
            <span className="min-w-0">
              <span className="block font-medium">{pattern ? "Tools matching a pattern" : toolWords(g.toolMatch).label}</span>
              <code className="mono block text-[12px] break-all text-soft">{g.toolMatch}</code>
              {g.effect && <span className="block text-[12px] text-soft">Only tools that: {EFFECT_LABEL[g.effect] ?? g.effect}</span>}
            </span>
          </span>
        );
      }
    },
    {
      key: "limits",
      header: "Limits",
      cell: (g) => {
        const words = limitsInWords(g.constraints);
        if (g.olderVersion && words.length === 0) return <span className="text-soft">Only a call with no inputs at all</span>;
        return words.length === 0 ? (
          <span className="text-soft">No input limits</span>
        ) : (
          <ul className="space-y-0.5 text-[13px]">
            {words.map(([arg, w]) => (
              <li key={arg}>
                <code className="mono text-[12px]">{arg}</code> {w}
              </li>
            ))}
          </ul>
        );
      }
    },
    { key: "uses", header: "Uses", cell: (g) => <Uses grant={g} /> },
    {
      key: "expires",
      header: "Expires",
      cell: (g) => (
        <span className="block">
          <span className="block">{g.state === "active" ? fmt.relativeTime(g.expiresAt, now) : g.state === "expired" ? "Ended" : "–"}</span>
          <span className="block text-[12px] text-soft">{fmt.dateTime(g.expiresAt)}</span>
        </span>
      )
    },
    {
      key: "reason",
      header: "Reason",
      cell: (g) => (
        <span className="block max-w-[18rem] min-w-0">
          <span className="block break-words">{g.reason}</span>
          <span className="block text-[12px] text-soft">
            Added by {g.createdBy} {fmt.relativeTime(Math.min(g.createdAt, now), now)}
            {g.revokedBy && `. Revoked by ${g.revokedBy}`}
          </span>
        </span>
      )
    },
    {
      key: "state",
      header: "State",
      cell: (g) => {
        const s = STATE[g.state] ?? { label: g.state, tone: "neutral" as const };
        // Made by an older version, which wrote it for any inputs; it now covers only what it names (R3 round 3).
        if (g.olderVersion && g.state === "active")
          return (
            <span className="block max-w-[12rem]">
              <Pill tone="warn">Needs approving again</Pill>
              <span className="mt-1 block text-[12px] text-soft">Made by an older version. Approve the next call with "don't ask again" to remember it.</span>
            </span>
          );
        return <Pill tone={s.tone}>{s.label}</Pill>;
      }
    },
    {
      key: "act",
      header: "Action",
      align: "right",
      cell: (g) =>
        g.state === "active" ? (
          <Button size="sm" variant="secondary" onClick={() => (setRevokeError(null), setRevoking(g))}>
            Revoke
          </Button>
        ) : (
          <span className="text-soft">–</span>
        )
    }
  ];

  return (
    <>
      <PageHeader
        title="Pre-approvals"
        subtitle="Let a kind of call run without asking you, until a time or a number of uses runs out. A pre-approval can never allow something your rules block."
        actions={
          <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
            Add pre-approval
          </Button>
        }
      />

      <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
        <StatCard tone="hero" title="Active now" value={active.length} loading={grants.data === null && !grants.error} sub={active.length ? "Each one ends by itself" : "Every held call asks you"} />
        <StatCard
          title="Calls let through"
          value={usesSoFar}
          loading={grants.data === null && !grants.error}
          sub="By the active pre-approvals so far"
        />
        <StatCard
          title="Ends soonest"
          value={soonest === null ? "None" : fmt.relativeTime(soonest, now)}
          loading={grants.data === null && !grants.error}
          sub={soonest === null ? "Nothing is active" : `At ${untilWords(soonest)}`}
        />
      </div>

      <Card
        className="mt-6"
        title="Your pre-approvals"
        actions={
          <Segmented<Filter>
            label="Show"
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "active", label: "Active" },
              { value: "all", label: "All" }
            ]}
          />
        }
      >
        {grants.error && (
          <div className="mb-4">
            <Banner
              tone="danger"
              title="Could not load pre-approvals"
              actions={
                <Button size="sm" icon="refresh" onClick={grants.reload}>
                  Try again
                </Button>
              }
            >
              {stripCli(grants.error)}
            </Banner>
          </div>
        )}
        {grants.data === null ? (
          !grants.error && <Skeleton lines={4} height={20} />
        ) : (
          <Table
            caption="Pre-approvals"
            columns={columns}
            rows={rows}
            rowKey={(g) => g.id}
            selectedKey={focus}
            empty={
              <EmptyState
                icon="key"
                title={filter === "active" ? "No active pre-approvals" : "No pre-approvals yet"}
                actions={
                  <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
                    Add pre-approval
                  </Button>
                }
              >
                Without one, every call your rules hold waits for you on the Waiting for you page. You can also add one while
                approving a call there.
              </EmptyState>
            }
          />
        )}
      </Card>

      <GrantDrawer
        open={adding}
        onClose={() => setAdding(false)}
        serverId={serverId}
        tenant={tenant}
        tools={tools.data}
        ttlMax={meta.data?.grantTtlMaxSeconds}
        onCreated={(g) => {
          setAdding(false);
          toast.show("ok", `Pre-approval saved. It ends ${fmt.relativeTime(g.expiresAt)}.`);
          grants.reload();
          reloadShell();
        }}
      />

      <Dialog
        open={revoking !== null}
        onClose={() => !revokeBusy && setRevoking(null)}
        dismissable={!revokeBusy}
        tone="danger"
        title="Revoke this pre-approval?"
        description="Calls it covered will ask you again from now on. This cannot be undone, but you can add a new one."
        footer={
          <>
            <Button variant="secondary" onClick={() => setRevoking(null)} disabled={revokeBusy}>
              Keep it
            </Button>
            <Button variant="danger" loading={revokeBusy} onClick={revoke}>
              Revoke pre-approval
            </Button>
          </>
        }
      >
        {revoking && (
          <div className="space-y-2 text-[14px]">
            <p>
              <code className="mono">{revoking.toolMatch}</code>, {revoking.uses} of{" "}
              {revoking.maxUses === null ? "unlimited" : revoking.maxUses} uses, ends {fmt.relativeTime(revoking.expiresAt)}.
            </p>
            <p className="text-soft">{revoking.reason}</p>
            {revokeError && (
              <p role="alert" className="font-medium text-bad">
                {revokeError}
              </p>
            )}
          </div>
        )}
      </Dialog>
    </>
  );
}

const EFFECT_LABEL: Record<string, string> = { read: "look only", write: "make changes", destructive: "delete" };

function Uses({ grant: g }: { grant: Grant }) {
  if (g.maxUses === null) {
    return (
      <span className="block">
        <span className="tnum block">{fmt.plural(g.uses, "use")}</span>
        <span className="block text-[12px] text-soft">no limit</span>
      </span>
    );
  }
  const pct = Math.min(100, Math.round((g.uses / Math.max(1, g.maxUses)) * 100));
  return (
    <span className="block w-28">
      <span className="tnum block text-[13.5px]">
        {g.uses} of {g.maxUses} used
      </span>
      <span
        className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-sunken"
        role="meter"
        aria-label="Uses"
        aria-valuemin={0}
        aria-valuemax={g.maxUses}
        aria-valuenow={g.uses}
      >
        <span className={`block h-full rounded-full ${pct >= 100 ? "bg-soft" : "bg-primary"}`} style={{ width: `${pct}%` }} />
      </span>
    </span>
  );
}
