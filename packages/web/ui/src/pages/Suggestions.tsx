import { useMemo, useState, type ReactNode } from "react";
import { api, type PolicyRule, type ServerProtection, type Suggestions, type ToolObservation } from "../api";
import {
  Banner,
  Button,
  Card,
  CodeBlock,
  Dialog,
  EffectIcon,
  EmptyState,
  Help,
  LinkButton,
  ListRow,
  PageHeader,
  Pill,
  Segmented,
  Skeleton,
  StatCard,
  fmt,
  useResource,
  useToast
} from "../kit";
import { pageHref, replace, withQuery, type Nav } from "../router";
import { useGateway } from "../shell/PageContext";
import { commitPlan, needsOf, planRule } from "./home/applyRule";
import { ApplyRuleDialog } from "./home/ApplyRuleDialog";
import { describeBound, isStale, plainMessage, ruleSentence, ruleYaml, STALE } from "./home/words";

type Since = "24h" | "7d" | "all";
const SINCE: { value: Since; label: string; ms: number | null; phrase: string }[] = [
  { value: "24h", label: "Last 24 hours", ms: 86_400_000, phrase: "in the last 24 hours" },
  { value: "7d", label: "Last 7 days", ms: 7 * 86_400_000, phrase: "in the last 7 days" },
  { value: "all", label: "Everything", ms: null, phrase: "so far" }
];

/**
 * Suggestions: watch-only mode lets every call run and notes what the rules
 * would have done. This page turns those notes into rules a person reads and
 * applies, one at a time or, for the ones that let nothing more through, all
 * at once. Nothing here is applied without a click.
 */
