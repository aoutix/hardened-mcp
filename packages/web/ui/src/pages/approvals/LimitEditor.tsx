import { Button, IconButton, Select, TagInput, TextInput, type Option } from "../../kit";

/*
 * Input limits for a pre-approval, in plain words.
 *
 * The same vocabulary policy rules use, minus the regular-expression
 * `pattern`, which the console never writes. Each row is one limit on one
 * input; rows naming the same input are merged into one constraint.
 */

export type LimitKind = "max" | "min" | "enum" | "maxLength" | "maxItems" | "within" | "host";

export interface LimitRow {
  arg: string;
  kind: LimitKind;
  value: string;
  values: string[];
}

const KINDS: Option<LimitKind>[] = [
  { value: "max", label: "is at most" },
  { value: "min", label: "is at least" },
  { value: "enum", label: "is one of" },
  { value: "maxLength", label: "has at most N characters" },
  { value: "maxItems", label: "has at most N items" },
  { value: "within", label: "is a path inside the folder" },
  { value: "host", label: "is a web address on" }
];

export const newLimit = (arg = ""): LimitRow => ({ arg, kind: "max", value: "", values: [] });

/** A typed value for "one of", using the input's declared type when it is known. */
function typed(text: string, type: string | undefined): string | number | boolean {
  if (type === "number" || type === "integer") {
    const n = Number(text);
    return Number.isFinite(n) ? n : text;
  }
  if (type === "boolean") return text === "true" ? true : text === "false" ? false : text;
  if (type === "string") return text;
  if (text === "true" || text === "false") return text === "true";
  const n = Number(text);
  return text.trim() !== "" && Number.isFinite(n) ? n : text;
}

/**
 * Turns the rows into `constraints`, or names the first row that cannot be
 * sent. A half-filled row is an error rather than skipped: dropping it would
 * save a pre-approval wider than the one on screen.
 */
export function buildLimits(
  rows: LimitRow[],
  types: Record<string, string> = {}
): { constraints: Record<string, Record<string, unknown>>; error: string | null } {
  const constraints: Record<string, Record<string, unknown>> = {};
  for (const r of rows) {
    const arg = r.arg.trim();
    if (!arg) return { constraints, error: "Each limit needs the name of an input." };
    const c = (constraints[arg] ??= {});
    const n = Number(r.value);
    const num = r.value.trim() !== "" && Number.isFinite(n);
    switch (r.kind) {
      case "max":
      case "min":
        if (!num) return { constraints, error: `Give a number for the limit on ${arg}.` };
        c[r.kind] = n;
        break;
      case "maxLength":
      case "maxItems":
        if (!num || !Number.isInteger(n) || n < (r.kind === "maxLength" ? 1 : 0)) {
          return { constraints, error: `Give a whole number for the limit on ${arg}.` };
        }
        c[r.kind] = n;
        break;
      case "enum":
        if (r.values.length === 0) return { constraints, error: `List at least one allowed value for ${arg}.` };
        c["enum"] = r.values.map((v) => typed(v, types[arg]));
        break;
      case "within":
        if (!/^(\/|[a-zA-Z]:[\\/])/.test(r.value.trim())) {
          return { constraints, error: `The folder for ${arg} must be a full path, starting with /.` };
        }
        c["within"] = r.value.trim();
        break;
      case "host":
        if (r.values.length === 0) return { constraints, error: `List at least one website for ${arg}.` };
        c["host"] = r.values;
        break;
    }
  }
  return { constraints, error: null };
}

export function LimitEditor({
  rows,
  onChange,
  argNames,
  disabled
}: {
  rows: LimitRow[];
  onChange: (rows: LimitRow[]) => void;
  /** The chosen tool's inputs, when one tool is chosen; otherwise names are typed. */
  argNames: string[] | null;
  disabled?: boolean;
}) {
  const update = (i: number, patch: Partial<LimitRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-3">
      {rows.map((r, i) => (
        <div key={i} className="grid gap-2 rounded-2xl border border-line p-3 sm:grid-cols-[minmax(0,9rem)_minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-start">
          {argNames && argNames.length > 0 ? (
            <Select
              aria-label={`Input for limit ${i + 1}`}
              value={r.arg}
              onChange={(v) => update(i, { arg: v })}
              disabled={disabled}
              options={[{ value: "", label: "Choose input" }, ...argNames.map((n) => ({ value: n, label: n }))]}
            />
          ) : (
            <TextInput aria-label={`Input for limit ${i + 1}`} value={r.arg} onChange={(v) => update(i, { arg: v })} placeholder="input name" mono disabled={disabled} />
          )}
          <Select aria-label={`Kind of limit ${i + 1}`} value={r.kind} onChange={(v) => update(i, { kind: v })} options={KINDS} disabled={disabled} />
          {r.kind === "enum" || r.kind === "host" ? (
            <TagInput
              aria-label={`Allowed values for limit ${i + 1}`}
              value={r.values}
              onChange={(v) => update(i, { values: v })}
              placeholder={r.kind === "host" ? "example.com, then Enter" : "a value, then Enter"}
              disabled={disabled}
            />
          ) : (
            <TextInput
              aria-label={`Value for limit ${i + 1}`}
              value={r.value}
              onChange={(v) => update(i, { value: v })}
              placeholder={r.kind === "within" ? "/home/me/projects" : "a number"}
              mono={r.kind === "within"}
              disabled={disabled}
            />
          )}
          <IconButton icon="trash" label={`Remove limit ${i + 1}`} size={40} onClick={() => onChange(rows.filter((_, j) => j !== i))} disabled={disabled} />
        </div>
      ))}
      <Button size="sm" variant="secondary" icon="plus" onClick={() => onChange([...rows, newLimit(argNames?.length === 1 ? argNames[0] : "")])} disabled={disabled}>
        Add input limit
      </Button>
    </div>
  );
}
