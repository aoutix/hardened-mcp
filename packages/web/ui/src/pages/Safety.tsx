import { useState } from "react";
import { api, type Finding, type ScanReport } from "../api";
import { GLOSSARY, ruleTitle, type GlossaryEntry } from "../copy";
import {
  Banner,
  Button,
  Card,
  EmptyState,
  Icon,
  LinkButton,
  PageHeader,
  Pill,
  Skeleton,
  StatCard,
  fmt,
  useResource,
  useToast,
} from "../kit";
import { pageHref, type Nav } from "../router";
import { useGateway } from "../shell/PageContext";
import { saveFile } from "./activity/model";
import {
  fixTarget,
  plainFix,
  plainGap,
  plainMessage,
  whereOf,
} from "./safety/plain";

type Severity = Finding["severity"];

const SEVERITY: Record<
  Severity,
  { title: string; explain: string; tone: "bad" | "warn" | "neutral" }
> = {
  high: {
    title: "Fix soon",
    explain: "Could let your AI app do harm or leak data.",
    tone: "bad",
  },
  medium: {
    title: "Worth fixing",
    explain: "Weakens protection, but needs something else to go wrong first.",
    tone: "warn",
  },
  low: {
    title: "Good to tidy",
    explain: "Small gaps that make the setup harder to review.",
    tone: "neutral",
  },
};

/**
 * The safety check: the scanner's rules run over this gateway's tools and
 * settings, grouped by how much each finding matters.
 *
 * What the rules could not look at is listed too, and so is a surface no
 * running gateway confirms, because a quiet check over nothing reads as a pass
 * when it is only an absence.
 */
export function SafetyPage() {
  const { serverId, server, tenant, nav } = useGateway();
  const toast = useToast();
  const scan = useResource(
    () => api.scan(serverId, tenant),
    [serverId, tenant],
  );
  const [saving, setSaving] = useState(false);
  const r = scan.data;

  const downloadSarif = async () => {
    setSaving(true);
    try {
      const sarif = await api.scanSarif(serverId, tenant);
      saveFile(
        `safety-check-${server.id}.sarif`,
        "application/sarif+json",
        JSON.stringify(sarif, null, 2),
      );
      toast.show("ok", "Report downloaded");
    } catch (e) {
      toast.show(
        "bad",
        `The report could not be made: ${(e as Error).message}`,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Safety check"
        subtitle="An automatic review of how this toolbox is set up."
        actions={
          <>
            <Button
              variant="primary"
              icon="refresh"
              onClick={scan.reload}
              loading={scan.loading && !!r}
            >
              Run check again
            </Button>
            <Button icon="download" onClick={downloadSarif} loading={saving}>
              Download report (SARIF)
            </Button>
          </>
        }
      />

      {scan.error ? (
        <Banner
          tone="danger"
          title="The safety check could not run"
          actions={
            <Button size="sm" onClick={scan.reload}>
              Try again
            </Button>
          }
        >
          {scan.error}
        </Banner>
      ) : !r ? (
        <Loading />
      ) : (
        <div className="space-y-5">
          <SurfaceNote report={r} nav={nav} />
          <Summary report={r} />
          {r.findings.length === 0 ? (
            <Card>
              <EmptyState icon="shield-check" title="No problems found">
                {r.scanned > 0
                  ? `Every check that could run over ${fmt.plural(r.scanned, "tool")} and your settings came back clean.`
                  : "Your settings came back clean. No tools were checked, because the toolbox has not reported any."}
              </EmptyState>
            </Card>
          ) : (
            (["high", "medium", "low"] as const).map((s) => (
              <SeverityGroup
                key={s}
                severity={s}
                findings={r.findings.filter((f) => f.severity === s)}
                nav={nav}
              />
            ))
          )}
          <Gaps report={r} />
        </div>
      )}
    </>
  );
}

function Loading() {
  return (
    <div className="space-y-5" aria-busy>
      <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <StatCard
            key={i}
            title={
              i === 0
                ? "Things to fix"
                : SEVERITY[(["high", "medium", "low"] as const)[i - 1]!].title
            }
            value=""
            loading
            tone={i === 0 ? "hero" : "plain"}
          />
        ))}
      </div>
      <Card>
        <Skeleton lines={4} height={16} />
      </Card>
    </div>
  );
}

