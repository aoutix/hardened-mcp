import { useEffect, useMemo, useState } from "react";
import {
  api,
  type ArgBound,
  type PolicyRule,
  type RulesPreview,
  type RulesPreviewBody,
  type ServerProtection,
} from "../../api";
import { DECISION, EFFECT, type Decision, type Effect } from "../../copy";
import {
  Banner,
  Button,
  Checkbox,
  CodeBlock,
  Dialog,
  EffectIcon,
  EmptyState,
  Field,
  Help,
  Icon,
  IconButton,
  NumberInput,
  Pill,
  Segmented,
  Select,
  Skeleton,
  TagInput,
  TextInput,
  VerdictPill,
  fmt,
} from "../../kit";
import { ChangeList, Section, globMatch } from "./controls";
import { plainError, plainReason, useWriter, type LoosenCopy } from "./writer";

type Summary = ServerProtection["rules"][number];

const EFFECT_VERB: Record<Effect, string> = {
  read: "only look",
  write: "make changes",
  destructive: "delete",
};
const OUTSIDE: Record<string, string> = {
  deny: "blocked",
  approve: "held for you",
};
const UNKNOWN: Record<string, string> = {
  allow: "let through",
  approve: "held for you",
  deny: "blocked",
};

/** One input's limits, in words: "body: up to 80 characters". */
function describeBound(
  path: string,
  b: ArgBound & Record<string, unknown>,
): string {
  const parts: string[] = [];
  if (b.min !== undefined && b.max !== undefined)
    parts.push(`${b.min} to ${b.max}`);
  else if (b.max !== undefined) parts.push(`at most ${b.max}`);
  else if (b.min !== undefined) parts.push(`at least ${b.min}`);
  if (b.maxLength !== undefined) parts.push(`up to ${b.maxLength} characters`);
  if (b.maxItems !== undefined) parts.push(`up to ${b.maxItems} items`);
  if (b.enum) parts.push(`one of ${b.enum.map(String).join(", ")}`);
  if (b["within"]) parts.push(`inside ${String(b["within"])}`);
  if (Array.isArray(b["host"]))
    parts.push(`only ${(b["host"] as string[]).join(", ")}`);
  if (b.pattern) parts.push("matching a text pattern");
  if (b.optional) parts.push("may be left out");
  return `${path}: ${parts.join(", ") || "limited"}`;
}

function loosenCopyFor(
  preview: RulesPreview,
  confirmLabel: string,
): LoosenCopy {
  return {
    title: "Make a change that lets more through?",
    body: "After this change, some calls that are blocked or held today would run.",
    consequences: preview.loosenReasons.length
      ? preview.loosenReasons.map(plainReason)
      : ["Some tools would be decided less strictly."],
    confirmLabel,
  };
}

/* --------------------------------------------------------------- the list */

