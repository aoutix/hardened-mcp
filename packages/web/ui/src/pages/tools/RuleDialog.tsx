import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type ServerProtection, type ToolProtection, type ToolRulePreview } from "../../api";
import { decisionLabel } from "../../copy";
import {
  Banner,
  Button,
  Checkbox,
  CodeBlock,
  Dialog,
  Field,
  Help,
  Icon,
  Skeleton,
  TextInput,
  VerdictPill,
  cx,
  useDebounced,
  useToast,
  type IconName
} from "../../kit";
import { LimitsEditor, draftFrom, hasBlank, toArgs, type Draft } from "./LimitsEditor";
import {
  STALE_TEXT,
  UNKNOWN_ARGS_TEXT,
  effectOf,
  errorText,
  handWritten,
  isStale,
  limitLines,
  plainMessage,
  type Limit
} from "./model";

type Effect = "read" | "write" | "destructive";
type Decision = "allow" | "approve" | "deny";

const EFFECTS: { value: Effect; label: string; hint: string; icon: IconName }[] = [
  { value: "read", label: "Looks only", hint: "Reads or looks things up. Changes nothing.", icon: "eye" },
  { value: "write", label: "Makes changes", hint: "Creates, edits, sends or adds something.", icon: "edit" },
  { value: "destructive", label: "Deletes", hint: "Removes something, or does what can't be undone.", icon: "trash" }
];

const DECISIONS: { value: Decision; label: string; hint: string; icon: IconName }[] = [
  { value: "allow", label: "Run freely", hint: "Nobody is asked.", icon: "check" },
  { value: "approve", label: "Ask me first", hint: "Every call waits for you to approve it.", icon: "clock" },
  { value: "deny", label: "Block it", hint: "Every call is refused.", icon: "x" }
];

/**
 * "Change what <tool> may do": two plain questions, optional input limits,
 * and a live preview computed by the same code that performs the write.
 *
 * Three things this has to get exactly right:
 * - Limits are carried. Leaving `args` out of the request tells the server to
 *   keep whatever limits govern the tool today, because a rule written above a
 *   limiting one would otherwise silently remove them. Only once someone opens
 *   the limits editor is `args` sent, and an empty `args: {}` means "drop
 *   them", which the server refuses without `dropBounds`.
 * - What it shows after the change comes from the preview, never from echoing
 *   the radio buttons back.
 * - Each of the three ways a change can widen something gets its own
 *   acknowledgement, naming the consequence.
 */
