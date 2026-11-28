import { useEffect, useMemo, useState } from "react";
import { api, ApiError, type Grant, type ToolProtection } from "../../api";
import { EFFECT } from "../../copy";
import {
  Banner,
  Button,
  Checkbox,
  Drawer,
  DurationPicker,
  EffectIcon,
  Field,
  Help,
  NumberInput,
  Select,
  Skeleton,
  TextArea,
  TextInput,
  fmt,
  useDebounced
} from "../../kit";
import { LimitEditor, buildLimits, type LimitRow } from "./LimitEditor";
import { stripCli, toolWords, untilWords } from "./plain";

type Preview = Awaited<ReturnType<typeof api.previewGrant>>;
type EffectChoice = "" | "read" | "write" | "destructive";
type Errors = Partial<Record<"tool" | "ttl" | "uses" | "reason" | "limits" | "general", string>>;

const PATTERN = "__pattern__";

/**
 * The server's refusals, placed on the field they are about.
 *
 * parseGrantDraft speaks in YAML keys and its schema errors arrive as a JSON
 * list of issues, neither of which a reader should see.
 */
function fieldErrors(message: string): Errors {
  let m: RegExpExecArray | null;
  if (/matches a family of tools/.test(message)) {
    return { uses: "A pattern covers several tools, so it also needs a use limit or an input limit." };
  }
  if ((m = /may not last longer than (\d+) days/.exec(message))) return { ttl: `The longest a pre-approval can last is ${m[1]} days.` };
  if (/expires_at is in the past/.test(message)) return { ttl: "Choose how long it should last." };
  if (/unclosed brace/.test(message)) return { tool: "This pattern has a { without a matching }." };
  if ((m = /constraint "(.+?)" is not a usable argument path/.exec(message))) return { limits: `"${m[1]}" is not an input name that can be checked.` };
  if (/within must be an absolute path/.test(message)) return { limits: "A folder must be a full path, starting with /." };
  if (/"reason"/.test(message)) return { reason: "Say why you are adding this. It is kept in the activity log." };
  if (/"tool_match"/.test(message)) return { tool: "Choose a tool, or type a pattern." };
  if (/"max_uses"/.test(message)) return { uses: "Use a whole number of 1 or more, or choose no limit." };
  return { general: stripCli(message) };
}

