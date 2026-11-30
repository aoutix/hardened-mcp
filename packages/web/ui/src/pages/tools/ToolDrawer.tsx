import { useEffect, useState, type ReactNode } from "react";
import { api, type ClearPreview, type ServerProtection, type ToolProtection } from "../../api";
import { EFFECT, OUTCOME, ruleTitle, type Outcome } from "../../copy";
import { pageHref, type Nav } from "../../router";
import { useServerName } from "../../shell/PageContext";
import {
  Banner,
  Button,
  CodeBlock,
  Dialog,
  DiffView,
  Drawer,
  EffectIcon,
  Field,
  Help,
  LinkButton,
  Pill,
  Skeleton,
  TextInput,
  Toggle,
  VerdictPill,
  fmt,
  useResource,
  useToast
} from "../../kit";
import type { ExposureControl } from "./exposure";
import {
  EFFECT_SOURCE,
  STALE_TEXT,
  UNKNOWN_ARGS_TEXT,
  effectOf,
  errorText,
  isStale,
  limitLines,
  plainMessage,
  plainReason,
  verdictSentence,
  wrapText
} from "./model";

/**
 * One tool, in seven plain sections, opened from the list or from `?tool=`.
 *
 * The drawer fetches the tool on its own (the list does not carry the input
 * schema or recent activity), and refetches whenever the page says something
 * changed, so a switch flipped in the list and a rule saved in the dialog both
 * show here without closing it.
 */
export function ToolDrawer({
  name,
  serverId,
  tenant,
  protection,
  listTool,
  version,
  nav,
  exposure,
  ruleBlocked,
  onClose,
  onEditRule,
  onPosture,
  onChanged
}: {
  name: string | null;
  serverId: string;
  tenant: string | null;
  protection: ServerProtection | null;
  /** The row from the list, shown while the drawer's own fetch is in flight. */
  listTool: ToolProtection | null;
  version: number;
  nav: Nav;
  exposure: ExposureControl;
  /** Why rules can't be written here, or null when they can. */
  ruleBlocked: string | null;
  onClose: () => void;
  onEditRule: (tool: ToolProtection) => void;
  onPosture: () => void;
  onChanged: () => void;
}) {
  const nameOf = useServerName();
  const { data, error, loading, reload } = useResource(
    () => (name ? api.tool(serverId, name, tenant) : Promise.resolve(null)),
    [serverId, name, tenant, version]
  );
  // A fetched tool for a different name (the drawer moved on) is never shown.
  const fetched = data && data.name === name ? data : null;
  const tool = fetched ?? listTool;

  return (
    <Drawer
      open={name !== null}
      onClose={onClose}
      width={620}
      title={<span className="font-mono text-[18px] break-all">{name}</span>}
      subtitle={
        tool ? (
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            <EffectIcon effect={effectOf(tool)} withLabel />
            <span aria-hidden>·</span>
            <span>
              on <span className="font-medium text-muted" title={tool.upstream}>{nameOf(tool.upstream)}</span>
            </span>
            <Help term="connectedServer" />
          </span>
        ) : undefined
      }
    >
      {error && !tool ? (
        <Banner
          tone="danger"
          title="This tool couldn't be loaded"
          actions={
            <Button size="sm" icon="refresh" onClick={reload}>
              Try again
            </Button>
          }
        >
          {errorText(error)}
        </Banner>
      ) : !tool ? (
        <div className="space-y-6">
          <Skeleton height={20} lines={3} />
          <Skeleton height={40} />
          <Skeleton lines={4} />
        </div>
      ) : (
        <div className="space-y-8">
          <WhatItDoes tool={tool} />
          <Allowed
            tool={tool}
            protection={protection}
            serverId={serverId}
            tenant={tenant}
            ruleBlocked={ruleBlocked}
            onEditRule={() => onEditRule(tool)}
            onPosture={onPosture}
            onChanged={onChanged}
          />
          <Limits tool={tool} />
          <Inputs tool={tool} loading={loading && !fetched} />
          <PreApprovals tool={tool} nav={nav} />
          <Activity tool={fetched} loading={loading && !fetched} nav={nav} />
          <TurnOff key={tool.name} tool={tool} exposure={exposure} perCustomer={!!protection?.tenant} />
        </div>
      )}
    </Drawer>
  );
}

