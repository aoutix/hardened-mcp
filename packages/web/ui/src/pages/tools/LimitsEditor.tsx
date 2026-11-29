import { useState } from "react";
import type { ToolProtection } from "../../api";
import { Button, Checkbox, Field, IconButton, NumberInput, Segmented, Select, TagInput, TextInput } from "../../kit";
import { LIMIT_LABEL, andList, caughtInputs, limitsFor, type Caught, type Limit, type LimitKey } from "./model";

/**
 * The limits editor's own state.
 *
 * A limit someone has added but not filled in yet has to exist (so its box
 * stays on screen) without being sent, so values here may be null or empty,
 * and `toArgs` drops those. Keys this editor does not offer but the server
 * accepts (`sum_max`, `count_max`, `const`) ride along in `carried` untouched,
 * so editing a rule never quietly removes a limit somebody wrote by hand.
 *
 * `any` is "Allow any value": an empty limit, `{}`, which claims the input
 * with no limit on it, so "anything else the tool is sent" doesn't catch it.
 */
export type DraftValue = number | string | string[] | null;
export type Draft = Record<
  string,
  { values: Partial<Record<LimitKey, DraftValue>>; optional: boolean; carried: Limit; any?: boolean }
>;

const EDITABLE: readonly LimitKey[] = ["max", "min", "enum", "maxLength", "maxItems", "within", "host"];

export function draftFrom(constraints: Record<string, Limit> | undefined | null): Draft {
  const out: Draft = {};
  for (const [path, c] of Object.entries(constraints ?? {})) {
    const values: Draft[string]["values"] = {};
    const carried: Limit = {};
    for (const [k, v] of Object.entries(c)) {
      if ((EDITABLE as readonly string[]).includes(k)) {
        values[k as LimitKey] = k === "enum" ? (v as unknown[]).map(String) : (v as DraftValue);
      } else if (k !== "optional") {
        (carried as Record<string, unknown>)[k] = v;
      }
    }
    const any = Object.keys(values).length === 0 && Object.keys(carried).length === 0;
    out[path] = { values, optional: c.optional === true, carried, ...(any ? { any } : {}) };
  }
  return out;
}

function isEmpty(v: DraftValue | undefined): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

/** True when some limit was added and never filled in. */
export function hasBlank(draft: Draft): boolean {
  return Object.values(draft).some((d) => Object.values(d.values).some(isEmpty));
}