export function GrantDrawer({
  open,
  onClose,
  serverId,
  tenant,
  tools,
  ttlMax,
  onCreated
}: {
  open: boolean;
  onClose: () => void;
  serverId: string;
  tenant: string | null;
  tools: ToolProtection[] | null;
  ttlMax: number | undefined;
  onCreated: (grant: Grant) => void;
}) {
  const [choice, setChoice] = useState("");
  const [pattern, setPattern] = useState("");
  const [effect, setEffect] = useState<EffectChoice>("");
  const [limits, setLimits] = useState<LimitRow[]>([]);
  const [ttl, setTtl] = useState<number | null>(3600);
  const [maxUses, setMaxUses] = useState<number | null>(20);
  const [noLimit, setNoLimit] = useState(false);
  const [reason, setReason] = useState("");
  const [ackDeletes, setAckDeletes] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  // A fresh form each time the drawer opens.
  useEffect(() => {
    if (!open) return;
    setChoice("");
    setPattern("");
    setEffect("");
    setLimits([]);
    setTtl(3600);
    setMaxUses(20);
    setNoLimit(false);
    setReason("");
    setAckDeletes(false);
    setErrors({});
  }, [open]);

  const byPattern = choice === PATTERN;
  const toolMatch = (byPattern ? pattern : choice).trim();
  const tool = byPattern ? undefined : tools?.find((t) => t.name === choice);
  const types = useMemo(() => Object.fromEntries((tool?.args ?? []).map((a) => [a.name, a.type ?? ""])), [tool]);
  const built = buildLimits(limits, types);

  const body = {
    tool_match: toolMatch,
    effect: effect || null,
    constraints: built.constraints,
    ttl_seconds: ttl ?? 0,
    max_uses: noLimit ? null : maxUses
  };
  const draftKey = JSON.stringify(body);
  const debounced = useDebounced(draftKey, 250);

  /* The live preview: which tools this would cover, and which of their calls
     would still ask. It writes nothing and claims no uses. */
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewProblem, setPreviewProblem] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => {
    if (!open) return;
    const draft = JSON.parse(debounced) as typeof body;
    if (!draft.tool_match || built.error || !draft.ttl_seconds) {
      setPreview(null);
      setPreviewProblem(null);
      return;
    }
    let live = true;
    setPreviewing(true);
    api
      .previewGrant(serverId, { ...draft, reason: "preview" }, tenant)
      .then((p) => {
        if (!live) return;
        setPreview(p);
        setPreviewProblem(null);
      })
      .catch((err: Error) => {
        if (!live) return;
        setPreview(null);
        const fe = fieldErrors(err.message);
        setPreviewProblem(Object.values(fe)[0] ?? stripCli(err.message));
      })
      .finally(() => live && setPreviewing(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, open, serverId, tenant]);

  const covered = preview?.tools.filter((t) => t.covers) ?? [];
  const coversDeletes = effect === "destructive" || covered.some((t) => t.effect === "destructive") || tool?.effect === "destructive";

  async function save() {
    const local: Errors = {};
    if (!toolMatch) local.tool = byPattern ? "Type a pattern." : "Choose a tool.";
    if (ttl === null) local.ttl = "Choose how long it should last.";
    else if (ttlMax !== undefined && ttl > ttlMax) local.ttl = `The longest a pre-approval can last is ${fmt.duration(ttlMax)}.`;
    if (!noLimit && (maxUses === null || maxUses < 1 || !Number.isInteger(maxUses))) local.uses = "Use a whole number of 1 or more, or choose no limit.";
    if (built.error) local.limits = built.error;
    if (!reason.trim()) local.reason = "Say why you are adding this. It is kept in the activity log.";
    setErrors(local);
    if (Object.keys(local).length > 0) return;

    setBusy(true);
    try {
      const grant = await api.createGrant(serverId, { ...body, reason: reason.trim() }, tenant);
      onCreated(grant);
    } catch (err) {
      setErrors(err instanceof ApiError && err.status === 422 ? fieldErrors(err.message) : { general: stripCli((err as Error).message) });
    } finally {
      setBusy(false);
    }
  }

  const toolOptions = [
    { value: "", label: tools === null ? "Loading tools…" : "Choose a tool" },
    ...(tools ?? []).map((t) => ({ value: t.name, label: `${toolWords(t.name).label}  ·  ${t.name}` })),
    { value: PATTERN, label: "Several tools, by pattern…" }
  ];

  return (
    <Drawer
      open={open}
      onClose={() => !busy && onClose()}
      width={640}
      title="Add pre-approval"
      subtitle="Let a kind of call run without asking you, for a limited time."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="check" loading={busy} disabled={coversDeletes && !ackDeletes} onClick={save}>
            Save pre-approval
          </Button>
        </>
      }
    >
      <div className="space-y-6">
        <Field label="Which tool" error={errors.tool}>
          <Select value={choice} onChange={setChoice} options={toolOptions} />
        </Field>
        {byPattern && (
          <Field
            label="Tool pattern"
            error={errors.tool}
            help="Use * for any run of characters. For example notes__* covers every tool from the notes server. A pattern also needs a use limit or an input limit."
          >
            <TextInput value={pattern} onChange={setPattern} placeholder="notes__create_*" mono autoFocus />
          </Field>
        )}

        <Field label="Only when the tool" help="Leave this on any to go by what each tool does already.">
          <Select<EffectChoice>
            value={effect}
            onChange={setEffect}
            options={[
              { value: "", label: "Any" },
              { value: "read", label: EFFECT.read.label },
              { value: "write", label: EFFECT.write.label },
              { value: "destructive", label: EFFECT.destructive.label }
            ]}
          />
        </Field>

        <Field
          label={
            <span className="inline-flex items-center gap-1.5">
              Input limits <Help term="limits" />
            </span>
          }
          optional
          error={errors.limits}
          help="Calls covered by this must stay inside every limit you add."
        >
          <LimitEditor rows={limits} onChange={setLimits} argNames={tool ? tool.args.map((a) => a.name) : null} disabled={busy} />
        </Field>

        <Field label="For how long" error={errors.ttl} help={ttlMax ? `Up to ${fmt.duration(ttlMax)}.` : undefined}>
          <DurationPicker value={ttl} onChange={setTtl} label="For how long" max={ttlMax} />
        </Field>

        <Field label="Up to how many calls" error={errors.uses}>
          <div className="flex flex-wrap items-center gap-4">
            <NumberInput value={noLimit ? null : maxUses} onChange={setMaxUses} min={1} step={1} unit="calls" disabled={noLimit} className="w-40" />
            <Checkbox checked={noLimit} onChange={setNoLimit} label="No limit" />
          </div>
        </Field>

        <Field label="Reason" error={errors.reason} help="Kept in the activity log with your name.">
          <TextArea value={reason} onChange={setReason} rows={2} placeholder="For example: tidying notes this week, agreed with the team" />
        </Field>

        <section aria-live="polite" className="space-y-3 rounded-2xl bg-sunken/70 p-4">
          <h3 className="text-[15px] font-semibold">What this would cover</h3>
          {!toolMatch ? (
            <p className="text-[13.5px] text-soft">Choose a tool to see which calls this would let through.</p>
          ) : built.error ? (
            <p className="text-[13.5px] text-soft">Finish the input limits to see what this would cover.</p>
          ) : previewProblem ? (
            <p className="text-[13.5px] text-warn">{previewProblem}</p>
          ) : !preview ? (
            previewing && <Skeleton lines={3} />
          ) : (
            <PreviewBody preview={preview} covered={covered} byPattern={byPattern} />
          )}
        </section>

        {coversDeletes && (
          <div className="space-y-3 rounded-2xl bg-bad-tint p-4">
            <p className="text-[13.5px]">
              This covers a tool that deletes. Calls to it would run without asking you, within the limits above.
            </p>
            <Checkbox checked={ackDeletes} onChange={setAckDeletes} label="I understand deletes will run without asking." />
          </div>
        )}

        {errors.general && (
          <Banner tone="danger" title="The pre-approval was not saved" role="alert">
            {errors.general}
          </Banner>
        )}
      </div>
    </Drawer>
  );
}