export function RulesSection({
  p,
  full,
  fullError,
}: {
  p: ServerProtection;
  /** Every rule as written, for editing. Null while loading. */
  full: PolicyRule[] | null;
  fullError: string | null;
}) {
  const writer = useWriter();
  const [editing, setEditing] = useState<
    { mode: "edit"; rule: PolicyRule } | { mode: "add" } | null
  >(null);
  const [op, setOp] = useState<{
    body: RulesPreviewBody;
    title: string;
    confirm: string;
  } | null>(null);
  const byId = useMemo(
    () => new Map((full ?? []).map((r) => [r.id, r])),
    [full],
  );
  const rules = p.rules;
  const ids = rules.map((r) => r.id);
  const live = p.surface.live;

  const move = (i: number, d: -1 | 1) => {
    const order = [...ids];
    [order[i], order[i + d]] = [order[i + d]!, order[i]!];
    setOp({
      body: { op: "order", order },
      title: `Move ${ids[i]} ${d < 0 ? "up" : "down"}?`,
      confirm: d < 0 ? "Move rule up" : "Move rule down",
    });
  };

  return (
    <Section
      id="rules"
      title="Rules"
      intro={
        <>
          Rules are checked from the top. The first rule that matches a tool
          decides what happens to it, so order matters. <Help term="rule" />
        </>
      }
      actions={
        writer.canWrite && (
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            onClick={() => setEditing({ mode: "add" })}
            disabled={!full}
          >
            Add rule
          </Button>
        )
      }
    >
      {fullError && (
        <div className="mb-4">
          <Banner tone="warn">
            The rules could not be read in full, so they can't be edited right
            now. {plainError(fullError)}
          </Banner>
        </div>
      )}
      {rules.length === 0 ? (
        <EmptyState
          compact
          icon="list"
          title="No rules yet"
          actions={
            writer.canWrite && (
              <Button
                variant="primary"
                icon="plus"
                onClick={() => setEditing({ mode: "add" })}
                disabled={!full}
              >
                Add rule
              </Button>
            )
          }
        >
          Every call is decided by how careful the toolbox is, set above. Add a
          rule to treat some tools differently.
        </EmptyState>
      ) : (
        <ol
          className="space-y-3"
          aria-label="Rules, in the order they are checked"
        >
          {rules.map((r, i) => (
            <RuleItem
              key={r.id}
              r={r}
              index={i}
              count={rules.length}
              live={live}
              full={byId.get(r.id)}
              canEdit={writer.canWrite && byId.has(r.id)}
              onEdit={() => setEditing({ mode: "edit", rule: byId.get(r.id)! })}
              onDelete={() =>
                setOp({
                  body: { op: "delete", ruleId: r.id },
                  title: `Delete ${r.id}?`,
                  confirm: "Delete rule",
                })
              }
              onMove={(d) => move(i, d)}
            />
          ))}
        </ol>
      )}

      {editing && full && (
        <RuleEditor
          key={editing.mode === "edit" ? editing.rule.id : "add"}
          rule={editing.mode === "edit" ? editing.rule : null}
          rules={full}
          tools={p.tools.map((t) => t.name)}
          live={live}
          onClose={() => setEditing(null)}
        />
      )}
      {op && <RuleOpDialog {...op} live={live} onClose={() => setOp(null)} />}
    </Section>
  );
}