/** Whether the tools checked are what a running gateway serves now. */
function SurfaceNote({ report, nav }: { report: ScanReport; nav: Nav }) {
  const s = report.surface;
  if (s.live) return null;
  const action = (
    <LinkButton size="sm" href={pageHref(nav, "/connections")}>
      Open connections
    </LinkButton>
  );
  if (s.neverPublished)
    return (
      <Banner
        tone="warn"
        title="Only your settings were checked"
        actions={action}
      >
        This toolbox has never run, so the check does not know its tools yet.
        Some checks need the toolbox running. Start it, then run the check
        again.
      </Banner>
    );
  return (
    <Banner tone="warn" title="The toolbox is not running" actions={action}>
      The tools checked are the ones it reported
      {s.publishedAt
        ? ` ${fmt.relativeTime(s.publishedAt)}`
        : " when it last ran"}
      . Some checks need the toolbox running to be sure they are still current.
    </Banner>
  );
}

function Summary({ report }: { report: ScanReport }) {
  const total = report.findings.length;
  const count = (s: Severity) =>
    report.counts[s] ?? report.findings.filter((f) => f.severity === s).length;
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-5 xl:grid-cols-4">
      <div className="col-span-2 grid sm:col-span-1">
        <StatCard
          tone="hero"
          title="Things to fix"
          value={
            total === 0 ? (
              <Icon
                name="shield-check"
                size={52}
                strokeWidth={1.6}
                label="No problems"
              />
            ) : (
              fmt.num(total)
            )
          }
          sub={
            total === 0
              ? "No problems found"
              : `Across ${fmt.plural(report.scanned, "tool")} and your settings`
          }
        />
      </div>
      {(["high", "medium", "low"] as const).map((s) => (
        <StatCard
          key={s}
          title={SEVERITY[s].title}
          value={fmt.num(count(s))}
          sub={SEVERITY[s].explain}
        />
      ))}
    </div>
  );
}

function SeverityGroup({
  severity,
  findings,
  nav,
}: {
  severity: Severity;
  findings: Finding[];
  nav: Nav;
}) {
  if (findings.length === 0) return null;
  // One card per rule: ten loose input lists are one problem with ten places, not ten problems.
  const byRule = new Map<string, Finding[]>();
  for (const f of findings)
    byRule.set(f.ruleId, [...(byRule.get(f.ruleId) ?? []), f]);
  const meta = SEVERITY[severity];
  return (
    <section aria-labelledby={`sev-${severity}`} className="space-y-4">
      <h2
        id={`sev-${severity}`}
        className="flex flex-wrap items-center gap-3 pt-2 text-[21px] font-medium tracking-[-0.02em]"
      >
        {meta.title}
        <Pill tone={meta.tone}>{fmt.plural(findings.length, "finding")}</Pill>
        <span className="text-[13.5px] font-normal tracking-normal text-soft">
          {meta.explain}
        </span>
      </h2>
      <div className="space-y-5">
        {[...byRule.entries()].map(([ruleId, group]) => (
          <RuleCard key={ruleId} ruleId={ruleId} group={group} nav={nav} />
        ))}
      </div>
    </section>
  );
}

const SHOWN = 4;