function PreviewBody({ preview, covered, byPattern }: { preview: Preview; covered: Preview["tools"]; byPattern: boolean }) {
  if (!preview.surfaceKnown) {
    return (
      <p className="text-[13.5px] text-warn">
        Can't tell which tools this covers right now.{" "}
        {preview.surfaceUnknownWhy ? stripCli(preview.surfaceUnknownWhy) : "The toolbox has not reported its tools."}
      </p>
    );
  }
  const others = preview.tools.length - covered.length;
  return (
    <>
      <p className="text-[13.5px] text-muted">
        {covered.length === 0
          ? "This covers none of the tools this toolbox has right now."
          : `It covers ${fmt.plural(covered.length, "tool")} until ${untilWords(preview.expiresAt)}.`}
      </p>
      {covered.length > 0 && (
        <ul className="space-y-2.5">
          {covered.map((t) => (
            <li key={t.name} className="rounded-xl bg-surface px-3 py-2.5">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <EffectIcon effect={t.effect} />
                <span className="text-[14px] font-medium">{toolWords(t.name).label}</span>
                <code className="mono text-[12px] text-soft">{t.name}</code>
              </p>
              {t.heldBounds.length > 0 && (
                <p className="mt-1 text-[12.5px] text-soft">
                  Calls that break your rule's limit on {t.heldBounds.join(", ")} still ask you. Add a limit for{" "}
                  {t.heldBounds.length === 1 ? "it" : "them"} here to cover those too.
                </p>
              )}
              {t.unknownArgsHeld && (
                <p className="mt-1 text-[12.5px] text-soft">Calls that send an input your rule does not mention still ask you.</p>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-[12.5px] text-soft">
        {others > 0 && `${fmt.plural(others, "other tool")} ${others === 1 ? "is" : "are"} not covered. `}
        {byPattern && "A tool added later that fits the pattern would be covered too. "}
        It never lets through anything your rules block.
      </p>
    </>
  );
}
