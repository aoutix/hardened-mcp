import type { RedactionMeta } from "../../api";
import { Banner, Help, Icon, Pill } from "../../kit";

/*
 * The arguments of a held call, as the record has them.
 *
 * Approving releases exactly these, so the reviewer has to be able to read
 * them: a key/value list rather than a JSON blob, with every hidden or cut
 * value marked and explained, because "[redacted:key]" alone reads like the
 * agent sent that text.
 */

const REDACTED = /^\[redacted:([^\]]+)\]$/;
const CUT_STRING = /…\[truncated (\d+) chars\]$/;
const CUT_ITEMS = /^\[truncated (\d+) items\]$/;

type Marker = "key" | "pattern" | "circular" | "max-depth" | "chars" | "items";

function markerOf(value: unknown): Marker | null {
  if (typeof value !== "string") return null;
  const r = REDACTED.exec(value);
  if (r) return r[1] === "key" || r[1] === "circular" || r[1] === "max-depth" ? (r[1] as Marker) : "pattern";
  if (CUT_STRING.test(value)) return "chars";
  if (CUT_ITEMS.test(value)) return "items";
  return null;
}

/** Every marker anywhere inside a value, for the legend. */
function collect(value: unknown, into: Set<Marker>, depth = 0) {
  if (depth > 20) return;
  const m = markerOf(value);
  if (m) into.add(m);
  if (Array.isArray(value)) value.forEach((v) => collect(v, into, depth + 1));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => collect(v, into, depth + 1));
}

const SERVER_MARKER: Record<Marker, string> = {
  key: "[redacted:key]",
  pattern: "[redacted:<pattern>]",
  circular: "[redacted:circular]",
  "max-depth": "[redacted:max-depth]",
  chars: "…[truncated N chars]",
  items: "[truncated N items]"
};

const SHORT: Record<Marker, string> = {
  key: "Hidden",
  pattern: "Hidden",
  circular: "Hidden",
  "max-depth": "Hidden",
  chars: "Cut short",
  items: "Cut short"
};

export function ArgsList({ args, error, meta }: { args: unknown; error: string | null; meta: RedactionMeta | null }) {
  const used = new Set<Marker>();
  collect(args, used);
  const meaning = (m: Marker) => meta?.markers.find((x) => x.marker === SERVER_MARKER[m])?.meaning;

  const entries =
    args && typeof args === "object" && !Array.isArray(args) ? Object.entries(args as Record<string, unknown>) : null;

  return (
    <div className="space-y-3">
      {error && (
        <Banner tone="warn" title="Some inputs could not be read back">
          {error}
        </Banner>
      )}
      {entries === null ? (
        args === null || args === undefined ? (
          !error && <p className="text-[13.5px] text-soft">The inputs were not recorded.</p>
        ) : (
          <Value value={args} meaning={meaning} />
        )
      ) : entries.length === 0 ? (
        <p className="text-[13.5px] text-soft">This call sent no inputs.</p>
      ) : (
        <dl className="divide-y divide-faint overflow-hidden rounded-2xl bg-sunken/60">
          {entries.map(([key, value]) => (
            <div key={key} className="grid gap-1 px-4 py-2.5 sm:grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)] sm:gap-4">
              <dt className="mono pt-px text-[12.5px] break-all text-soft">{key}</dt>
              <dd className="min-w-0">
                <Value value={value} meaning={meaning} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {used.size > 0 && (
        <div className="flex gap-2 text-[12.5px] text-soft">
          <Icon name="eye-off" size={15} className="mt-0.5 shrink-0" />
          <div className="min-w-0 space-y-0.5">
            <p className="flex items-center gap-1.5 font-medium text-muted">
              Some values are hidden or cut short in the record <Help term="redaction" />
            </p>
            {[...used].map((m) => (
              <p key={m}>
                <code className="mono text-[11.5px]">{SERVER_MARKER[m]}</code>: {meaning(m) ?? "not shown in full"}
              </p>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Value({ value, meaning }: { value: unknown; meaning: (m: Marker) => string | undefined }) {
  const m = markerOf(value);
  if (m && m !== "chars") {
    return (
      <Pill tone="neutral" icon="eye-off" title={meaning(m)}>
        {SHORT[m]}
      </Pill>
    );
  }
  if (typeof value === "string") {
    const cut = CUT_STRING.exec(value);
    const text = cut ? value.slice(0, cut.index) : value;
    return (
      <p className="scrollbar-thin max-h-40 overflow-y-auto text-[13.5px] break-words whitespace-pre-wrap">
        {text === "" ? <span className="text-soft">(empty)</span> : text}
        {cut && (
          <Pill tone="neutral" className="ml-1.5 align-middle" title={meaning("chars")}>
            {cut[1]} more characters not recorded
          </Pill>
        )}
      </p>
    );
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return <span className="mono text-[13px]">{String(value)}</span>;
  }
  return (
    <pre className="scrollbar-thin mono max-h-48 overflow-auto rounded-xl bg-surface px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap break-words">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