function Section({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-[16px] font-semibold tracking-[-0.01em]">{title}</h3>
        {aside}
      </header>
      {children}
    </section>
  );
}

/* 1 ------------------------------------------------------------------------ */

function WhatItDoes({ tool }: { tool: ToolProtection }) {
  const server = useServerName()(tool.upstream);
  const rewritten = tool.rawDescription !== tool.description;
  const found = tool.injection ?? [];
  // A finding with the text left as the server sent it, and the tool not hidden, was accepted after review.
  const accepted = found.length > 0 && !tool.hiddenByPolicy && !rewritten;
  return (
    // The server wrote this for the AI ("use this when…"), so it is headed as the server's words, not as ours,
    // unless the toolbox changed it; then it is what the AI is told, and the server's own words are below.
    <Section title={rewritten ? "What your AI is told about it" : `What ${server} says about it`}>
      <p className="text-[14.5px] whitespace-pre-wrap text-ink">
        {tool.description || <span className="text-soft italic">The connected server gave no description.</span>}
      </p>
      <p className="mt-1.5 text-[12.5px] text-soft">This is the description your AI sees.</p>

      {found.length > 0 && (
        <div className="mt-4">
          <Banner
            tone={accepted ? "info" : "danger"}
            title={
              tool.hiddenByPolicy
                ? "Hidden instructions found, so the tool is hidden"
                : accepted
                  ? "Hidden instructions found, and accepted after review"
                  : "Hidden instructions found and removed"
            }
          >
            The connected server's description contained text aimed at your AI rather than at you, such as telling it to
            ignore its rules.{" "}
            {tool.hiddenByPolicy
              ? "The toolbox keeps this tool away from your AI entirely."
              : accepted
                ? "Someone reviewed it and chose to pass the text through unchanged. It doesn't change what the tool may do."
                : "The toolbox changed the description before your AI saw it."}
            <span className="mt-1.5 block font-mono text-[11.5px] text-soft">
              {found.map((id) => (ruleTitle(id) !== id ? `${id} (${ruleTitle(id)})` : id)).join(", ")}
            </span>
          </Banner>
        </div>
      )}

      {rewritten && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[13px] font-semibold text-soft">{`What ${server} originally said`}</summary>
          <p className="mt-2 mb-2 text-[12.5px] text-soft">
            What the connected server sent (removed lines) and what your AI sees instead (added lines).
          </p>
          <DiffView before={wrapText(tool.rawDescription)} after={wrapText(tool.description)} label="Original and shown description" />
        </details>
      )}
    </Section>
  );
}

/* 2 ------------------------------------------------------------------------ */

