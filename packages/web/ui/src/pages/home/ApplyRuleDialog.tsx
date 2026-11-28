import { useCallback, useEffect, useState } from "react";
import type { PolicyRule } from "../../api";
import { Banner, Button, Checkbox, CodeBlock, ConfirmLoosen, Dialog, Icon, Skeleton, VerdictPill, useToast } from "../../kit";
import { commitPlan, needsLoosen, needsOf, planRule, type Plan } from "./applyRule";
import { isStale, plainMessage, ruleSentence, STALE } from "./words";

/**
 * Preview, confirm, write. The preview is the server's own dry run, so the
 * before and after shown are what the gateway will do, not an echo of the
 * suggestion. Each acknowledgement the write needs is its own checkbox with
 * its own consequence, and a change that lets more through gets the kit's
 * loosening confirmation on top.
 */
export function ApplyRuleDialog({
  serverId,
  tenant,
  rule,
  onClose,
  onApplied
}: {
  serverId: string;
  tenant: string | null;
  rule: PolicyRule;
  onClose: () => void;
  onApplied: () => void;
}) {
  const toast = useToast();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; stale: boolean } | null>(null);
  const [acks, setAcks] = useState({ override: false, drop: false, destructive: false });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setPlan(null);
    setLoadError(null);
    setError(null);
    setAcks({ override: false, drop: false, destructive: false });
    planRule(serverId, tenant, rule)
      .then(setPlan)
      .catch((err: Error) => setLoadError(plainMessage(err.message)));
  }, [serverId, tenant, rule]);

  useEffect(load, [load]);

  const needs = plan ? needsOf(plan) : null;
  const ready =
    plan !== null &&
    needs !== null &&
    !needs.refused &&
    (!needs.override || acks.override) &&
    (!needs.drop || acks.drop) &&
    (!needs.destructive || acks.destructive);

  async function write(loosens: boolean) {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const { warning } = await commitPlan(serverId, tenant, plan, { ...acks, loosens });
      toast.show("ok", `Rule applied for ${rule.match}.`);
      if (warning) toast.show("warn", plainMessage(warning));
      onApplied();
      onClose();
    } catch (err) {
      if (!loosens && needsLoosen(err)) {
        setConfirming(true);
      } else {
        setConfirming(false);
        setError(isStale(err) ? { text: STALE, stale: true } : { text: plainMessage((err as Error).message), stale: false });
      }
    } finally {
      setBusy(false);
    }
  }

  const s = ruleSentence(rule);

  if (confirming && plan) {
    const reasons = plan.kind === "rules" ? plan.preview.loosenReasons.map(plainMessage) : [];
    return (
      <ConfirmLoosen
        open
        title="Let these calls run without asking?"
        confirmLabel="Apply rule"
        busy={busy}
        error={error?.text}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void write(true)}
        consequences={
          reasons.length > 0
            ? reasons
            : [`Calls to ${rule.match} that today ask you first will run on their own while their inputs look like the ones seen.`]
        }
      >
        This rule lets more through than your settings do now. Calls outside what was seen still ask you or are blocked.
      </ConfirmLoosen>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!busy}
      width={600}
      title="Apply suggested rule"
      description={
        <>
          {s.lead} <span className="font-mono text-[13px] text-ink">{s.subject}</span>
          {s.rest}
        </>
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!ready}
            loading={busy}
            onClick={() => (needs?.loosens ? setConfirming(true) : void write(false))}
          >
            Apply rule
          </Button>
        </>
      }
    >
      <div className="space-y-4 pb-1 text-[14px]">
        {loadError ? (
          <Banner tone="danger" title="The rule could not be checked" actions={<Button size="sm" onClick={load}>Try again</Button>}>
            {loadError}
          </Banner>
        ) : !plan || !needs ? (
          <Skeleton lines={4} />
        ) : (
          <>
            {plan.kind === "tool" ? (
              <div className="rounded-2xl bg-sunken px-4 py-3">
                <p className="text-[12.5px] text-soft">What changes for this tool</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="text-[13px] text-muted">Now</span>
                  <VerdictPill decision={plan.preview.current.kind} />
                  <Icon name="arrow-right" size={16} className="text-soft" />
                  <span className="text-[13px] text-muted">After</span>
                  <VerdictPill decision={plan.preview.verdict.kind} />
                </div>
                {plan.preview.bounds && plan.preview.verdict.kind !== "deny" && (
                  <p className="mt-2 text-[13px] text-muted">
                    That holds while its inputs stay within the limits below. A call outside them{" "}
                    {plan.preview.bounds.onViolation === "approve" ? "asks you first" : "is blocked"}.
                  </p>
                )}
              </div>
            ) : (
              <div className="rounded-2xl bg-sunken px-4 py-3">
                <p className="text-[12.5px] text-soft">What changes</p>
                {plan.preview.changes.length === 0 ? (
                  <p className="mt-1 text-[13px] text-muted">No tool this toolbox serves changes how it is handled.</p>
                ) : (
                  <ul className="mt-2 space-y-1.5">
                    {plan.preview.changes.map((c) => (
                      <li key={c.tool} className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[12.5px]">{c.tool}</span>
                        <VerdictPill decision={c.before} />
                        <Icon name="arrow-right" size={14} className="text-soft" />
                        <VerdictPill decision={c.after} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {needs.refused && <Banner tone="info" title="This cannot be applied from here">{plainMessage(needs.refused)}</Banner>}
            {plan.kind === "tool" && plan.preview.overridden && (
              <Banner tone="warn">{plainMessage(plan.preview.overridden)}</Banner>
            )}
            {plan.kind === "tool" && plan.preview.nameContradiction && (
              <Banner tone="warn">{plainMessage(plan.preview.nameContradiction)}</Banner>
            )}
            {plan.kind === "tool" && !plan.preview.reloads && (
              <p className="text-[13px] text-muted">This toolbox reads its settings only when it starts, so the rule applies after a restart.</p>
            )}

            {!needs.refused && (needs.override || needs.drop || needs.destructive) && (
              <div className="space-y-3 rounded-2xl border border-bad/40 px-4 py-3">
                {needs.override && (
                  <Checkbox
                    checked={acks.override}
                    onChange={(v) => setAcks((a) => ({ ...a, override: v }))}
                    label={`Reverse rule ${needs.override.ruleId}`}
                    description={`Someone set this tool to "${needs.override.decision}" with the note "${needs.override.reason}". This rule overrides that.`}
                  />
                )}
                {needs.drop && (
                  <Checkbox
                    checked={acks.drop}
                    onChange={(v) => setAcks((a) => ({ ...a, drop: v }))}
                    label="Drop the input limits this tool has today"
                    description={`Rule ${needs.drop} limits this tool's inputs now. Those limits would no longer apply.`}
                  />
                )}
                {needs.destructive && (
                  <Checkbox
                    checked={acks.destructive}
                    onChange={(v) => setAcks((a) => ({ ...a, destructive: v }))}
                    label="Let a tool that deletes run without asking"
                    description="Your AI app could remove things with nobody asked first."
                  />
                )}
              </div>
            )}

            {error && (
              <Banner
                tone="danger"
                role="alert"
                actions={error.stale ? <Button size="sm" onClick={load}>Reload preview</Button> : undefined}
              >
                {error.text}
              </Banner>
            )}

            <details className="group">
              <summary className="cursor-pointer text-[13px] font-medium text-muted select-none">Show the rule as written in the settings file</summary>
              <div className="mt-2">
                <CodeBlock label="Rule as written" maxHeight={240}>
                  {(plan.kind === "tool" ? plan.preview.yaml : plan.preview.yaml) ?? ""}
                </CodeBlock>
              </div>
            </details>
          </>
        )}
      </div>
    </Dialog>
  );
}