function RuleItem({
  r,
  full,
  index,
  count,
  live,
  canEdit,
  onEdit,
  onDelete,
  onMove,
}: {
  r: Summary;
  full: PolicyRule | undefined;
  index: number;
  count: number;
  live: boolean;
  canEdit: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onMove: (d: -1 | 1) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const tools = showAll ? r.matchedTools : r.matchedTools.slice(0, 6);
  const effect = r.effect as Effect | null;
  const limits = full?.args
    ? Object.entries(full.args).map(([k, v]) =>
        describeBound(k, v as ArgBound & Record<string, unknown>),
      )
    : r.argConstraints;
  return (
    <li className="rounded-[18px] border-[1.5px] border-line bg-surface p-4 sm:p-5">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <span
          className="tnum grid h-8 w-8 shrink-0 place-items-center rounded-full bg-sunken text-[13px] font-bold"
          aria-label={`Position ${index + 1}`}
        >
          {index + 1}
        </span>
        <div className="min-w-0 flex-1 basis-64">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[15px] leading-snug">
            <code className="mono rounded-md bg-sunken px-1.5 py-0.5 text-[13px] break-all">
              {r.match}
            </code>
            {effect && EFFECT_VERB[effect] && (
              <span>that {EFFECT_VERB[effect]}</span>
            )}
            <Icon
              name="arrow-right"
              size={16}
              className="text-soft"
              label="then"
            />
            <VerdictPill decision={r.decision} />
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-soft">
            <code className="mono text-[11.5px]">{r.id}</code>
            {effect && (
              <span className="inline-flex items-center gap-1">
                Labels them <EffectIcon effect={effect} withLabel />
              </span>
            )}
          </div>
          {r.reason && (
            <p className="mt-2 text-[13.5px] text-muted">“{r.reason}”</p>
          )}
          {limits.length > 0 && (
            <div className="mt-3 text-[13px]">
              <span className="text-soft">Input limits: </span>
              <span className="inline-flex flex-wrap gap-1.5 align-middle">
                {limits.map((c) => (
                  <span
                    key={c}
                    className="rounded-md bg-sunken px-2 py-0.5 text-[12.5px] text-ink"
                  >
                    {c}
                  </span>
                ))}
              </span>
              <p className="mt-1 text-soft">
                Calls outside the limits are{" "}
                {OUTSIDE[r.onViolation] ?? r.onViolation}. Anything else the tool is sent is{" "}
                {UNKNOWN[r.unknownArgs] ?? r.unknownArgs}.
              </p>
            </div>
          )}
          <div className="mt-3 text-[13px]">
            {r.matchedTools.length === 0 ? (
              <span className="text-soft">
                {live
                  ? "Matches no tool the toolbox serves right now."
                  : "The toolbox is not reporting its tools, so matches are unknown."}
              </span>
            ) : (
              <>
                <span className="text-soft">
                  Applies to {fmt.plural(r.matchedTools.length, "tool")}:{" "}
                </span>
                <span className="inline-flex flex-wrap gap-1.5 align-middle">
                  {tools.map((t) => (
                    <code
                      key={t}
                      className="mono rounded-full border border-line px-2 py-0.5 text-[12px]"
                    >
                      {t}
                    </code>
                  ))}
                  {r.matchedTools.length > 6 && (
                    <button
                      type="button"
                      className="text-[12.5px] font-semibold text-ink underline underline-offset-2"
                      onClick={() => setShowAll(!showAll)}
                    >
                      {showAll
                        ? "Show fewer"
                        : `Show ${r.matchedTools.length - 6} more`}
                    </button>
                  )}
                </span>
              </>
            )}
          </div>
          {r.shadowedBy && (
            <p className="mt-3 flex items-start gap-1.5 text-[13px] text-warn">
              <Icon
                name="warning"
                size={15}
                className="mt-0.5 shrink-0"
                strokeWidth={2}
              />
              <span>
                Never used:{" "}
                <code className="mono text-[12px]">{r.shadowedBy}</code> is
                higher up and matches these tools first.
              </span>
            </p>
          )}
        </div>
        {canEdit && (
          <div className="flex shrink-0 items-center gap-1 max-sm:w-full max-sm:justify-end">
            <IconButton
              icon="chevron"
              className="rotate-180"
              label={`Move ${r.id} up`}
              size={36}
              variant="soft"
              disabled={index === 0}
              onClick={() => onMove(-1)}
            />
            <IconButton
              icon="chevron"
              label={`Move ${r.id} down`}
              size={36}
              variant="soft"
              disabled={index === count - 1}
              onClick={() => onMove(1)}
            />
            <Button
              size="sm"
              icon="edit"
              onClick={onEdit}
              aria-label={`Edit rule ${r.id}`}
            >
              Edit
            </Button>
            <IconButton
              icon="trash"
              label={`Delete rule ${r.id}`}
              size={36}
              onClick={onDelete}
            />
          </div>
        )}
      </div>
    </li>
  );
}

/* ------------------------------------------------------ move and delete */

function RuleOpDialog({
  body,
  title,
  confirm,
  live,
  onClose,
}: {
  body: RulesPreviewBody;
  title: string;
  confirm: string;
  live: boolean;
  onClose: () => void;
}) {
  const writer = useWriter();
  const [preview, setPreview] = useState<RulesPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .previewRules(writer.serverId, body, writer.tenant)
      .then(setPreview, (e: Error) => setError(plainError(e.message)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async () => {
    if (!preview) return;
    setBusy(true);
    const ok = await writer.guarded(
      (ack) =>
        body.op === "delete"
          ? api.deleteRule(
              writer.serverId,
              body.ruleId,
              preview.expectedDigest,
              ack,
              writer.tenant,
            )
          : api.orderRules(
              writer.serverId,
              (body as { order: string[] }).order,
              preview.expectedDigest,
              ack,
              writer.tenant,
            ),
      loosenCopyFor(preview, confirm),
      { knownLoosens: preview.loosens },
    );
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      width={600}
      description={
        body.op === "delete"
          ? "The rule is removed from the settings file. Tools it decided fall through to the next matching rule, or to how careful the toolbox is."
          : "Rules are checked from the top, so moving one can change which rule decides a tool."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant={body.op === "delete" ? "danger" : "primary"}
            onClick={run}
            loading={busy}
            disabled={!preview}
          >
            {confirm}
          </Button>
        </>
      }
    >
      <h3 className="mb-2 text-[14px] font-semibold">What changes</h3>
      {error ? (
        <Banner tone="danger">{error}</Banner>
      ) : preview ? (
        <ChangeList
          changes={preview.changes}
          reasons={preview.loosenReasons}
          live={live}
        />
      ) : (
        <Skeleton lines={3} height={18} />
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------ the editor */

const EDITABLE = [
  "max",
  "min",
  "maxLength",
  "maxItems",
  "enum",
  "optional",
] as const;

interface ArgDraft {
  key: number;
  path: string;
  max: number | null;
  min: number | null;
  maxLength: number | null;
  maxItems: number | null;
  values: string[];
  optional: boolean;
  /** The typed values the rule had, so an untouched number or true stays a number or true. */
  typed: (string | number | boolean)[];
  /** Constraints the console never authors (a pattern, a folder, hosts), carried through untouched. */
  extra: Record<string, unknown>;
}

let nextKey = 1;

function toDraft(path: string, b: ArgBound): ArgDraft {
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b))
    if (!(EDITABLE as readonly string[]).includes(k)) extra[k] = v;
  return {
    key: nextKey++,
    path,
    max: b.max ?? null,
    min: b.min ?? null,
    maxLength: b.maxLength ?? null,
    maxItems: b.maxItems ?? null,
    values: (b.enum ?? []).map(String),
    typed: b.enum ?? [],
    optional: !!b.optional,
    extra,
  };
}

function fromDraft(a: ArgDraft): ArgBound {
  const out: Record<string, unknown> = { ...a.extra };
  if (a.max !== null) out["max"] = a.max;
  if (a.min !== null) out["min"] = a.min;
  if (a.maxLength !== null) out["maxLength"] = a.maxLength;
  if (a.maxItems !== null) out["maxItems"] = a.maxItems;
  if (a.values.length)
    out["enum"] = a.values.map(
      (v) => a.typed.find((t) => String(t) === v) ?? v,
    );
  if (a.optional) out["optional"] = true;
  return out as ArgBound;
}

const EXTRA_WORDS: Record<string, string> = {
  pattern: "a text pattern",
  coerce: "number conversion",
  within: "a folder",
  host: "allowed websites",
  required: "required",
  sum_max: "a total",
  count_max: "a count",
  const: "a fixed value",
};

function RuleEditor({
  rule,
  rules,
  tools,
  live,
  onClose,
}: {
  /** Null to add a new rule. */
  rule: PolicyRule | null;
  rules: PolicyRule[];
  tools: string[];
  live: boolean;
  onClose: () => void;
}) {
  const writer = useWriter();
  const adding = rule === null;
  const [id, setId] = useState(rule?.id ?? "");
  const [match, setMatch] = useState(rule?.match ?? "");
  const [effect, setEffect] = useState<"" | Effect>(rule?.effect ?? "");
  const [decision, setDecision] = useState<Decision>(
    rule?.decision ?? "approve",
  );
  const [args, setArgs] = useState<ArgDraft[]>(() =>
    Object.entries(rule?.args ?? {}).map(([k, v]) => toDraft(k, v)),
  );
  const [onViolation, setOnViolation] = useState<"deny" | "approve">(
    rule?.on_violation ?? "deny",
  );
  const [unknownArgs, setUnknownArgs] = useState<"allow" | "deny" | "approve">(
    rule?.unknown_args ?? "allow",
  );
  const [reason, setReason] = useState(rule?.reason ?? "");
  const [index, setIndex] = useState(rules.length);
  const [preview, setPreview] = useState<RulesPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const matched = useMemo(
    () => (match.trim() ? tools.filter((t) => globMatch(match.trim(), t)) : []),
    [match, tools],
  );

  const idError = !adding
    ? null
    : !id.trim()
      ? "Give the rule a short name."
      : /\s/.test(id)
        ? "Use no spaces, for example ask-before-writes."
        : rules.some((r) => r.id === id.trim())
          ? "Another rule already has this name."
          : null;
  const matchError = !match.trim() ? "Say which tools this rule is for." : null;
  const argErrors = args.map((a) =>
    !a.path.trim()
      ? "Name the input."
      : args.filter((b) => b.path.trim() === a.path.trim()).length > 1
        ? "This input is listed twice."
        : a.maxLength !== null &&
            (a.maxLength < 1 || !Number.isInteger(a.maxLength))
          ? "Longest text must be a whole number of at least 1."
          : a.maxItems !== null &&
              (a.maxItems < 0 || !Number.isInteger(a.maxItems))
            ? "Most items must be a whole number."
            : null,
  );
  const invalid = !!idError || !!matchError || argErrors.some(Boolean);

  const build = (): PolicyRule => {
    const r: PolicyRule = {
      id: adding ? id.trim() : rule!.id,
      match: match.trim(),
      decision,
    };
    if (effect) r.effect = effect;
    if (args.length) {
      r.args = Object.fromEntries(
        args.map((a) => [a.path.trim(), fromDraft(a)]),
      );
      r.on_violation = onViolation;
      r.unknown_args = unknownArgs;
    } else if (!adding) {
      // Kept as they were, so an edit that removes every limit changes nothing else.
      if (rule!.on_violation) r.on_violation = rule!.on_violation;
      if (rule!.unknown_args) r.unknown_args = rule!.unknown_args;
    }
    if (reason.trim()) r.reason = reason.trim();
    return r;
  };

  // Any edit after a preview makes it stale; the person previews again.
  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      setPreview(null);
      setError(null);
    };

  const runPreview = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: RulesPreviewBody = adding
        ? { op: "add", rule: build(), index }
        : { op: "set", ruleId: rule!.id, rule: build() };
      setPreview(await api.previewRules(writer.serverId, body, writer.tenant));
    } catch (e) {
      setError(plainError((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!preview) return;
    setBusy(true);
    const r = build();
    const ok = await writer.guarded(
      (ack) =>
        adding
          ? api.addRule(
              writer.serverId,
              r,
              preview.expectedDigest,
              index,
              ack,
              writer.tenant,
            )
          : api.setRule(
              writer.serverId,
              rule!.id,
              r,
              preview.expectedDigest,
              ack,
              writer.tenant,
            ),
      loosenCopyFor(preview, "Save rule"),
      { knownLoosens: preview.loosens },
    );
    setBusy(false);
    if (ok) onClose();
  };

  const updateArg = (key: number, patch: Partial<ArgDraft>) =>
    edit(setArgs)(args.map((a) => (a.key === key ? { ...a, ...patch } : a)));

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!busy}
      width={720}
      title={adding ? "Add a rule" : "Edit rule"}
      description={
        preview
          ? "Check what this does to your tools, then save it."
          : "Say which tools this is for and what should happen when your AI calls them."
      }
      footer={
        preview ? (
          <>
            <Button
              variant="ghost"
              icon="arrow-left"
              onClick={() => setPreview(null)}
              disabled={busy}
            >
              Back to the rule
            </Button>
            <Button
              variant="primary"
              icon="check"
              onClick={save}
              loading={busy}
            >
              Save rule
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={runPreview}
              loading={busy}
              disabled={invalid}
            >
              Preview changes
            </Button>
          </>
        )
      }
    >
      {preview ? (
        <div className="space-y-5 pb-1">
          <ChangeList
            changes={preview.changes}
            reasons={preview.loosenReasons}
            live={live}
          />
          {preview.yaml && (
            <div>
              <h3 className="mb-2 text-[13px] font-semibold text-soft">
                As it will be written in the settings file
              </h3>
              <CodeBlock label="The rule as written">{preview.yaml}</CodeBlock>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-5 pb-1">
          {error && <Banner tone="danger">{error}</Banner>}
          {adding ? (
            <Field
              label="Rule name"
              help="Shown in the activity log next to every call this rule decides."
              error={id ? idError : null}
            >
              <TextInput
                value={id}
                onChange={edit(setId)}
                mono
                placeholder="ask-before-writes"
              />
            </Field>
          ) : (
            <p className="text-[13.5px] text-soft">
              Rule name{" "}
              <code className="mono ml-1 rounded-md bg-sunken px-1.5 py-0.5 text-[12.5px] text-ink">
                {rule!.id}
              </code>
              <span className="block text-[12.5px]">
                The name cannot be changed, because the activity log refers to
                it.
              </span>
            </p>
          )}
          <Field
            label="Which tools"
            technical="match"
            help={
              <>
                A tool name, or a pattern where * stands for any text, such as
                fs.* or *__delete_*.{" "}
                {match.trim() &&
                  (matched.length
                    ? `Matches ${fmt.plural(matched.length, "tool")}: ${matched.slice(0, 5).join(", ")}${matched.length > 5 ? "…" : ""}`
                    : "Matches no tool served right now.")}
              </>
            }
            error={match ? matchError : null}
          >
            <TextInput
              value={match}
              onChange={edit(setMatch)}
              mono
              placeholder="notes__create_*"
            />
          </Field>
          <Field label="What should happen" technical="decision">
            <Segmented<Decision>
              label="What should happen"
              value={decision}
              onChange={edit(setDecision)}
              options={(["allow", "approve", "deny"] as const).map((d) => ({
                value: d,
                label: DECISION[d].label,
              }))}
            />
          </Field>
          <Field
            label="What these tools do"
            technical="effect"
            help="Labels the matching tools. How careful the toolbox is, and your safety check, both go by this label."
            optional
          >
            <Select<"" | Effect>
              value={effect}
              onChange={edit(setEffect)}
              options={[
                { value: "", label: "Leave as the tool describes itself" },
                {
                  value: "read",
                  label: `${EFFECT.read.label}: ${EFFECT.read.explain}`,
                },
                {
                  value: "write",
                  label: `${EFFECT.write.label}: ${EFFECT.write.explain}`,
                },
                {
                  value: "destructive",
                  label: `${EFFECT.destructive.label}: ${EFFECT.destructive.explain}`,
                },
              ]}
            />
          </Field>

          <fieldset className="rounded-2xl border border-line p-4">
            <legend className="px-1 text-[13px] font-semibold">
              Input limits <Help term="limits" />
            </legend>
            <p className="mb-3 text-[12.5px] text-soft">
              Allowed values for the tool's inputs. Text patterns can't be added
              from here; ones already in the settings file are kept as they are.
            </p>
            <div className="space-y-3">
              {args.map((a, i) => (
                <ArgEditor
                  key={a.key}
                  a={a}
                  error={argErrors[i] ?? null}
                  onChange={(patch) => updateArg(a.key, patch)}
                  onRemove={() =>
                    edit(setArgs)(args.filter((b) => b.key !== a.key))
                  }
                />
              ))}
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon="plus"
              className="mt-2"
              onClick={() =>
                edit(setArgs)([
                  ...args,
                  {
                    key: nextKey++,
                    path: "",
                    max: null,
                    min: null,
                    maxLength: null,
                    maxItems: null,
                    values: [],
                    typed: [],
                    optional: false,
                    extra: {},
                  },
                ])
              }
            >
              Add a limit
            </Button>
            {args.length > 0 && (
              <div className="mt-4 grid gap-4 border-t border-faint pt-4 sm:grid-cols-2">
                <Field
                  label="A call outside the limits"
                  technical="on_violation"
                >
                  <Segmented<"deny" | "approve">
                    label="A call outside the limits"
                    size="sm"
                    value={onViolation}
                    onChange={edit(setOnViolation)}
                    options={[
                      { value: "deny", label: "Block it" },
                      { value: "approve", label: "Ask me" },
                    ]}
                  />
                </Field>
                {/*
                 * The Tools page's words. Not its default: a rule here can
                 * match many tools by pattern, and without each one's inputs
                 * this page can't warn that blocking the rest would block
                 * every call that sends a required input.
                 */}
                <Field
                  label="Anything else the tool is sent"
                  technical="unknown_args"
                  help="Inputs your limits don't mention. Letting them through means an extra input like force: true isn't checked."
                >
                  <Segmented<"allow" | "deny" | "approve">
                    label="Anything else the tool is sent"
                    size="sm"
                    value={unknownArgs}
                    onChange={edit(setUnknownArgs)}
                    options={[
                      { value: "deny", label: "Block it" },
                      { value: "approve", label: "Ask me first" },
                      { value: "allow", label: "Let it through" },
                    ]}
                  />
                </Field>
              </div>
            )}
          </fieldset>

          <Field
            label="Why this rule exists"
            technical="reason"
            optional
            help="A note for whoever reads the settings later."
          >
            <TextInput value={reason} onChange={edit(setReason)} />
          </Field>
          {adding && (
            <Field
              label="Where in the list"
              help="Rules higher up are checked first."
            >
              <Select<string>
                value={String(index)}
                onChange={(v) => edit(setIndex)(Number(v))}
                options={[
                  ...(rules.length
                    ? [{ value: "0", label: "At the top, checked first" }]
                    : []),
                  ...rules
                    .slice(0, -1)
                    .map((r, i) => ({
                      value: String(i + 1),
                      label: `After ${r.id}`,
                    })),
                  {
                    value: String(rules.length),
                    label: rules.length
                      ? `At the end, after ${rules[rules.length - 1]!.id}`
                      : "First rule",
                  },
                ]}
              />
            </Field>
          )}
        </div>
      )}
    </Dialog>
  );
}

function ArgEditor({
  a,
  error,
  onChange,
  onRemove,
}: {
  a: ArgDraft;
  error: string | null;
  onChange: (p: Partial<ArgDraft>) => void;
  onRemove: () => void;
}) {
  const extras = Object.keys(a.extra);
  return (
    <div className="rounded-xl bg-sunken p-3">
      <div className="flex items-end gap-2">
        <Field label="Input name" className="min-w-0 flex-1" error={error}>
          <TextInput
            value={a.path}
            onChange={(path) => onChange({ path })}
            mono
            placeholder="body"
          />
        </Field>
        <IconButton
          icon="x"
          label={`Remove the limit on ${a.path || "this input"}`}
          size={36}
          onClick={onRemove}
        />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Field label="Largest number">
          <NumberInput value={a.max} onChange={(max) => onChange({ max })} />
        </Field>
        <Field label="Smallest number">
          <NumberInput value={a.min} onChange={(min) => onChange({ min })} />
        </Field>
        <Field label="Longest text">
          <NumberInput
            value={a.maxLength}
            onChange={(maxLength) => onChange({ maxLength })}
            min={1}
            unit="chars"
          />
        </Field>
        <Field label="Most items">
          <NumberInput
            value={a.maxItems}
            onChange={(maxItems) => onChange({ maxItems })}
            min={0}
          />
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Only these values" optional>
          <TagInput
            value={a.values}
            onChange={(values) => onChange({ values })}
            placeholder="Type a value and press Enter"
          />
        </Field>
      </div>
      <div className="mt-3">
        <Checkbox
          checked={a.optional}
          onChange={(optional) => onChange({ optional })}
          label="The AI may leave this input out"
          description="Otherwise a call without it is outside the limits."
        />
      </div>
      {extras.length > 0 && (
        <p className="mt-3 flex items-center gap-1.5 text-[12.5px] text-soft">
          <Pill tone="neutral" icon="lock">
            Kept as written
          </Pill>
          {extras.map((k) => EXTRA_WORDS[k] ?? k).join(", ")}
        </p>
      )}
    </div>
  );
}
