import { useState } from "react";
import { api, ApiError, type Approval, type Grant, type RedactionMeta } from "../../api";
import { EFFECT, type Effect } from "../../copy";
import {
  Banner,
  Button,
  Checkbox,
  DurationPicker,
  EffectIcon,
  Field,
  Help,
  NumberInput,
  TextInput,
  cx,
  fmt,
  useToast
} from "../../kit";
import { useServerName } from "../../shell/PageContext";
import { ArgsList } from "./ArgsList";
import { askSentence, isUnlabelledHold, plainViolation, stripCli, toolWords, untilWords, whyHeld } from "./plain";

type DecideResult = Awaited<ReturnType<typeof api.decide>>;

/** A refusal that means "somebody else got there first", not a fault. */
const alreadyGone = (err: unknown) => err instanceof ApiError && (err.status === 409 || err.status === 404);

/**
 * One call waiting for a decision.
 *
 * Every decision here is about this one call, bound to exactly the inputs
 * shown. The two ways to make it more than that (label the tool, or remember
 * calls like it for a while) are separate, named controls, and neither can
 * reach further than the backend allows: labelling only ever writes "asks
 * you first", and remembering is offered only where `rememberAllowed` says
 * the server would build the pre-approval.
 */
export function PendingCard({
  approval: a,
  meta,
  now,
  serverId,
  tenant,
  selecting,
  selected,
  onSelect,
  locked,
  onDecided,
  onRemembered
}: {
  approval: Approval;
  meta: RedactionMeta | null;
  now: number;
  serverId: string;
  tenant: string | null;
  selecting: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
  /** A bulk decision is running; nothing on the card may start another. */
  locked: boolean;
  onDecided: () => void;
  onRemembered: (grant: Grant, tool: string) => void;
}) {
  const toast = useToast();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [remembering, setRemembering] = useState(false);
  const [ttl, setTtl] = useState<number | null>(meta?.rememberDefaults.ttlSeconds ?? 3600);
  const [maxUses, setMaxUses] = useState<number | null>(meta?.rememberDefaults.maxUses ?? 20);
  const [noLimit, setNoLimit] = useState(false);
  const [rememberError, setRememberError] = useState<string | null>(null);

  const words = toolWords(a.tool);
  const nameOf = useServerName();
  const left = a.expiresAt - now;
  const unlabelled = isUnlabelledHold(a);
  const ttlMax = meta?.grantTtlMaxSeconds;
  const disabled = locked || busy !== null;

  async function decide(
    state: "granted" | "denied",
    extra: { classify?: Effect; remember?: { ttlSeconds: number; maxUses: number | null } } = {}
  ) {
    setBusy(extra.remember ? "remember" : extra.classify ? `classify-${extra.classify}` : state);
    setRememberError(null);
    let result: DecideResult;
    try {
      result = await api.decide(serverId, a.id, state, note.trim(), tenant, extra.classify, extra.remember);
    } catch (err) {
      setBusy(null);
      if (alreadyGone(err)) {
        toast.show("warn", "This call was already answered, or it ran out of time.");
        onDecided();
      } else if (extra.remember && err instanceof ApiError && err.status === 422) {
        // The pre-approval could not be built, and the server decided nothing.
        setRememberError(stripCli(err.message));
      } else {
        toast.show("bad", stripCli((err as Error).message));
      }
      return;
    }
    setBusy(null);
    if (state === "denied") toast.show("ok", `You said no. ${words.label} will not run, and the AI is told you said no.`);
    else if (result.remembered) {
      toast.show("ok", `Approved. Similar calls won't ask until ${untilWords(result.remembered.expiresAt)}.`);
      onRemembered(result.remembered, a.tool);
    } else if (result.classifyWarning) {
      // The call was approved either way; only the label failed.
      toast.show("warn", stripCli(result.classifyWarning));
    } else if (result.classified && extra.classify) {
      toast.show("ok", `Approved, and ${words.label} is now labelled "${EFFECT[extra.classify].label}". Its calls still ask you.`);
    } else toast.show("ok", "Approved. The call can go ahead.");
    onDecided();
  }

  const rememberReady = ttl !== null && (ttlMax === undefined || ttl <= ttlMax) && (noLimit || (maxUses !== null && maxUses >= 1));

  return (
    <article
      aria-labelledby={`apr-${a.id}`}
      className={cx("card flex min-w-0 flex-col gap-5 p-5 sm:p-6", selected && "outline-2 outline-offset-2 outline-[var(--primary)]")}
    >
      <header className="flex items-start gap-3">
        {selecting && (
          <span className="pt-2.5">
            <Checkbox
              checked={selected}
              onChange={onSelect}
              disabled={disabled}
              label={<span className="sr-only">Select {words.label}</span>}
            />
          </span>
        )}
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-sunken">
          <EffectIcon effect={a.effect} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id={`apr-${a.id}`} tabIndex={-1} className="text-[18px] outline-none focus-visible:outline-2 focus-visible:outline-[var(--focus)] leading-snug font-medium tracking-[-0.015em] break-words">
            {words.label}
          </h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-soft">
            {words.server && (
              <>
                <span title={words.server}>{nameOf(words.server)}</span>
                <span aria-hidden>·</span>
              </>
            )}
            <EffectIcon effect={a.effect} withLabel />
          </p>
        </div>
      </header>

      <section aria-label="What it wants to do" className="space-y-2.5">
        <p className="text-[15px] leading-relaxed [overflow-wrap:anywhere]">{askSentence(a)}</p>
        <p className="text-[14px] text-muted">{whyHeld(a)}</p>
        {a.violations.length > 0 && (
          <ul className="space-y-1.5 rounded-2xl bg-warn-tint px-4 py-3 text-[13.5px]">
            {a.violations.map((v) => (
              <li key={v} className="flex gap-2">
                <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
                <span className="min-w-0 break-words">{plainViolation(v, a.args)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[13px] text-soft">
          {left > 0
            ? `If you don't answer by ${fmt.clock(a.expiresAt)}, it doesn't run. The AI can ask again.`
            : "This request ran out of time, so it doesn't run. The AI can ask again."}
        </p>
      </section>

      <section aria-label="The details it would send" className="space-y-2">
        <h4 className="eyebrow">The details it would send</h4>
        <ArgsList args={a.args} error={a.argsError} meta={meta} />
      </section>

      <details className="group text-[12.5px] text-soft">
        <summary className="cursor-pointer select-none font-medium text-muted">Details</summary>
        <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          <dt>Tool</dt>
          <dd>
            <code className="mono break-all">{a.tool}</code>
          </dd>
          <dt>Asked by</dt>
          <dd>
            {a.actor} <span title={fmt.dateTime(a.createdAt)}>{fmt.relativeTime(a.createdAt, now)}</span>
          </dd>
          <dt>Session</dt>
          <dd>
            <code className="mono break-all">{a.session}</code>
          </dd>
          {a.ruleId && (
            <>
              <dt>Rule</dt>
              <dd>
                <code className="mono break-all">{a.ruleId}</code>
              </dd>
            </>
          )}
          <dt>Request</dt>
          <dd>
            <code className="mono break-all">{a.id}</code>, expires {fmt.dateTime(a.expiresAt)}
          </dd>
        </dl>
      </details>

      <div className="mt-auto space-y-3 border-t border-faint pt-4">
        <Field label="Note for the activity log" optional>
          <TextInput value={note} onChange={setNote} placeholder="Why you said yes or no" disabled={disabled} />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" icon="check" onClick={() => decide("granted")} loading={busy === "granted"} disabled={disabled}>
            Approve
          </Button>
          <Button variant="secondary" icon="x" onClick={() => decide("denied")} loading={busy === "denied"} disabled={disabled}>
            Say no
          </Button>
          {a.rememberAllowed && !unlabelled && (
            <Button
              variant="ghost"
              icon={remembering ? "chevron" : "chevron-right"}
              aria-expanded={remembering}
              aria-controls={`remember-${a.id}`}
              onClick={() => setRemembering((r) => !r)}
              disabled={disabled}
            >
              Approve and don't ask again
            </Button>
          )}
        </div>

        {unlabelled && (
          <div className="space-y-2.5 rounded-2xl bg-sunken/70 p-4">
            <p className="text-[13.5px] font-semibold">Approve and remember this tool as:</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Approve and say what this tool does">
              {(["read", "write", "destructive"] as const).map((e) => (
                <Button
                  key={e}
                  size="sm"
                  variant="secondary"
                  onClick={() => decide("granted", { classify: e })}
                  loading={busy === `classify-${e}`}
                  disabled={disabled}
                  title={EFFECT[e].explain}
                >
                  {EFFECT[e].label}
                </Button>
              ))}
            </div>
            <p className="text-[12.5px] text-soft">
              This approves the call and saves what the tool does in your protection settings. Its calls still ask you; once it
              is labelled you can set a rule for it on the Tools page.
            </p>
          </div>
        )}

        {remembering && a.rememberAllowed && (
          <div id={`remember-${a.id}`} className="space-y-4 rounded-2xl bg-sunken/70 p-4">
            <p className="flex items-center gap-1.5 text-[14px] font-semibold">
              Approve and don't ask again <Help term="preApproval" />
            </p>
            <Field label="For how long">
              <DurationPicker value={ttl} onChange={setTtl} label="For how long" max={ttlMax} />
            </Field>
            <Field label="Up to how many calls">
              <div className="flex flex-wrap items-center gap-4">
                <NumberInput
                  value={noLimit ? null : maxUses}
                  onChange={setMaxUses}
                  min={1}
                  step={1}
                  unit="calls"
                  disabled={noLimit || disabled}
                  className="w-40"
                />
                <Checkbox checked={noLimit} onChange={setNoLimit} label="No limit" disabled={disabled} />
              </div>
            </Field>
            <p className="text-[13px] text-muted">
              For the time you choose, your AI can make this same request again without asking. Anything different still asks
              you, including a list with items changed, repeated or left out. You can take it back any time on the
              Pre-approvals page.
            </p>
            {rememberError && (
              <Banner tone="danger" title="Nothing was approved" role="alert">
                {rememberError}
              </Banner>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                icon="check"
                disabled={!rememberReady || disabled}
                loading={busy === "remember"}
                onClick={() => decide("granted", { remember: { ttlSeconds: ttl!, maxUses: noLimit ? null : maxUses } })}
              >
                Approve and remember
              </Button>
              <Button variant="ghost" onClick={() => setRemembering(false)} disabled={busy !== null}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}