function Allowed({
  tool,
  protection,
  serverId,
  tenant,
  ruleBlocked,
  onEditRule,
  onPosture,
  onChanged
}: {
  tool: ToolProtection;
  protection: ServerProtection | null;
  serverId: string;
  tenant: string | null;
  ruleBlocked: string | null;
  onEditRule: () => void;
  onPosture: () => void;
  onChanged: () => void;
}) {
  const [undo, setUndo] = useState(false);
  const unlabelled = tool.effect === null && !tool.reclassifiedTo;
  const decision = tool.exposure.disabled ? "deny" : tool.verdict.kind;

  return (
    <Section title="What it's allowed to do">
      <div className="rounded-[20px] bg-sunken/70 p-5">
        <div className="flex items-start gap-3">
          <VerdictPill decision={decision} label={tool.exposure.disabled ? "Turned off" : undefined} />
        </div>
        <p className="display mt-3 text-[22px] leading-snug">{verdictSentence(tool)}</p>
        {protection?.enforcement === "observe" && tool.verdict.kind !== "allow" && !tool.exposure.disabled && (
          <p className="mt-1 text-[13.5px] text-muted">
            That starts once protection is on. Your toolbox is only watching now, so for the moment it runs.
          </p>
        )}
        {!tool.exposure.disabled && (
          <dl className="mt-4 space-y-2 text-[13.5px]">
            <Row label="Why">
              {plainReason(tool.verdict, protection?.defaults.mode ?? null)}
              <code className="mt-0.5 block font-mono text-[11.5px] break-all text-soft">{tool.verdict.ruleId}</code>
            </Row>
            <Row label="Labelled as">
              {EFFECT[effectOf(tool) ?? "unknown"].label}.{" "}
              <span className="text-soft">{EFFECT_SOURCE[tool.effectSource] ?? tool.effectSource}</span>
              {tool.reclassifiedTo && tool.effect && (
                <span className="block text-[12.5px] text-soft">
                  The connected server calls it “{EFFECT[tool.effect as "read"]?.label ?? tool.effect}”; a rule changed that.
                </span>
              )}
            </Row>
            {tool.consoleRule && (
              <Row label="Set by">
                You, from this console. Use “Undo my change” to remove it.
              </Row>
            )}
          </dl>
        )}
        <div className="mt-5 flex flex-wrap gap-2">
          <Button variant="primary" icon="sliders" onClick={onEditRule} disabled={ruleBlocked !== null}>
            Change what it may do
          </Button>
          {tool.consoleRule && (
            <Button icon="refresh" onClick={() => setUndo(true)} disabled={ruleBlocked !== null}>
              Undo my change
            </Button>
          )}
          {unlabelled && (
            <Button variant="ghost" onClick={onPosture}>
              Change the setting for unlabelled tools
            </Button>
          )}
        </div>
        {ruleBlocked && <p className="mt-2 text-[12.5px] text-soft">{ruleBlocked}</p>}
      </div>

      <div className="mt-3 space-y-3">
        {protection?.runtime.policyApplied === false && (
          <Banner tone="warn" title="The running toolbox hasn't picked up the latest settings">
            What's shown here is the settings file. The toolbox still uses the version it read when it started{" "}
            {protection.runtime.startedAt ? fmt.relativeTime(protection.runtime.startedAt) : "earlier"}. Restart it to
            apply the newer one.
          </Banner>
        )}
        {tool.boundsDrift && (
          <Banner tone="info" title="These limits no longer match the rule they were copied from">
            When this rule was saved it copied the limits from{" "}
            <code className="font-mono text-[12px]">{tool.boundsDrift.ruleId}</code>. That rule has changed since:
            <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
              {tool.boundsDrift.differences.map((d) => (
                <li key={d}>{plainMessage(d)}</li>
              ))}
            </ul>
            <span className="mt-1.5 block">
              This tool still follows its own copy. Change what it may do to take the newer limits, or leave it if these
              are the ones you want.
            </span>
          </Banner>
        )}
      </div>

      {undo && (
        <UndoDialog
          serverId={serverId}
          tenant={tenant}
          tool={tool}
          protection={protection}
          onClose={() => setUndo(false)}
          onDone={() => {
            setUndo(false);
            onChanged();
          }}
        />
      )}
    </Section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-[110px_1fr]">
      <dt className="font-semibold text-soft">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </div>
  );
}

/**
 * Removing the console's rule can land somewhere a person would not guess:
 * back on a rule that was hidden behind it, or, if it was the only thing that
 * labelled the tool, back to blocked. So the dialog says where it lands first.
 */
