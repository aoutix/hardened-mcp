import { useState } from "react";
import type { ToolProtection } from "../../api";
import { Button, Checkbox, Field, IconButton, NumberInput, Segmented, Select, TagInput, TextInput } from "../../kit";
import { LIMIT_LABEL, limitsFor, type Limit, type LimitKey } from "./model";

/**
 * The limits editor's own state.
 *
 * A limit someone has added but not filled in yet has to exist (so its box
 * stays on screen) without being sent, so values here may be null or empty,
 * and `toArgs` drops those. Keys this editor does not offer but the server
 * accepts (`sum_max`, `count_max`, `const`) ride along in `carried` untouched,
 * so editing a rule never quietly removes a limit somebody wrote by hand.
 */
export type DraftValue = number | string | string[] | null;
export type Draft = Record<string, { values: Partial<Record<LimitKey, DraftValue>>; optional: boolean; carried: Limit }>;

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
    out[path] = { values, optional: c.optional === true, carried };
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

/** The `args` to send. An input with nothing filled in is left out. */
export function toArgs(draft: Draft, tool: ToolProtection): Record<string, Limit> {
  const out: Record<string, Limit> = {};
  for (const [path, d] of Object.entries(draft)) {
    const type = tool.args.find((a) => a.name === path)?.type;
    const c: Record<string, unknown> = { ...d.carried };
    for (const [k, v] of Object.entries(d.values)) {
      if (isEmpty(v)) continue;
      c[k] = k === "enum" ? castEnum(v as string[], type) : k === "within" ? (v as string).trim() : v;
    }
    if (Object.keys(c).length === 0) continue;
    if (d.optional) c["optional"] = true;
    out[path] = c as Limit;
  }
  return out;
}

export function LimitsEditor({
  tool,
  draft,
  setDraft,
  onViolation,
  setOnViolation,
  unknownArgs,
  setUnknownArgs
}: {
  tool: ToolProtection;
  draft: Draft;
  setDraft: (d: Draft) => void;
  onViolation: "deny" | "approve";
  setOnViolation: (v: "deny" | "approve") => void;
  unknownArgs: "allow" | "deny" | "approve";
  setUnknownArgs: (v: "allow" | "deny" | "approve") => void;
}) {
  const [extra, setExtra] = useState("");
  // Inputs from the schema first, then any path a rule names that the schema does not (items[].qty).
  const paths = [...new Set([...tool.args.map((a) => a.name), ...Object.keys(draft)])];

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
        <Field label="Inputs no limit mentions" technical="unknown_args">
          <Segmented
            label="Inputs no limit mentions"
            value={unknownArgs}
            onChange={setUnknownArgs}
            options={[
              { value: "allow", label: "Allow" },
              { value: "approve", label: "Ask me" },
              { value: "deny", label: "Block" }
            ]}
          />
        </Field>
      </div>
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