export function SuggestionsPage() {
  const { serverId, tenant, nav } = useGateway();
  const q = nav.query.get("since");
  const since: Since = q === "24h" || q === "7d" ? q : "all";
  const spec = SINCE.find((s) => s.value === since)!;

  // The ISO start is fixed per choice, so a reload does not quietly slide the window.
  const sinceIso = useMemo(() => (spec.ms ? new Date(Date.now() - spec.ms).toISOString() : undefined), [spec]);
  const data = useResource(() => api.suggestions(serverId, sinceIso), [serverId, sinceIso]);
  const protection = useResource(() => api.protection(serverId, tenant), [serverId, tenant]);

  const [applying, setApplying] = useState<PolicyRule | null>(null);
  const [applied, setApplied] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState(false);

  const s = data.data;
  const p = protection.data;
  const inPlace = (rule: PolicyRule) => applied.has(rule.id) || ruleInPlace(rule, p);
  const open = s ? s.rules.filter((r) => !inPlace(r)) : [];
  const href = (path: string, extra: Record<string, string> = {}) => pageHref(nav, path, extra);

  const reload = () => {
    data.reload();
    protection.reload();
  };

  return (
    <>
      <PageHeader
        title="Suggestions"
        subtitle="Rules drawn from what your AI app did while the toolbox was in watch-only mode."
        actions={
          <>
            <Segmented
              size="sm"
              label="Calls since"
              value={since}
              onChange={(v) => replace(withQuery(nav, { since: v === "all" ? null : v }))}
              options={SINCE.map((o) => ({ value: o.value, label: o.label }))}
            />
            {s && s.rules.length > 0 && (
              <Button variant="primary" icon="check" disabled={open.length === 0} onClick={() => setBulk(true)}>
                Apply all safe suggestions
              </Button>
            )}
          </>
        }
      />

      {p?.enforcement === "enforce" && s && s.calls > 0 && (
        <div className="mb-4">
          <Banner tone="info" title="This toolbox is protecting">
            Suggestions come from calls recorded in watch-only mode. Those already recorded are shown below; new calls add nothing
            here until the toolbox is in watch-only mode again.
          </Banner>
        </div>
      )}

      {data.error && !s ? (
        <Banner tone="danger" title="The suggestions could not be loaded" actions={<Button size="sm" onClick={data.reload}>Try again</Button>}>
          {plainMessage(data.error)}
        </Banner>
      ) : !s ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Card key={i}>
              <Skeleton lines={3} height={18} />
            </Card>
          ))}
        </div>
      ) : s.calls === 0 ? (
        <Card>
          <EmptyState
            level={2}
            icon="lightbulb"
            title={`No calls recorded in watch-only mode ${spec.phrase}`}
            actions={
              <>
                <LinkButton href={href("/protection", { focus: "mode" })} variant="primary">
                  Open protection mode
                </LinkButton>
                {since !== "all" && (
                  <Button variant="secondary" onClick={() => replace(withQuery(nav, { since: null }))}>
                    Show everything
                  </Button>
                )}
              </>
            }
          >
            {p?.enforcement === "enforce"
              ? "This toolbox is protecting, so calls are not recorded for suggestions. Switch it to watch-only for a while, use your AI app as you normally would, and suggestions appear here."
              : "Suggestions appear after your AI app has been used for a while with the toolbox in watch-only mode. Use it as you normally would, then come back."}
          </EmptyState>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard title="Calls seen" value={fmt.num(s.calls)} sub={range(s)} />
            <StatCard title="Would run" value={fmt.num(s.wouldRun)} sub="without asking you" />
            <StatCard title="Would ask you" value={fmt.num(s.wouldAsk)} sub="before running" href={href("/approvals")} hrefLabel="Open waiting calls" />
            <StatCard title="Would be blocked" value={fmt.num(s.wouldRefuse)} sub="had protection been on" />
          </div>
          <p className="mt-3 flex items-center gap-1.5 text-[13px] text-soft">
            Every one of these calls ran. The numbers say what would have happened had your rules been applied.
            <Help term="watchOnly" />
          </p>

          <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
            <ObservedCard
              title="Tools nobody has labelled yet"
              empty="Every tool that was called has a label."
              intro={
                s.onUnclassified === "deny"
                  ? "Nobody has said what these do, so with protection on every call to them is blocked. Label each one once."
                  : "Nobody has said what these do, so with protection on every call to them asks you. Label each one once."
              }
              items={s.unclassified}
              nav={nav}
              trailing={(t) => (
                <LinkButton size="sm" variant="secondary" href={pageHref(nav, "/tools", { tool: t.tool })}>
                  Label tool
                </LinkButton>
              )}
            />
            <ObservedCard
              title="Calls that would be blocked"
              empty="No call would have been blocked."
              intro="A rule or setting would stop these. Change it if they should run."
              items={s.refused}
              nav={nav}
              detail={(t) => (
                <>
                  {plainMessage(t.reason)} <span className="font-mono text-[11.5px]">{t.ruleId}</span>
                </>
              )}
            />
          </div>

          <div className="mt-4">
            <ObservedCard
              title="Calls that would ask you"
              empty="No call would have waited for you."
              intro="These would wait for your approval each time. Where the calls looked alike, a rule below lets the usual ones run."
              items={s.asked}
              nav={nav}
              detail={(t) => plainMessage((t as (typeof s.asked)[number]).why)}
              trailing={(t) =>
                (t as (typeof s.asked)[number]).suggested ? (
                  <Pill tone="ok" icon="lightbulb">Rule suggested</Pill>
                ) : null
              }
            />
          </div>

          <section className="mt-8" aria-labelledby="suggested-rules">
            <header className="mb-4 flex flex-wrap items-center gap-2">
              <h2 id="suggested-rules" className="text-[22px] font-medium tracking-[-0.02em]">
                Suggested rules
              </h2>
              <Help term="rule" />
              {protection.error && !p && <Pill tone="warn">Could not check which are already applied</Pill>}
            </header>
            {s.rules.length === 0 ? (
              <Card>
                <EmptyState icon="lightbulb" title="No rules to suggest" compact>
                  A rule is suggested when a tool asked you at least three times with inputs that look alike. Tools that delete
                  things are always left to you.
                </EmptyState>
              </Card>
            ) : (
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {s.rules.map((rule) => (
                  <RuleCard
                    key={rule.id}
                    rule={rule}
                    note={s.notes[rule.id]}
                    done={inPlace(rule)}
                    canWrite={p?.policyWrite.ok ?? true}
                    onApply={() => setApplying(rule)}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {applying && (
        <ApplyRuleDialog
          serverId={serverId}
          tenant={tenant}
          rule={applying}
          onClose={() => setApplying(null)}
          onApplied={() => {
            setApplied((a) => new Set(a).add(applying.id));
            protection.reload();
          }}
        />
      )}

      {bulk && s && (
        <BulkDialog
          serverId={serverId}
          tenant={tenant}
          rules={open}
          onClose={() => setBulk(false)}
          onApplied={(id) => setApplied((a) => new Set(a).add(id))}
          onDone={reload}
        />
      )}
    </>
  );
}

function range(s: Suggestions): string {
  if (!s.from || !s.to) return "recorded in watch-only mode";
  return `${new Date(s.from).toLocaleDateString(undefined, { day: "numeric", month: "short" })} to ${new Date(s.to).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
}

/**
 * Whether the tool this suggestion is about is already decided the way it
 * proposes, by a rule written from here. Suggestions are computed from old
 * records, so an applied one keeps being proposed; this keeps it from
 * looking undone.
 */
function ruleInPlace(rule: PolicyRule, p: ServerProtection | null): boolean {
  if (!p) return false;
  const tool = p.tools.find((t) => t.name === rule.match);
  return !!tool && tool.consoleRule !== null && tool.verdict.kind === rule.decision;
}

function ObservedCard({
  title,
  intro,
  empty,
  items,
  nav,
  detail,
  trailing
}: {
  title: string;
  intro: string;
  empty: string;
  items: ToolObservation[];
  nav: Nav;
  detail?: (t: ToolObservation) => ReactNode;
  trailing?: (t: ToolObservation) => ReactNode;
}) {
  return (
    <Card title={title} actions={<Pill tone="neutral">{fmt.plural(items.length, "tool")}</Pill>}>
      {items.length === 0 ? (
        <EmptyState icon="check" title={empty} compact />
      ) : (
        <>
          <p className="-mt-2 mb-2 text-[13px] text-soft">{intro}</p>
          <div className="-my-1">
            {items.map((t) => (
              <ListRow
                key={t.tool}
                leading={
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-sunken">
                    <EffectIcon effect={t.effect} />
                  </span>
                }
                title={<span className="font-mono text-[13px]">{t.tool}</span>}
                sub={
                  <>
                    Called {fmt.plural(t.calls, "time")}
                    {detail && <> · {detail(t)}</>}
                  </>
                }
                trailing={
                  trailing?.(t) ?? (
                    <LinkButton size="sm" variant="ghost" href={pageHref(nav, "/tools", { tool: t.tool })}>
                      Open tool
                    </LinkButton>
                  )
                }
              />
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

function RuleCard({
  rule,
  note,
  done,
  canWrite,
  onApply
}: {
  rule: PolicyRule;
  note: string | undefined;
  done: boolean;
  canWrite: boolean;
  onApply: () => void;
}) {
  const s = ruleSentence(rule);
  const bounds = Object.entries(rule.args ?? {});
  return (
    <Card as="article">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[17px] leading-snug font-medium tracking-[-0.01em]">
            {s.lead} <span className="font-mono text-[15px] break-all">{s.subject}</span>
            {s.rest}
          </p>
          <p className="mt-1 font-mono text-[11.5px] text-soft">{rule.id}</p>
        </div>
        {done ? (
          <Pill tone="ok" icon="check">Applied</Pill>
        ) : (
          <Button variant="primary" size="sm" onClick={onApply} disabled={!canWrite} title={canWrite ? undefined : "The protection settings file cannot be changed from here"}>
            Apply rule
          </Button>
        )}
      </div>
      {note && <p className="mt-3 text-[13px] text-muted">Based on {note.charAt(0).toLowerCase() + note.slice(1)}</p>}
      {bounds.length > 0 && (
        <ul className="mt-3 space-y-1 rounded-2xl bg-sunken px-4 py-3 text-[13px]">
          {bounds.map(([name, b]) => (
            <li key={name} className="flex flex-wrap gap-x-2">
              <span className="font-mono text-[12px] text-ink">{name}</span>
              <span className="text-muted">{describeBound(b)}</span>
            </li>
          ))}
        </ul>
      )}
      <details className="mt-3">
        <summary className="cursor-pointer text-[13px] font-medium text-muted select-none">Show the rule as written</summary>
        <div className="mt-2">
          <CodeBlock label={`Rule ${rule.id}`} maxHeight={260} copy>
            {ruleYaml(rule)}
          </CodeBlock>
        </div>
      </details>
    </Card>
  );
}

type BulkRow = { rule: PolicyRule; state: "waiting" | "checking" | "applied" | "skipped" | "failed"; why?: string };

/**
 * Applies, in order, every open suggestion that lets nothing more through
 * and needs no confirmation. Each is previewed against the file as it is at
 * that moment, since every write before it changed the digest.
 */
function BulkDialog({
  serverId,
  tenant,
  rules,
  onClose,
  onApplied,
  onDone
}: {
  serverId: string;
  tenant: string | null;
  rules: PolicyRule[];
  onClose: () => void;
  onApplied: (id: string) => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<BulkRow[]>(() => rules.map((rule) => ({ rule, state: "waiting" })));
  const [phase, setPhase] = useState<"ready" | "running" | "done">("ready");

  async function run() {
    setPhase("running");
    const set = (i: number, row: Partial<BulkRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...row } : r)));
    let count = 0;
    for (const [i, rule] of rules.entries()) {
      set(i, { state: "checking" });
      try {
        const plan = await planRule(serverId, tenant, rule);
        const n = needsOf(plan);
        const why = n.refused
          ? plainMessage(n.refused)
          : n.loosens
            ? "Lets calls run without asking. Apply it on its own to confirm."
            : n.override || n.drop || n.destructive
              ? "Needs your confirmation. Apply it on its own."
              : null;
        if (why) {
          set(i, { state: "skipped", why });
          continue;
        }
        const { warning } = await commitPlan(serverId, tenant, plan, {});
        count++;
        onApplied(rule.id);
        set(i, { state: "applied", ...(warning ? { why: plainMessage(warning) } : {}) });
      } catch (err) {
        set(i, { state: "failed", why: isStale(err) ? STALE : plainMessage((err as Error).message) });
      }
    }
    setPhase("done");
    if (count > 0) toast.show("ok", `${fmt.plural(count, "rule")} applied.`);
    onDone();
  }

  const applied = rows.filter((r) => r.state === "applied").length;
  const skipped = rows.filter((r) => r.state === "skipped").length;
  const failed = rows.filter((r) => r.state === "failed").length;
  const at = rows.findIndex((r) => r.state === "checking");

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={phase !== "running"}
      width={600}
      title="Apply all safe suggestions"
      description={
        phase === "ready"
          ? "Only rules that let nothing more through than today are applied. Any that would let calls run without asking you are skipped, so you can look at each on its own."
          : phase === "running"
            ? `Checking ${at + 1} of ${rows.length}`
            : `${fmt.plural(applied, "rule")} applied, ${skipped} skipped${failed ? `, ${failed} failed` : ""}.`
      }
      footer={
        phase === "ready" ? (
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void run()}>
              {`Check and apply ${fmt.plural(rows.length, "rule")}`}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onClose} disabled={phase === "running"} loading={phase === "running"}>
            Close summary
          </Button>
        )
      }
    >
      <ul className="space-y-2 pb-1" aria-live="polite">
        {rows.map((r) => (
          <li key={r.rule.id} className="flex items-start gap-3 rounded-2xl bg-sunken px-3 py-2.5">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-[13px]">{r.rule.match}</span>
              {r.why && <span className="mt-0.5 block text-[12.5px] text-soft">{r.why}</span>}
            </span>
            <BulkState state={r.state} />
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

function BulkState({ state }: { state: BulkRow["state"] }) {
  if (state === "applied") return <Pill tone="ok" icon="check">Applied</Pill>;
  if (state === "skipped") return <Pill tone="warn">Skipped</Pill>;
  if (state === "failed") return <Pill tone="bad" icon="x">Not applied</Pill>;
  if (state === "checking") return <Pill tone="neutral">Checking</Pill>;
  return <Pill tone="neutral">Waiting</Pill>;
}