function UndoDialog({
  serverId,
  tenant,
  tool,
  protection,
  onClose,
  onDone
}: {
  serverId: string;
  tenant: string | null;
  tool: ToolProtection;
  protection: ServerProtection | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [peek, setPeek] = useState<ClearPreview | null>(null);
  const [error, setError] = useState<{ text: string; stale: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let live = true;
    setPeek(null);
    api.clearPreview(serverId, tool.name, tenant).then(
      (p) => live && setPeek(p),
      (err) => live && setError({ text: errorText(err), stale: false })
    );
    return () => {
      live = false;
    };
  }, [serverId, tool.name, tenant, nonce]);

  async function confirm() {
    if (!peek) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.clearToolRule(serverId, tool.name, peek.expectedDigest, tenant);
      toast.show("ok", `Your change to ${tool.name} is undone. The toolbox applies it within about a second.`);
      if (res.warning) toast.show("warn", plainMessage(res.warning));
      onDone();
    } catch (err) {
      setError({ text: isStale(err) ? STALE_TEXT : errorText(err), stale: isStale(err) });
    } finally {
      setBusy(false);
    }
  }

  const lands = peek?.verdict.kind === "allow" ? "run freely" : peek?.verdict.kind === "approve" ? "ask you first" : "be blocked";

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Undo your change to ${tool.name}?`}
      description="This removes the rule you saved here. The tool goes back to whatever your other settings say."
      footer={
        <>
          {error?.stale && (
            <Button
              variant="ghost"
              icon="refresh"
              className="mr-auto"
              onClick={() => {
                setError(null);
                setNonce((n) => n + 1);
              }}
            >
              Reload
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Keep my change
          </Button>
          <Button variant="primary" onClick={() => void confirm()} disabled={!peek} loading={busy}>
            Undo change
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[14px]">
        {!peek && !error && <Skeleton lines={3} />}
        {peek && (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-[13px] text-soft">Afterwards it will</span>
              <VerdictPill decision={peek.verdict.kind} />
            </div>
            <p className="text-muted">
              Every call to <code className="font-mono text-ink">{tool.name}</code> will {lands}
              {peek.verdict.ruleId.startsWith("defaults.") ? ", by your default settings" : ""}.
              {peek.bounds ? ` Limits: ${limitLines(peek.bounds).join("; ")}.` : ""}
            </p>
            {peek.becomesUnclassified && (
              <Banner tone="warn" title="Nothing else says what this tool does">
                Your change was the only label on this tool. Without it, it is treated as not labelled again.
              </Banner>
            )}
            {protection?.tenant && (
              <p className="text-[12.5px] text-soft">This affects every customer of this toolbox.</p>
            )}
            <details>
              <summary className="cursor-pointer text-[13px] font-semibold text-soft">Show the rule being removed</summary>
              <div className="mt-2">
                <CodeBlock label="The rule being removed">{peek.yaml}</CodeBlock>
              </div>
            </details>
          </>
        )}
        {error && (
          <p role="alert" className="text-[13.5px] font-medium text-bad">
            {error.text}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/* 3 ------------------------------------------------------------------------ */

function Limits({ tool }: { tool: ToolProtection }) {
  const b = tool.bounds;
  return (
    <Section
      title={
        <>
          Limits on its inputs <Help term="limits" />
        </>
      }
    >
      {!b ? (
        <p className="text-[14px] text-soft">No limits. Every input is passed on as your AI sends it.</p>
      ) : (
        <div className="space-y-2.5">
          <ul className="space-y-1.5">
            {b.paths.map((p, i) => (
              <li key={p} className="flex gap-2.5 text-[14px]">
                <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--soft)]" aria-hidden />
                <span>
                  <code className="font-mono text-[13px] font-medium">{p}</code>{" "}
                  {limitLines(b)[i]!.slice(p.length + 1)}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-[13px] text-soft">
            A call that breaks a limit {b.onViolation === "approve" ? "asks you first" : "is blocked"}.{" "}
            {UNKNOWN_ARGS_TEXT[b.unknownArgs]}
          </p>
          {/* Names only: the rule reads as covering the whole tool, and these it doesn't. */}
          {tool.unboundedInputs.length > 0 && (
            <p className="text-[13px] text-ink">
              {/* Complete only when the schema names every input the tool takes. */}
              {tool.unboundedOpen ? "Inputs with no limits include: " : "These inputs have no limits: "}
              {tool.unboundedInputs.map((name, i) => (
                <span key={name}>
                  {i > 0 && ", "}
                  <code className="font-mono text-[12.5px]">{name}</code>
                </span>
              ))}
              {tool.unboundedOpen && " and any other input the tool accepts"}. Set “Anything else the tool is sent” to block or ask
              to cover them.
            </p>
          )}
          <p className="font-mono text-[11.5px] text-soft">{b.ruleId}</p>
        </div>
      )}
    </Section>
  );
}

/* 4 ------------------------------------------------------------------------ */

function Inputs({ tool, loading }: { tool: ToolProtection; loading: boolean }) {
  return (
    <Section title="Inputs">
      {tool.args.length === 0 ? (
        <p className="text-[14px] text-soft">This tool takes no inputs.</p>
      ) : (
        <ul className="divide-y divide-faint rounded-[18px] border border-line">
          {tool.args.map((a) => (
            <li key={a.name} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <code className="font-mono text-[13.5px] font-medium break-all">{a.name}</code>
                <span className="text-[12.5px] text-soft">
                  {a.type ?? "any type"}
                  {a.format ? `, ${a.format}` : ""} · {a.required ? "required" : "optional"}
                </span>
                {a.constrainedByRule && (
                  <Pill tone="neutral" icon="sliders" className="py-0 text-[11.5px]">
                    Limited
                  </Pill>
                )}
              </div>
              {a.description && <p className="mt-1 text-[13px] text-muted">{a.description}</p>}
              {a.enumValues && (
                <p className="mt-1 text-[12.5px] text-soft">
                  Accepts: <span className="font-mono">{a.enumValues.join(", ")}</span>
                </p>
              )}
              {a.defaultValue !== null && (
                <p className={a.defaultIsUrl ? "mt-1 text-[12.5px] text-warn" : "mt-1 text-[12.5px] text-soft"}>
                  If left out: <span className="font-mono break-all">{a.defaultValue}</span>
                  {a.defaultIsUrl && " (a web address the connected server contacts on its own; your network limits don't cover it)"}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {tool.schemaClosed === false && (
        <p className="mt-2 text-[13px] text-warn">
          The connected server accepts inputs beyond the ones listed here, and passes them on as given.
        </p>
      )}
      <details className="mt-3">
        <summary className="cursor-pointer text-[13px] font-semibold text-soft">Show the full input definition</summary>
        <div className="mt-2">
          {loading ? (
            <Skeleton lines={4} />
          ) : (
            <CodeBlock copy label="Input definition">
              {JSON.stringify(tool.inputSchema ?? {}, null, 2)}
            </CodeBlock>
          )}
        </div>
      </details>
    </Section>
  );
}

/* 5 ------------------------------------------------------------------------ */

function PreApprovals({ tool, nav }: { tool: ToolProtection; nav: Nav }) {
  return (
    <Section
      title={
        <>
          Pre-approvals that cover it <Help term="preApproval" />
        </>
      }
      aside={
        <LinkButton href={pageHref(nav, "/pre-approvals")} size="sm" variant="ghost" iconRight="arrow-right">
          Open pre-approvals
        </LinkButton>
      }
    >
      {tool.standingGrants.length === 0 ? (
        <p className="text-[14px] text-soft">None. When this tool asks first, you decide each call.</p>
      ) : (
        <ul className="space-y-2">
          {tool.standingGrants.map((g) => (
            <li key={g.grantId} className="rounded-[18px] border border-line px-4 py-3 text-[13.5px]">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={g.covers ? "ok" : "neutral"} icon={g.covers ? "check" : "x"}>
                  {g.covers ? "Covers this tool" : "Doesn't apply"}
                </Pill>
                <span className="text-soft">
                  {g.uses} of {g.maxUses ?? "unlimited"} uses · ends {fmt.relativeTime(g.expiresAt)}
                </span>
              </div>
              {g.reason && <p className="mt-1.5 text-ink">{g.reason}</p>}
              {!g.covers && <p className="mt-1 text-soft">{plainMessage(g.why)}</p>}
              {g.covers && g.heldBounds.length > 0 && (
                <p className="mt-1 text-soft">
                  A call that breaks the limit on <span className="font-mono">{g.heldBounds.join(", ")}</span> still asks
                  you, because this pre-approval doesn't limit that input.
                </p>
              )}
              <p className="mt-1 font-mono text-[11.5px] text-soft">{g.grantId}</p>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/* 6 ------------------------------------------------------------------------ */

function Activity({ tool, loading, nav }: { tool: ToolProtection | null; loading: boolean; nav: Nav }) {
  const records = tool?.activity ?? [];
  return (
    <Section
      title="Recent activity"
      aside={
        tool && (
          <LinkButton href={pageHref(nav, "/activity", { tool: tool.name })} size="sm" variant="ghost" iconRight="arrow-right">
            Open activity
          </LinkButton>
        )
      }
    >
      {loading ? (
        <Skeleton lines={3} />
      ) : records.length === 0 ? (
        <p className="text-[14px] text-soft">Your AI hasn't used this tool yet.</p>
      ) : (
        <ul className="divide-y divide-faint">
          {records.map((r) => {
            const o = (OUTCOME as Record<string, { label: string; tone: "ok" | "warn" | "bad" }>)[r.outcome as Outcome];
            return (
              <li key={r.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2.5">
                <span className="w-24 shrink-0 text-[12.5px] text-soft" title={fmt.dateTime(r.ts)}>
                  {fmt.relativeTime(r.ts)}
                </span>
                <span className="flex flex-wrap items-center gap-1.5">
                  <VerdictPill decision={r.decision} />
                  {o && (
                    <Pill tone={o.tone} className="py-0 text-[11.5px]">
                      {o.label}
                    </Pill>
                  )}
                  {r.observe && (
                    <Pill tone="neutral" className="py-0 text-[11.5px]">
                      Watch-only
                    </Pill>
                  )}
                </span>
                {r.reason && <span className="w-full text-[12.5px] text-soft sm:pl-[108px]">{plainMessage(r.reason)}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/* 7 ------------------------------------------------------------------------ */

function TurnOff({ tool, exposure, perCustomer }: { tool: ToolProtection; exposure: ExposureControl; perCustomer: boolean }) {
  const [reason, setReason] = useState("");
  const off = tool.exposure.disabled;
  return (
    <Section
      title={
        <>
          Turn off this tool <Help term="killSwitch" />
        </>
      }
    >
      <div className="space-y-4 rounded-[20px] border border-line p-5">
        <Toggle
          checked={off}
          onChange={(v) => exposure.set(tool, v, v ? reason.trim() : "")}
          disabled={exposure.blocked !== null || exposure.busy(tool.name)}
          label={off ? "This tool is turned off" : "Turn off this tool"}
          description={
            off
              ? `Your AI can't see it, and every call is blocked${tool.exposure.setBy ? `. Turned off by ${tool.exposure.setBy}` : ""}${
                  tool.exposure.setAt ? ` ${fmt.relativeTime(tool.exposure.setAt)}` : ""
                }.`
              : "Hides it from your AI and blocks every call, even in watch-only mode."
          }
        />
        {off && tool.exposure.reason && (
          <p className="text-[13.5px] text-muted">
            Reason given: <span className="text-ink">{tool.exposure.reason}</span>
          </p>
        )}
        {!off && (
          <Field label="Reason" optional help="Saved in the activity log with the change.">
            <TextInput
              value={reason}
              onChange={setReason}
              placeholder="For example: misbehaving since the last update"
              disabled={exposure.blocked !== null}
            />
          </Field>
        )}
        <p className="text-[12.5px] text-soft">
          Turning it back on returns it to your normal rules. It never makes it allowed on its own
          {tool.exposure.policyWouldExpose ? "." : ": your rules block this tool anyway."}
          {perCustomer && " This switch is kept separately for each customer."}
        </p>
        {exposure.blocked && (
          <Banner tone="warn" title="Not available right now">
            {exposure.blocked}
          </Banner>
        )}
      </div>
    </Section>
  );
}
