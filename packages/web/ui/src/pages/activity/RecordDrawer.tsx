import type { ReactNode } from "react";
import type { AuditRecord, RedactionMeta } from "../../api";
import { decisionLabel, effectLabel, outcomeLabel, OUTCOME, type Tone } from "../../copy";
import { Button, CodeBlock, Drawer, EffectIcon, Help, Icon, Pill, VerdictPill, fmt, useToast } from "../../kit";
import { intercept, pageHref, withQuery, type Nav } from "../../router";
import { useServerName, useToolboxName } from "../../shell/PageContext";
import { appAsReported, callVerb, copyText, decidedByRecord, eventOf, refusedByYou, watchOnlyNote } from "./model";

/**
 * Everything one log entry says, labelled.
 *
 * The chain section shows this entry's fingerprint beside the one it commits
 * to, because that pair is the whole tamper check: an edited entry no longer
 * matches its fingerprint, and a removed one leaves the next entry pointing at
 * something that is not there.
 */
export function RecordDrawer({
  record,
  onClose,
  nav,
  redaction
}: {
  record: AuditRecord | null;
  onClose: () => void;
  nav: Nav;
  redaction: RedactionMeta | null;
}) {
  const toast = useToast();
  const nameOf = useServerName();
  const toolboxOf = useToolboxName();
  if (!record) return null;
  const r = record;
  const event = eventOf(r, nameOf, toolboxOf);
  // A call to a tool the toolbox doesn't have: nothing to run, not a block by protection (UT5 round 4).
  const noSuchTool = r.rule_id === "gateway.unknown-tool";
  const note = noSuchTool ? null : watchOnlyNote(r);
  const outcomeTone = (OUTCOME as Record<string, { tone: Tone }>)[r.outcome]?.tone ?? "neutral";

  const copyLink = async () => {
    const ok = await copyText(`${location.origin}${withQuery(nav, { seq: String(r.seq) })}`);
    toast.show(ok ? "ok" : "bad", ok ? "Link to this entry copied" : "The browser did not allow copying");
  };

  return (
    <Drawer
      open
      onClose={onClose}
      title={event ? event.title : <>{callVerb(r)} <span className="mono text-[17px]">{r.tool}</span></>}
      subtitle={`Entry ${fmt.num(r.seq)} · ${fmt.dateTime(r.ts)}`}
      width={620}
      footer={
        <Button icon="copy" onClick={copyLink}>
          Copy link to entry
        </Button>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center gap-2">
          {noSuchTool ? <Pill tone="warn">No such tool: your AI app asked for a tool this toolbox doesn't have</Pill> : <VerdictPill decision={r.decision} />}
          {!noSuchTool && outcomeLabel(r.outcome) !== decisionLabel(r.decision) && <Pill tone={outcomeTone}>{refusedByYou(r) ? "You said no" : outcomeLabel(r.outcome)}</Pill>}
          {r.grant_id && <Pill icon="key">Released by a pre-approval</Pill>}
        </div>
        {note && (
          <p className="flex gap-2 rounded-2xl bg-warn-tint px-4 py-3 text-[14px] text-ink">
            <Icon name="eye" size={18} className="mt-0.5 shrink-0 text-warn" />
            <span>
              {note}. <Help term="watchOnly" />
            </span>
          </p>
        )}

        <Section title="What happened">
          <Row label="Tool">
            <span className="mono text-[13px] break-all">{r.tool}</span>
          </Row>
          <Row label="What the tool does">
            {r.effect ? <EffectIcon effect={r.effect} withLabel /> : <Muted>{effectLabel(null)}</Muted>}
          </Row>
          <Row label="Decided by">
            {decidedByRecord(r)} <Tech>{r.rule_id}</Tech>
          </Row>
          <Row label="Reason">{r.reason || <Muted>None recorded</Muted>}</Row>
          {/* null means the toolbox did not time this call, which is not "0 ms". */}
          <Row label="Took">{r.duration_ms === null ? <Muted>Not timed</Muted> : fmt.ms(r.duration_ms)}</Row>
          {r.error && (
            <Row label="Error">
              <span className="text-bad">{r.error}</span>
            </Row>
          )}
        </Section>

        <Section title="Who asked">
          <Row label="Asked by">
            <span className="break-all">{r.actor}</span>
          </Row>
          {appAsReported(r.client) && (
            <Row label="App (as it reports itself)">
              {/* Clipped: the text is the app's own, and must stay inside its row. */}
              <span className="block overflow-hidden break-all">{appAsReported(r.client)}</span>
              <span className="mt-0.5 block text-[12.5px] text-soft">
                The name the app gave when it connected. Any app can give any name, so it is not checked.
              </span>
            </Row>
          )}
          <Row label="Session">
            <Tech>{r.session}</Tech>
          </Row>
          <Row label="Written by">
            <Tech>{r.component}</Tech>
          </Row>
          {r.tenant !== null && (
            <Row label={<>Customer <Help term="customer" /></>}>{r.tenant === "" ? <Muted>None</Muted> : r.tenant}</Row>
          )}
        </Section>

        {r.upstream && (
          <Section title="Request to the connected server">
            <Row label="Request">
              <span className="mono text-[12.5px] break-all">
                {r.upstream.method ?? "?"} {r.upstream.host ?? ""}
                {r.upstream.path ?? ""}
              </span>
            </Row>
            <Row label="Answer">{r.upstream.status === null ? <Muted>No status</Muted> : <span className="tnum">{r.upstream.status}</span>}</Row>
            {r.upstream.bytes !== null && <Row label="Size">{fmt.bytes(r.upstream.bytes)}</Row>}
          </Section>
        )}

        {(r.approval_id || r.grant_id) && (
          <Section title="Linked">
            {r.approval_id && (
              <Row label="Approval request">
                <LinkTo href={pageHref(nav, "/approvals", { id: r.approval_id })}>{r.approval_id}</LinkTo>
              </Row>
            )}
            {r.grant_id && (
              <Row label={<>Pre-approval <Help term="preApproval" /></>}>
                <LinkTo href={pageHref(nav, "/pre-approvals", { id: r.grant_id })}>{r.grant_id}</LinkTo>
              </Row>
            )}
          </Section>
        )}

        <section>
          <h3 className="mb-2 flex items-center gap-2 text-[15px] font-semibold">
            Inputs, as recorded <Help term="redaction" />
          </h3>
          {r.args_redacted === null ? (
            <p className="text-[14px] text-soft">This toolbox does not record call inputs.</p>
          ) : (
            <CodeBlock label="Inputs as recorded" maxHeight={260}>
              {JSON.stringify(r.args_redacted, null, 2)}
            </CodeBlock>
          )}
          {redaction && r.args_redacted !== null && (
            <details className="mt-3 rounded-2xl border border-faint px-4 py-3 text-[13px]">
              <summary className="cursor-pointer font-semibold">What the hidden-value markers mean</summary>
              <ul className="mt-2 space-y-1.5">
                {redaction.markers.map((m) => (
                  <li key={m.marker} className="flex flex-wrap gap-x-3">
                    <Tech>{m.marker}</Tech>
                    <span className="text-muted">{capitalise(m.meaning)}.</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-soft">
                Inputs are hidden by their name as well as their content, so a harmless value can still be hidden. The
                original values were never written down, so they cannot be recovered from the log.
              </p>
            </details>
          )}
        </section>

        <section>
          <h3 className="mb-2 flex items-center gap-2 text-[15px] font-semibold">
            Tamper check <Help term="hashChain" />
          </h3>
          <ol className="space-y-2 text-[13px]">
            <ChainLink label="Fingerprint of the entry before" value={r.prev_hash} />
            <li aria-hidden className="pl-4 text-soft">
              <Icon name="chevron" size={16} />
            </li>
            <ChainLink label="Fingerprint of this entry" value={r.hash} strong />
          </ol>
          <p className="mt-2 text-[13px] text-soft">
            This entry's fingerprint covers its contents and the one before it, so editing or removing any earlier
            entry breaks every fingerprint after it.
          </p>
          <p className="mt-3 text-[12.5px] text-soft">
            Fingerprint of the inputs: <Tech>{r.args_hash}</Tech>
          </p>
        </section>
      </div>
    </Drawer>
  );
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-[15px] font-semibold">{title}</h3>
      <dl className="divide-y divide-faint rounded-2xl border border-faint px-4">{children}</dl>
    </section>
  );
}

function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 sm:grid-cols-[160px_1fr] sm:gap-4">
      <dt className="flex items-center gap-1.5 text-[13px] text-soft">{label}</dt>
      <dd className="min-w-0 text-[14px]">{children}</dd>
    </div>
  );
}

const Tech = ({ children }: { children: ReactNode }) => (
  <code className="mono text-[12px] break-all text-soft">{children}</code>
);
const Muted = ({ children }: { children: ReactNode }) => <span className="text-soft">{children}</span>;

function LinkTo({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} onClick={intercept} className="mono text-[12.5px] break-all text-ok underline underline-offset-2">
      {children}
    </a>
  );
}

function ChainLink({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <li className={strong ? "rounded-2xl bg-sunken px-4 py-3" : "rounded-2xl border border-faint px-4 py-3"}>
      <span className="block text-[12.5px] text-soft">{label}</span>
      <code className="mono mt-1 block text-[12px] break-all text-ink">{value}</code>
    </li>
  );
}