function RuleCard({
  ruleId,
  group,
  nav,
}: {
  ruleId: string;
  group: Finding[];
  nav: Nav;
}) {
  const [all, setAll] = useState(false);
  const entry = (GLOSSARY as Record<string, GlossaryEntry>)[ruleId];
  const title =
    ruleTitle(ruleId) !== ruleId ? ruleTitle(ruleId) : group[0]!.title;
  const shown = all ? group : group.slice(0, SHOWN);
  return (
    <Card as="article">
      <header className="mb-3">
        <h3 className="text-[19px] leading-tight font-medium tracking-[-0.02em]">
          {title}
        </h3>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-soft">
          <code className="mono">{ruleId}</code>
          {group.length > 1 && (
            <span>· {fmt.plural(group.length, "place")}</span>
          )}
        </p>
      </header>
      {entry && (
        <div className="mb-4">
          <p className="text-[12px] font-semibold tracking-wide text-soft uppercase">
            What it means for you
          </p>
          <p className="mt-1 text-[14px] leading-relaxed text-muted">
            {entry.explain}
          </p>
        </div>
      )}
      <ul className="grid gap-3 xl:grid-cols-2">
        {shown.map((f, i) => (
          <Instance
            key={`${f.location.path ?? ""}-${i}`}
            finding={f}
            nav={nav}
          />
        ))}
      </ul>
      {group.length > SHOWN && (
        <Button
          size="sm"
          variant="ghost"
          icon={all ? "minus" : "plus"}
          className="mt-3"
          onClick={() => setAll(!all)}
        >
          {all
            ? "Show fewer places"
            : `Show ${group.length - SHOWN} more places`}
        </Button>
      )}
    </Card>
  );
}

function Instance({ finding: f, nav }: { finding: Finding; nav: Nav }) {
  const { tool, setting } = whereOf(f);
  const target = fixTarget(f, nav);
  return (
    <li className="flex min-w-0 flex-col rounded-2xl bg-sunken/60 p-4 [overflow-wrap:anywhere]">
      <p className="text-[14px] leading-relaxed">{plainMessage(f.message)}</p>
      <div className="mt-3 rounded-xl bg-surface px-3.5 py-2.5">
        <p className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ok">
          <Icon name="tool" size={14} strokeWidth={2} />
          How to fix
        </p>
        <p className="mt-0.5 text-[13.5px] leading-relaxed">
          {plainFix(f.fix)}
        </p>
      </div>
      <div className="mt-auto flex flex-wrap items-center justify-between gap-3 pt-3">
        <p className="min-w-0 text-[12.5px] text-soft">
          <span className="font-semibold">Where: </span>
          {tool ? (
            <>
              tool <code className="mono break-all text-ink">{tool}</code>
            </>
          ) : setting ? (
            <code className="mono break-all">{setting}</code>
          ) : (
            "your protection settings"
          )}
          {tool && setting && (
            <code className="mono ml-1.5 break-all">({setting})</code>
          )}
        </p>
        {target && (
          <LinkButton size="sm" href={target.href} iconRight="arrow-right">
            {target.label}
          </LinkButton>
        )}
      </div>
    </li>
  );
}

function Gaps({ report }: { report: ScanReport }) {
  if (report.gaps.length === 0) return null;
  return (
    <Card title="What the check couldn't look at">
      <p className="mb-4 max-w-3xl text-[14px] text-muted">
        Some checks need details that tools connected through a toolbox do not
        share. Those checks stayed quiet because they had nothing to read, not
        because they passed.
      </p>
      <ul className="grid gap-3 md:grid-cols-3">
        {report.gaps.map((g) => {
          const p = plainGap(g);
          return (
            <li key={g.field} className="rounded-2xl border border-faint p-4">
              <p className="flex items-center gap-2 text-[14.5px] font-medium">
                <Icon name="eye-off" size={16} className="shrink-0 text-soft" />
                {p.title}
              </p>
              <p className="mt-1.5 text-[13.5px] leading-relaxed text-soft">
                {p.explain}
              </p>
              {p.rules.length > 0 && (
                <p className="mt-2 flex flex-wrap gap-1.5">
                  {p.rules.map((id) => (
                    <code key={id} className="mono text-[11.5px] text-soft">
                      {id}
                    </code>
                  ))}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