/** Enum values typed as text, turned back into the type the input takes. */
function castEnum(values: string[], type: string | undefined): (string | number | boolean)[] {
  return values.map((v) => {
    if ((type === "number" || type === "integer") && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
    if (type === "boolean" && (v === "true" || v === "false")) return v === "true";
    return v;
  });
}

/** The `args` to send. An input with nothing filled in is left out, unless it was let take any value. */
export function toArgs(draft: Draft, tool: ToolProtection): Record<string, Limit> {
  const out: Record<string, Limit> = {};
  for (const [path, d] of Object.entries(draft)) {
    const type = tool.args.find((a) => a.name === path)?.type;
    const c: Record<string, unknown> = { ...d.carried };
    for (const [k, v] of Object.entries(d.values)) {
      if (isEmpty(v)) continue;
      c[k] = k === "enum" ? castEnum(v as string[], type) : k === "within" ? (v as string).trim() : v;
    }
    if (Object.keys(c).length === 0 && !d.any) continue;
    if (d.optional) c["optional"] = true;
    out[path] = c as Limit;
  }
  return out;
}

export type UnknownArgs = "allow" | "deny" | "approve";

/**
 * What happens to anything else the tool is sent: an input no limit mentions.
 *
 * `chosen` is null until somebody picks, and then the answer follows the one
 * for a call outside the limits, as the server does for a draft that says
 * nothing. Limiting `amount` means "only calls like this", and letting
 * `force: true` through unchecked would protect less than that reads. With no
 * limits it is "allow", since every input is then unmentioned and anything
 * else would refuse every call that has one.
 *
 * `hadLimits` says the rule in force has limits. When this edit removes the
 * last of them, the answer goes back to "allow", whatever was picked, so no
 * hidden block is sent. A rule that never had limits keeps what it says: one
 * written to block everything it is sent is not loosened by being opened.
 */
export function unknownArgsFor(
  chosen: UnknownArgs | null,
  limited: boolean,
  onViolation: "deny" | "approve",
  hadLimits = false
): UnknownArgs {
  if (limited) return chosen ?? onViolation;
  return hadLimits ? "allow" : (chosen ?? "allow");
}

/** Why one input is caught, after its name: "required: every call sends it, so…". */
function caughtText(c: Caught, unknown: "deny" | "approve"): string {
  if (c.required) return `required: every call sends it, so every call would ${unknown === "approve" ? "ask you first" : "be blocked"}`;
  if (c.only) {
    return `only ${andList(c.only)} ${c.only.length === 1 ? "has a limit" : "have limits"}, so anything else inside it, or an empty ${
      c.list ? "list" : "one"
    }, is caught too`;
  }
  return `a call that sends it ${unknown === "approve" ? "asks you first" : "is blocked"}`;
}

export function LimitsEditor({
  tool,
  draft,
  setDraft,
  onViolation,
  setOnViolation,
  unknownArgs,
  setUnknownArgs,
  approvalsOff = false,
  hadLimits = false
}: {
  tool: ToolProtection;
  draft: Draft;
  setDraft: (d: Draft) => void;
  onViolation: "deny" | "approve";
  setOnViolation: (v: "deny" | "approve") => void;
  /** Null until somebody picks; see `unknownArgsFor`. */
  unknownArgs: UnknownArgs | null;
  setUnknownArgs: (v: UnknownArgs) => void;
  /** Approvals are switched off on this toolbox, so "Ask me first" is a refusal. */
  approvalsOff?: boolean;
  /** The rule in force has limits; see `unknownArgsFor`. */
  hadLimits?: boolean;
}) {
  const [extra, setExtra] = useState("");
  // Inputs from the schema first, then any path a rule names that the schema does not (items[].qty).
  const paths = [...new Set([...tool.args.map((a) => a.name), ...Object.keys(draft)])];
  const limitPaths = Object.keys(toArgs(draft, tool));
  const limited = limitPaths.length > 0;
  const unknown = unknownArgsFor(unknownArgs, limited, onViolation, hadLimits);
  const caught = unknown === "allow" ? [] : caughtInputs(tool, limitPaths);
  const allowAny = (path: string) => setDraft({ ...draft, [path]: { values: {}, optional: false, carried: {}, any: true } });
  const forget = (path: string) => {
    const next = { ...draft };
    delete next[path];
    setDraft(next);
  };

  const update = (path: string, fn: (d: Draft[string]) => Draft[string]) => {
    const cur = draft[path] ?? { values: {}, optional: false, carried: {} };
    setDraft({ ...draft, [path]: fn(cur) });
  };
  const setValue = (path: string, key: LimitKey, value: DraftValue | undefined) =>
    update(path, (d) => {
      const values = { ...d.values };
      if (value === undefined) delete values[key];
      else values[key] = value;
      return { ...d, values };
    });

  return (
    <div className="space-y-4">
      {paths.length === 0 && (
        <p className="rounded-2xl bg-sunken p-4 text-[13.5px] text-soft">
          This tool takes no inputs, so there is nothing to limit.
        </p>
      )}
      <ul className="space-y-3">
        {paths.map((path) => {
          const arg = tool.args.find((a) => a.name === path);
          const d = draft[path];
          const present = Object.keys(d?.values ?? {}) as LimitKey[];
          const offered = limitsFor(arg?.type).filter((k) => !present.includes(k));
          return (
            <li key={path} className="rounded-2xl border border-line p-4">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <code className="font-mono text-[13.5px] font-medium break-all">{path}</code>
                <span className="text-[12.5px] text-soft">
                  {arg?.type ?? "any type"} · {arg ? (arg.required ? "required" : "optional") : "nested input"}
                </span>
              </div>
              {arg?.description && <p className="mt-0.5 line-clamp-2 text-[12.5px] text-soft">{arg.description}</p>}

              {present.length > 0 && (
                <div className="mt-3 space-y-2.5">
                  {present.map((key) => (
                    <LimitRow
                      key={key}
                      path={path}
                      limit={key}
                      value={d!.values[key] ?? null}
                      onChange={(v) => setValue(path, key, v)}
                      onRemove={() => setValue(path, key, undefined)}
                    />
                  ))}
                </div>
              )}
              {d?.any && present.length === 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-soft">
                  Any value is let through.
                  <Button size="sm" variant="ghost" onClick={() => forget(path)}>
                    Undo
                  </Button>
                </div>
              )}
              {Object.keys(d?.carried ?? {}).length > 0 && (
                <p className="mt-2 text-[12.5px] text-soft">
                  Also kept as written in the settings file:{" "}
                  <code className="font-mono">{Object.keys(d!.carried).join(", ")}</code>
                </p>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-3">
                {offered.length > 0 && (
                  <Select<"" | LimitKey>
                    aria-label={`Add a limit to ${path}`}
                    value=""
                    className="w-56"
                    onChange={(k) => {
                      if (!k) return;
                      setValue(path, k, k === "enum" || k === "host" ? [] : k === "within" ? "" : null);
                    }}
                    options={[{ value: "", label: "Add a limit…" }, ...offered.map((k) => ({ value: k, label: LIMIT_LABEL[k] }))]}
                  />
                )}
                {present.length > 0 && arg && !arg.required && (
                  <Checkbox
                    checked={d?.optional === true}
                    onChange={(v) => update(path, (x) => ({ ...x, optional: v }))}
                    label="It's fine to leave this input out"
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Limit a nested input" className="min-w-0 flex-1 basis-56">
            <TextInput value={extra} onChange={setExtra} mono placeholder="items[].qty" onEnter={() => add()} />
          </Field>
          <Button icon="plus" disabled={extra.trim() === "" || paths.includes(extra.trim())} onClick={add}>
            Add input
          </Button>
        </div>
        <p className="mt-1.5 text-[12.5px] text-soft">For a value inside a list or object, such as items[].qty.</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="If a call breaks a limit" technical="on_violation">
          <Segmented
            label="If a call breaks a limit"
            value={onViolation}
            onChange={setOnViolation}
            options={[
              { value: "deny", label: "Block it" },
              { value: "approve", label: "Ask me" }
            ]}
          />
        </Field>
        {/* Shown once there are limits, or while a rule without any still blocks or asks. */}
        {(limited || unknown !== "allow") && (
          <Field
            label="Anything else the tool is sent"
            technical="unknown_args"
            help="Inputs your limits don't mention. Letting them through means an extra input like force: true isn't checked."
          >
            <Segmented
              label="Anything else the tool is sent"
              value={unknown}
              onChange={setUnknownArgs}
              options={[
                { value: "deny", label: "Block it" },
                { value: "approve", label: "Ask me first" },
                { value: "allow", label: "Let it through" }
              ]}
            />
          </Field>
        )}
      </div>

      {unknown === "approve" && approvalsOff && (
        <p className="text-[13px] font-medium text-warn">
          Approvals are switched off on this toolbox, so “Ask me first” means refused for now.
        </p>
      )}
      {caught.length > 0 && (unknown === "deny" || unknown === "approve") && (
        <div className="rounded-2xl bg-sunken p-4">
          <p className="text-[13px] font-semibold">What this catches</p>
          {!limited && (
            <p className="mt-1 text-[13px] text-muted">There are no limits, so every call that sends any input is caught.</p>
          )}
          <ul className="mt-2 space-y-2">
            {caught.map((c) => (
              <li key={c.name} className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                <span className={c.required ? "font-medium text-warn" : "text-muted"}>
                  <code className="font-mono">{c.name}</code> — {caughtText(c, unknown)}
                </span>
                <Button size="sm" onClick={() => allowAny(c.name)}>
                  Allow any value
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  function add() {
    const p = extra.trim();
    if (!p || paths.includes(p)) return;
    // The path is checked by the preview, which runs the same parser the gateway does.
    setDraft({ ...draft, [p]: { values: { max: null }, optional: false, carried: {} } });
    setExtra("");
  }
}

function LimitRow({
  path,
  limit,
  value,
  onChange,
  onRemove
}: {
  path: string;
  limit: LimitKey;
  value: DraftValue;
  onChange: (v: DraftValue) => void;
  onRemove: () => void;
}) {
  const label = `${LIMIT_LABEL[limit]} (${path})`;
  let control;
  if (limit === "enum" || limit === "host") {
    control = (
      <TagInput
        aria-label={label}
        value={(value as string[] | null) ?? []}
        onChange={onChange}
        placeholder={limit === "host" ? "example.com, or .example.com for every address under it" : "Type a value and press Enter"}
        validate={limit === "host" ? (h) => (/[\s/:]/.test(h) ? "Type just the website name, such as example.com" : null) : undefined}
      />
    );
  } else if (limit === "within") {
    control = (
      <TextInput
        aria-label={label}
        value={(value as string | null) ?? ""}
        onChange={onChange}
        mono
        placeholder="/Users/you/project"
      />
    );
  } else {
    control = (
      <NumberInput
        aria-label={label}
        value={(value as number | null) ?? null}
        onChange={onChange}
        min={limit === "maxLength" ? 1 : limit === "maxItems" ? 0 : undefined}
        step={limit === "maxLength" || limit === "maxItems" ? 1 : undefined}
        unit={limit === "maxLength" ? "chars" : limit === "maxItems" ? "items" : undefined}
      />
    );
  }
  return (
    <div className="grid grid-cols-[1fr_auto] items-start gap-x-2 gap-y-1 sm:grid-cols-[176px_1fr_auto] sm:items-center">
      <span className="col-span-2 text-[13px] font-semibold sm:col-span-1">{LIMIT_LABEL[limit]}</span>
      <div className="min-w-0">{control}</div>
      <IconButton icon="x" label={`Remove ${LIMIT_LABEL[limit].toLowerCase()} from ${path}`} size={34} onClick={onRemove} />
    </div>
  );
}
