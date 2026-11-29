import type { ToolProtection } from "../../api";
import { EFFECT } from "../../copy";
import { Button, EffectIcon, Icon, Pill, VerdictPill, cx } from "../../kit";
import type { ExposureControl } from "./exposure";
import { bucketOf, effectOf, flagsOf, type FlagKey } from "./model";

/**
 * The tool list, in the reference's "Project" list style: a tile, a name with
 * a muted line, the verdict and one quick action.
 *
 * The row itself is not a button, because it holds one (the switch). The
 * tool's name is the focusable control that opens the drawer; a click
 * anywhere else on the row does the same for a pointer.
 */
export function ToolList({
  tools,
  changed,
  selected,
  onOpen,
  exposure
}: {
  tools: ToolProtection[];
  changed: Set<string>;
  selected: string | null;
  onOpen: (name: string) => void;
  exposure: ExposureControl;
}) {
  return (
    <ul className="divide-y divide-faint">
      {tools.map((t) => (
        <ToolRow
          key={t.name}
          tool={t}
          changed={changed.has(t.name)}
          selected={selected === t.name}
          onOpen={() => onOpen(t.name)}
          exposure={exposure}
        />
      ))}
    </ul>
  );
}

/** The round tile behind a tool's icon, coloured by what it does. Shared with the simple view. */
export const TILE: Record<string, string> = {
  read: "bg-ok-tint",
  write: "bg-warn-tint",
  destructive: "bg-bad-tint",
  unknown: "bg-sunken"
};

function ToolRow({
  tool,
  changed,
  selected,
  onOpen,
  exposure
}: {
  tool: ToolProtection;
  changed: boolean;
  selected: boolean;
  onOpen: () => void;
  exposure: ExposureControl;
}) {
  const bucket = bucketOf(tool);
  const effect = effectOf(tool);
  const off = tool.exposure.disabled;

  return (
    <li
      onClick={onOpen}
      className={cx(
        "-mx-3 flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl px-3 py-3.5 transition-colors hover:bg-faint/70 sm:flex-nowrap",
        selected && "bg-faint"
      )}
    >
      <span
        className={cx("grid h-11 w-11 shrink-0 place-items-center rounded-full", TILE[effect ?? "unknown"], off && "opacity-50")}
        title={EFFECT[effect ?? "unknown"].label}
      >
        <EffectIcon effect={effect} />
      </span>

      <div className={cx("min-w-0 flex-1 basis-[calc(100%-64px)] sm:basis-auto", off && "opacity-70")}>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            className="max-w-full truncate rounded font-mono text-[14px] font-medium text-ink hover:underline"
            aria-label={`Open ${tool.name}`}
          >
            {tool.name}
          </button>
          <span className="truncate text-[12.5px] text-soft">on {tool.upstream}</span>
        </div>
        <p className="mt-0.5 line-clamp-1 text-[13px] text-soft">
          {shownDescription(tool.description) || <span className="italic">No description</span>}
        </p>
        <Flags tool={tool} changed={changed} />
      </div>

      <div className="ml-[60px] flex min-w-0 flex-wrap items-center gap-2 sm:ml-0 sm:shrink-0 sm:flex-nowrap">
        {bucket === "off" ? (
          <Pill tone="neutral" icon="power">
            Turned off
          </Pill>
        ) : bucket === "unlabelled" ? (
          <Pill tone={tool.verdict.kind === "approve" ? "warn" : "bad"} icon="help" title="Nobody has said what this tool does yet">
            {tool.verdict.kind === "approve" ? "Not labelled · asks" : "Not labelled · blocked"}
          </Pill>
        ) : (
          <VerdictPill decision={tool.verdict.kind} />
        )}
        <SwitchButton tool={tool} exposure={exposure} />
      </div>
    </li>
  );
}

/**
 * The quick on/off switch on a row. Shared with the simple view, so both lists
 * go through the one exposure control and its confirmation rule.
 */
export function SwitchButton({ tool, exposure }: { tool: ToolProtection; exposure: ExposureControl }) {
  const off = tool.exposure.disabled;
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="power"
      loading={exposure.busy(tool.name)}
      disabled={exposure.blocked !== null}
      title={exposure.blocked ?? undefined}
      onClick={(e) => {
        e.stopPropagation();
        exposure.set(tool, !off);
      }}
      aria-label={`${off ? "Turn on" : "Turn off"} ${tool.name}`}
      className="justify-center sm:w-[104px]"
    >
      {off ? "Turn on" : "Turn off"}
    </Button>
  );
}

/** Each flag's icon. Shared with the simple view's group line. */
export const FLAG_ICON: Record<FlagKey, Parameters<typeof Icon>[0]["name"]> = {
  changed: "refresh",
  inj: "warning",
  unreach: "lock",
  bounds: "sliders",
  unbounded: "info",
  grant: "key"
};

/**
 * The few facts worth a second look, said in words. The long form is in the
 * drawer. Shared with the simple view, so a flag means the same in both.
 */
export function Flags({ tool, changed }: { tool: ToolProtection; changed: boolean }) {
  const flags = flagsOf(tool, changed);
  if (flags.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {flags.map((f) => (
        <Pill key={f.key} tone={f.tone} icon={FLAG_ICON[f.key]} className="py-0 text-[11.5px]">
          {f.text}
        </Pill>
      ))}
    </div>
  );
}

/**
 * The description the AI sees, with the gateway's own replacement text put in
 * plain words. When a description carried hidden instructions the gateway
 * swaps in a fixed marker; the original is in the tool's drawer.
 */
function shownDescription(d: string): string {
  const withheld = /^\[description withheld by hmcp-gateway: it contained text that ([^\]]+)\]/.exec(d);
  return withheld ? `Description hidden from your AI: it contained text that ${withheld[1]}.` : d;
}