export function RuleDialog({
  open,
  serverId,
  tenant,
  tool,
  protection,
  onClose,
  onSaved
}: {
  open: boolean;
  serverId: string;
  tenant: string | null;
  tool: ToolProtection;
  protection: ServerProtection | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [effect, setEffect] = useState<Effect | null>(effectOf(tool));
  const [decision, setDecision] = useState<Decision | null>(effectOf(tool) === null ? null : tool.verdict.kind);
  const [reason, setReason] = useState("");
  const [editLimits, setEditLimits] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(tool.bounds?.constraints as Record<string, Limit> | undefined));
  const [onViolation, setOnViolation] = useState<"deny" | "approve">(tool.bounds?.onViolation ?? "deny");
  const [unknownArgs, setUnknownArgs] = useState<"allow" | "deny" | "approve">(tool.bounds?.unknownArgs ?? "allow");
  const [ackOverride, setAckOverride] = useState(false);
  const [ackDrop, setAckDrop] = useState(false);
  const [ackDestructive, setAckDestructive] = useState(false);
  // Kept with the request it answers, so a preview still in flight for an
  // older answer is never shown, or saved, as the answer to the current one.
  const [result, setResult] = useState<{ key: string; preview: ToolRulePreview } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<{ text: string; stale: boolean } | null>(null);
  const [done, setDone] = useState<{ yaml: string; reloads: boolean } | null>(null);

  // Limits written by hand with a text pattern cannot be sent back from a
  // browser, so the editor stays shut and the server carries them untouched.
  const locked = Object.values((result?.preview.bounds ?? tool.bounds)?.constraints ?? {}).some((c) => handWritten(c as Limit));

  const body = useMemo(() => {
    if (!effect || !decision) return null;
    const b: Record<string, unknown> = { tool: tool.name, effect, decision };
    if (reason.trim()) b["reason"] = reason.trim();
    if (editLimits) {
      b["args"] = toArgs(draft, tool);
      b["on_violation"] = onViolation;
      b["unknown_args"] = unknownArgs;
    }
    return b;
  }, [tool, effect, decision, reason, editLimits, draft, onViolation, unknownArgs]);

  const key = useDebounced(body ? JSON.stringify(body) : "", 350);

  useEffect(() => {
    if (!open || !key) {
      setResult(null);
      return;
    }
    let live = true;
    setPreviewError(null);
    api
      .toolRulePreview(serverId, JSON.parse(key) as Record<string, unknown>, tenant)
      .then((p) => {
        if (!live) return;
        setResult({ key, preview: p });
        // Until someone opens the editor, it shows what governs the tool now.
        if (!editLimits) {
          setDraft(draftFrom(p.bounds?.constraints as Record<string, Limit> | undefined));
          setOnViolation(p.bounds?.onViolation ?? "deny");
          setUnknownArgs(p.bounds?.unknownArgs ?? "allow");
        }
      })
      .catch((err) => live && setPreviewError(errorText(err)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, serverId, tenant, nonce]);

  const current = body ? JSON.stringify(body) : "";
  const preview = result && result.key === current ? result.preview : null;
  const settled = preview !== null;
  /* The last answer, for text that may lag a keystroke (the limits summary). */
  const last = result?.preview ?? null;
  const shownBounds = last ? last.bounds : tool.bounds;
  const needsOverride = preview?.overriddenReason != null;
  const overrideRefused = needsOverride && preview?.overridesAllowed === false;
  const needsDrop = preview?.dropsBounds != null;
  const needsDestructive = effect === "destructive" && decision === "allow";
  const blank = editLimits && hasBlank(draft);
  const notWritable = preview?.writable.ok === false;

  const canSave =
    preview !== null &&
    settled &&
    !previewError &&
    !busy &&
    !notWritable &&
    !overrideRefused &&
    !blank &&
    (!needsOverride || ackOverride) &&
    (!needsDrop || ackDrop) &&
    (!needsDestructive || ackDestructive);

  async function save() {
    if (!preview || !body) return;
    setBusy(true);
    setSaveError(null);
    try {
      const res = await api.setToolRule(
        serverId,
        {
          ...body,
          expectedDigest: preview.expectedDigest,
          acknowledged: {
            ...(needsOverride ? { overrideDeny: preview.overriddenReason!.ruleId } : {}),
            ...(needsDrop ? { dropBounds: true } : {}),
            ...(needsDestructive ? { destructiveAllow: true } : {})
          }
        },
        tenant
      );
      setDone({ yaml: res.yaml, reloads: preview.reloads });
      toast.show("ok", `Saved what ${tool.name} may do.`);
      if (res.warning) toast.show("warn", plainMessage(res.warning));
      onSaved();
    } catch (err) {
      if (isStale(err)) {
        // The file moved under the preview. Re-run it against what is there now.
        setSaveError({ text: STALE_TEXT, stale: true });
        setResult(null);
        setNonce((n) => n + 1);
      } else {
        setSaveError({ text: errorText(err), stale: false });
      }
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title="Saved"
        width={600}
        footer={
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <div className="space-y-4 text-[14px]">
          <p className="text-muted">
            The rule for <code className="font-mono text-ink">{tool.name}</code> is in your protection settings.{" "}
            {done.reloads
              ? "The running gateway applies it within about a second. No restart is needed."
              : "This toolbox only reads its settings when it starts, so restart it to apply this."}
          </p>
          <details className="group">
            <summary className="cursor-pointer text-[13px] font-semibold text-soft">Show what was written</summary>
            <div className="mt-2">
              <CodeBlock label="The rule that was written">{done.yaml}</CodeBlock>
            </div>
          </details>
        </div>
      </Dialog>
    );
  }

  const approvalsOff = preview?.approvalsReachable === false;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={
        <>
          Change what <span className="font-mono text-[0.9em]">{tool.name}</span> may do
        </>
      }
      description="Your answer is saved as a rule in your protection settings."
      width={720}
      footer={
        <>
          {saveError?.stale && (
            <Button variant="ghost" icon="refresh" onClick={() => setNonce((n) => n + 1)} className="mr-auto">
              Reload preview
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={!canSave} loading={busy}>
            Save rule
          </Button>
        </>
      }
    >
      <div className="space-y-6 pb-1 text-[14px]">
        {protection?.tenant && (
          <Banner tone="info" title="This applies to every customer">
            A rule changes the protection settings, which every customer of this toolbox shares. Turning a tool off is
            the only change kept for one customer.
          </Banner>
        )}

        {tool.injection && tool.injection.length > 0 && (
          <Banner tone="danger" title="Judge this tool by its name and inputs">
            Its description carried hidden instructions written to steer whoever reads it, so it isn't repeated here.
          </Banner>
        )}

        <Choices
          legend="What does this tool do?"
          name="rule-effect"
          value={effect}
          onChange={setEffect}
          options={EFFECTS}
        />

        <Choices
          legend="What should happen when your AI uses it?"
          name="rule-decision"
          value={decision}
          onChange={setDecision}
          options={DECISIONS.map((d) =>
            d.value === "approve" && approvalsOff
              ? { ...d, disabled: true, hint: "Approvals are switched off on this toolbox, so nobody could answer." }
              : d
          )}
        />

        <section className="rounded-[20px] bg-sunken/60 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="flex items-center gap-2 text-[15px] font-semibold">
                Limits on its inputs <Help term="limits" />
              </h3>
              <p className="mt-1 text-[13px] text-soft">
                {locked
                  ? "These limits include one written into the settings file by hand that can't be edited here. They are kept exactly as they are."
                  : editLimits
                    ? "Set the values this tool may be called with."
                    : shownBounds
                      ? last?.carriedFrom
                        ? `Carried over from the rule ${last.carriedFrom}, which governs it today: ${limitLines(shownBounds).join("; ")}.`
                        : `Kept as they are: ${limitLines(shownBounds).join("; ")}.`
                      : "None. Every input is passed on as your AI sends it."}
              </p>
            </div>
            {!editLimits && !locked && (
              <Button size="sm" icon={shownBounds ? "edit" : "plus"} onClick={() => setEditLimits(true)}>
                {shownBounds ? "Edit limits" : "Add limits on its inputs"}
              </Button>
            )}
          </div>
          {editLimits && (
            <div className="mt-4">
              <LimitsEditor
                tool={tool}
                draft={draft}
                setDraft={setDraft}
                onViolation={onViolation}
                setOnViolation={setOnViolation}
                unknownArgs={unknownArgs}
                setUnknownArgs={setUnknownArgs}
              />
              {blank && <p className="mt-3 text-[13px] font-medium text-warn">Fill in every limit you added, or remove it.</p>}
            </div>
          )}
        </section>

        <Field
          label="Reason"
          optional
          help="Saved with the rule and in the activity log. When a call is blocked, your AI is told this reason."
        >
          <TextInput value={reason} onChange={setReason} placeholder="For example: finance signs these off by hand" />
        </Field>

        <PreviewPanel
          tool={tool}
          preview={preview}
          loading={body !== null && preview === null && !previewError}
          error={previewError}
          incomplete={body === null}
        />

        {preview && settled && (
          <div className="space-y-3">
            {notWritable && (
              <Banner tone="warn" title="This toolbox's settings can't be changed from here">
                {plainMessage(preview.writable.why ?? "The settings file is not writable.")}
              </Banner>
            )}
            {overrideRefused ? (
              <Banner tone="info" title="This toolbox doesn't allow reversing a rule from here">
                The rule <code className="font-mono">{preview.overriddenReason!.ruleId}</code> stays as it is. It can only be
                changed in the settings file itself.
              </Banner>
            ) : (
              needsOverride && (
                <Ack
                  title="This reverses a rule somebody wrote"
                  checked={ackOverride}
                  onChange={setAckOverride}
                  label={`Reverse the rule ${preview.overriddenReason!.ruleId} anyway`}
                >
                  The rule <code className="font-mono">{preview.overriddenReason!.ruleId}</code> says{" "}
                  <strong>{decisionLabel(preview.overriddenReason!.decision).toLowerCase()}</strong> for this tool
                  {preview.overriddenReason!.reason ? <>, because: “{preview.overriddenReason!.reason}”</> : "."}
                </Ack>
              )
            )}
            {needsDrop && (
              <Ack
                title="This removes the limits on its inputs"
                checked={ackDrop}
                onChange={setAckDrop}
                label="Remove the limits on its inputs"
              >
                Today: {limitLines(preview.currentBounds).join("; ") || "limited"}. After this, nothing checks what the
                tool is called with.
              </Ack>
            )}
            {needsDestructive && (
              <Ack
                title="Your AI could delete things without asking"
                checked={ackDestructive}
                onChange={setAckDestructive}
                label="Let a tool that deletes things run with nobody asked"
              >
                “Ask me first” keeps it just as usable, with you approving each call.
              </Ack>
            )}
          </div>
        )}

        {saveError && (
          <Banner tone="danger" role="alert" title={saveError.stale ? "Not saved" : "The toolbox refused this change"}>
            {saveError.text}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}

/** Radio choices drawn as cards: a label a person understands and one line under it. */
function Choices<T extends string>({
  legend,
  name,
  value,
  onChange,
  options
}: {
  legend: string;
  name: string;
  value: T | null;
  onChange: (v: T) => void;
  options: { value: T; label: string; hint: string; icon: IconName; disabled?: boolean }[];
}) {
  return (
    <fieldset>
      <legend className="mb-2.5 text-[15px] font-semibold">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {options.map((o) => {
          const on = value === o.value;
          return (
            <label
              key={o.value}
              className={cx(
                "relative flex cursor-pointer flex-col gap-1 rounded-[18px] border-[1.5px] p-3.5 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--focus)]",
                on ? "border-primary bg-ok-tint" : "border-line hover:border-[var(--soft)]",
                o.disabled && "cursor-not-allowed opacity-55"
              )}
            >
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={on}
                disabled={o.disabled}
                onChange={() => onChange(o.value)}
                className="sr-only"
              />
              <span className="flex items-center gap-2 font-semibold">
                <Icon name={o.icon} size={17} strokeWidth={2} className={on ? "text-ok" : "text-soft"} />
                {o.label}
                {on && <Icon name="check" size={16} strokeWidth={2.4} className="ml-auto text-ok" />}
              </span>
              <span className="text-[12.5px] leading-snug text-soft">{o.hint}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function PreviewPanel({
  tool,
  preview,
  loading,
  error,
  incomplete
}: {
  tool: ToolProtection;
  preview: ToolRulePreview | null;
  loading: boolean;
  error: string | null;
  incomplete: boolean;
}) {
  return (
    <section aria-live="polite" className="rounded-[20px] border-[1.5px] border-line p-4">
      <h3 className="text-[15px] font-semibold">What changes</h3>
      {incomplete ? (
        <p className="mt-2 text-[13.5px] text-soft">Answer both questions above to see what changes.</p>
      ) : error ? (
        <p role="alert" className="mt-2 text-[13.5px] font-medium text-bad">
          {error}
        </p>
      ) : loading || !preview ? (
        <div className="mt-3">
          <Skeleton lines={3} />
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-[13px] text-soft">Now</span>
            <VerdictPill decision={preview.current.kind} />
            <Icon name="arrow-right" size={18} className="text-soft" label="becomes" />
            <span className="text-[13px] text-soft">After</span>
            <VerdictPill decision={preview.verdict.kind} />
          </div>
          <p className="text-[13.5px] text-muted">
            {afterSentence(tool.name, preview)}
          </p>
          <Warnings preview={preview} />
          <details>
            <summary className="cursor-pointer text-[13px] font-semibold text-soft">Show the rule that will be written</summary>
            <div className="mt-2 space-y-1.5">
              <CodeBlock label="The rule that will be written">{preview.yaml}</CodeBlock>
              {preview.policyPath && <p className="font-mono text-[11.5px] break-all text-soft">{preview.policyPath}</p>}
            </div>
          </details>
        </div>
      )}
    </section>
  );
}

/** The verdict after the change, with the limits beside it: the verdict alone ignores them. */
function afterSentence(name: string, p: ToolRulePreview): string {
  const verb = p.verdict.kind === "allow" ? "runs freely" : p.verdict.kind === "approve" ? "asks you first" : "is blocked";
  let s = `After saving, every call to ${name} ${verb}`;
  if (p.bounds && p.verdict.kind !== "deny") {
    s += ` while its inputs stay within limits (${limitLines(p.bounds).join("; ")}). A call outside them ${
      p.bounds.onViolation === "approve" ? "asks you first" : "is blocked"
    }. ${UNKNOWN_ARGS_TEXT[p.bounds.unknownArgs]}`;
  } else s += ".";
  return s;
}

function Warnings({ preview }: { preview: ToolRulePreview }) {
  const items: { key: string; tone: "warn" | "info"; text: ReactNode }[] = [];
  if (preview.loosens)
    items.push({
      key: "loosens",
      tone: "warn",
      text: "This lets your AI do more with this tool than it can today. The safety check will point this out if a tool that changes or deletes things runs without asking."
    });
  if (preview.overridden) items.push({ key: "overridden", tone: "warn", text: plainMessage(preview.overridden) });
  if (preview.nameContradiction) items.push({ key: "name", tone: "warn", text: plainMessage(preview.nameContradiction) });
  if (preview.strandedRule)
    items.push({
      key: "stranded",
      tone: "info",
      text: (
        <>
          The rule <code className="font-mono">{preview.strandedRule}</code> no longer applies to any tool after this. It stays in
          your settings, and undoing this change brings it back.
        </>
      )
    });
  if (!preview.reloads)
    items.push({
      key: "reload",
      tone: "info",
      text: "This toolbox only reads its settings when it starts, so this applies after a restart."
    });
  if (items.length === 0) return null;
  return (
    <ul className="space-y-2">
      {items.map((i) => (
        <li
          key={i.key}
          className={cx("flex gap-2.5 rounded-2xl px-3.5 py-2.5 text-[13px]", i.tone === "warn" ? "bg-warn-tint" : "bg-info-tint")}
        >
          <Icon
            name={i.tone === "warn" ? "warning" : "info"}
            size={16}
            strokeWidth={2}
            className={cx("mt-0.5 shrink-0", i.tone === "warn" ? "text-warn" : "text-soft")}
          />
          <span className="text-ink">{i.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** One acknowledgement: what it widens, and a box that names the consequence. */
function Ack({
  title,
  children,
  checked,
  onChange,
  label
}: {
  title: string;
  children: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <div className="rounded-[18px] border-[1.5px] border-bad/45 bg-bad-tint/50 p-4">
      <p className="flex items-center gap-2 font-semibold text-bad">
        <Icon name="warning" size={17} strokeWidth={2} />
        {title}
      </p>
      <div className="mt-1 text-[13.5px] text-muted">{children}</div>
      <div className="mt-3">
        <Checkbox checked={checked} onChange={onChange} label={label} />
      </div>
    </div>
  );
}
