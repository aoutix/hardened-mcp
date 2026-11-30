import { useId, useMemo, useState } from "react";
import type { ServerProtection, ToolProtection } from "../../api";
import { Button, Card, EffectIcon, EmptyState, Icon, LinkButton, Pill, Skeleton, cx } from "../../kit";
import { idWorthShowing } from "../../lib/server-name";
import { useServerName } from "../../shell/PageContext";
import { toolWords } from "../approvals/plain";
import type { ExposureControl } from "./exposure";
import { isStopped, simpleView, statusTone, toolStatus, type SimpleGroup, type StatusContext } from "./simple-words";
import { FLAG_ICON, Flags, SwitchButton, TILE } from "./ToolList";

/**
 * The Tools page for people who don't think in tool names: one card per
 * connected server, one sentence on why its tools are as they are, then the
 * tools sorted by what they do.
 *
 * Groups start closed, because the sentence and the group lines already answer
 * "what can my AI do here?"; opening one is for finding a particular tool. Two
 * things open a group by itself: a search (or its matches would be hidden
 * behind a click), and a tool in it with a serious warning, such as hidden
 * instructions, which nobody should have to go looking for. Closed groups keep
 * their rows in the page (hidden), so the browser's own find still has them.
 */
export function SimpleTools({
  protection,
  tools,
  query,
  onClearQuery,
  changed,
  selected,
  onOpen,
  exposure,
  configured,
  withheld,
  connectionsHref,
  onPosture
}: {
  protection: ServerProtection | null;
  tools: ToolProtection[];
  query: string;
  onClearQuery: () => void;
  changed: Set<string>;
  selected: string | null;
  onOpen: (name: string) => void;
  exposure: ExposureControl;
  /** The servers this toolbox is set up with, so one that listed nothing still gets a card. */
  configured: readonly string[];
  /** Changed tools the toolbox keeps from the AI until someone accepts them. */
  withheld: ReadonlySet<string>;
  connectionsHref: string;
  /** Opens the setting for tools nobody has said anything about. */
  onPosture: () => void;
}) {
  // Only what someone opened or closed by hand; everything else follows the defaults above.
  const [folded, setFolded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const stance = protection?.defaults.mode ?? null;
  const observe = protection?.enforcement === "observe";
  const approvalsOff = protection?.approvals?.mode === "deny";
  const status = useMemo<StatusContext>(() => ({ observe, approvalsOff, withheld }), [observe, approvalsOff, withheld]);
  const nameOf = useServerName();
  const servers = useMemo(
    () => simpleView(tools, query, { stance, ...status }, configured, changed, nameOf),
    [tools, query, stance, status, configured, changed, nameOf]
  );

  if (!protection) {
    return (
      <Card>
        <div className="space-y-5" aria-busy>
          <Skeleton lines={2} />
          <Skeleton lines={3} />
        </div>
      </Card>
    );
  }
  if (tools.length === 0) {
    return (
      <Card>
        <EmptyState icon="tool" title="No tools yet">
          {protection.surface.neverPublished
            ? "Start the toolbox once and the tools its connected servers offer will appear here."
            : "The connected servers on this toolbox don't offer any tools."}
        </EmptyState>
      </Card>
    );
  }
  if (servers.length === 0) {
    return (
      <Card>
        <EmptyState icon="search" title="No tools match" compact actions={<Button onClick={onClearQuery}>Clear search</Button>}>
          Nothing on this toolbox matches what you typed.
        </EmptyState>
      </Card>
    );
  }

  const searching = query.trim() !== "";

  return (
    <div className="space-y-5">
      {servers.map((s) => (
        <Card
          key={s.name}
          title={
            <span className="inline-flex items-center gap-2">
              <Icon name="server" size={20} className="text-soft" />
              {s.label}
              {idWorthShowing(s.name, s.label) && <span className="font-mono text-[12px] font-normal text-soft">{s.name}</span>}
            </span>
          }
        >
          {s.groups.length === 0 ? (
            <p className="text-[14.5px] text-muted">
              No tools listed yet. If it should have some, it may not have connected:{" "}
              <a href={connectionsHref} className="font-semibold underline underline-offset-2">
                check it on Connections
              </a>
              .
            </p>
          ) : (
            <>
              <p className="text-[14.5px] text-muted">{s.why}</p>
              <ul className="mt-3 divide-y divide-faint">
                {s.groups.map((g) => {
                  const key = `${s.name}\n${g.key}`;
                  const open = searching || (folded.get(key) ?? g.urgent);
                  return (
                    <GroupRow
                      key={g.key}
                      group={g}
                      open={open}
                      forced={searching}
                      onToggle={() => setFolded((prev) => new Map(prev).set(key, !open))}
                      changed={changed}
                      selected={selected}
                      onOpen={onOpen}
                      exposure={exposure}
                      status={status}
                      onPosture={onPosture}
                    />
                  );
                })}
              </ul>
            </>
          )}
        </Card>
      ))}
    </div>
  );
}

function GroupRow({
  group,
  open,
  forced,
  onToggle,
  changed,
  selected,
  onOpen,
  exposure,
  status,
  onPosture
}: {
  group: SimpleGroup;
  open: boolean;
  /** Held open by a search, so the toggle would do nothing until it is cleared. */
  forced: boolean;
  onToggle: () => void;
  changed: Set<string>;
  selected: string | null;
  onOpen: (name: string) => void;
  exposure: ExposureControl;
  status: StatusContext;
  onPosture: () => void;
}) {
  const listId = useId();
  const effect = group.key === "read" || group.key === "write" || group.key === "destructive" ? group.key : null;
  return (
    <li className="py-1">
      <div className="-mx-3 flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          disabled={forced}
          aria-controls={listId}
          title={forced ? "Every group is open while you search. Clear the search to fold them." : undefined}
          onClick={onToggle}
          className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl px-3 py-3 text-left transition-colors enabled:hover:bg-faint/70"
        >
          <Icon name="chevron" size={18} className={cx("shrink-0 text-soft transition-transform", !open && "-rotate-90")} />
          <span className={cx("grid h-9 w-9 shrink-0 place-items-center rounded-full", TILE[effect ?? "unknown"])}>
            {group.key === "off" ? <Icon name="power" size={16} className="text-soft" /> : <EffectIcon effect={effect} />}
          </span>
          <span className="font-semibold text-ink">{group.label}</span>
          <span className="tnum text-[13px] text-soft">{group.count}</span>
          <span className="basis-full pl-[66px] text-[13.5px] text-muted sm:ml-auto sm:basis-auto sm:pl-0 sm:text-right">
            {group.status}
          </span>
          {group.flags.length > 0 && (
            <span className="flex basis-full flex-wrap gap-1.5 pl-[66px]">
              {group.flags.map((f) => (
                <Pill key={f.key} tone={f.tone} icon={FLAG_ICON[f.key]} className="py-0 text-[11.5px]">
                  {f.text}
                </Pill>
              ))}
            </span>
          )}
        </button>
        {group.key === "unsure" && (
          <Button size="sm" variant="ghost" onClick={onPosture} aria-label="Change what happens to tools we're not sure about">
            Change
          </Button>
        )}
      </div>
      <ul id={listId} hidden={!open} className="mb-2 divide-y divide-faint pl-8">
        {group.tools.map((t) => (
          <ToolRow
            key={t.name}
            tool={t}
            changed={changed.has(t.name)}
            selected={selected === t.name}
            onOpen={() => onOpen(t.name)}
            exposure={exposure}
            status={status}
          />
        ))}
      </ul>
    </li>
  );
}

const TONE_TEXT: Record<ReturnType<typeof statusTone>, string> = {
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-bad",
  soft: "text-soft"
};

/**
 * One tool: its name in words, the code name underneath for anyone matching
 * it against a log, and what happens when it is called.
 *
 * A tool whose calls can't get through today gets "Change" (its drawer)
 * instead of a "Turn off" that would do nothing a reader could see. While the
 * toolbox only watches, every call runs, so every tool that is on keeps its
 * switch: it is the one control that works in that mode.
 */
function ToolRow({
  tool,
  changed,
  selected,
  onOpen,
  exposure,
  status
}: {
  tool: ToolProtection;
  changed: boolean;
  selected: boolean;
  onOpen: () => void;
  exposure: ExposureControl;
  status: StatusContext;
}) {
  const label = toolWords(tool.name).label;
  return (
    <li
      onClick={onOpen}
      className={cx(
        "-mx-3 flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl px-3 py-3 transition-colors hover:bg-faint/70 sm:flex-nowrap",
        selected && "bg-faint"
      )}
    >
      <div className="min-w-0 flex-1 basis-full sm:basis-auto">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          className="max-w-full truncate rounded text-left text-[14.5px] font-medium text-ink hover:underline"
          aria-label={`Open ${label} (${tool.name})`}
        >
          {label}
        </button>
        <span className="block truncate font-mono text-[12px] text-soft">{tool.name}</span>
        <Flags tool={tool} changed={changed} />
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className={cx("text-[13.5px] font-semibold", TONE_TEXT[statusTone(tool, status)])}>{toolStatus(tool, status)}</span>
        {isStopped(tool, status) ? (
          <Button
            size="sm"
            variant="ghost"
            icon="sliders"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            aria-label={`Change what ${label} may do`}
            title={tool.name}
            className="justify-center sm:w-[104px]"
          >
            Change
          </Button>
        ) : (
          <SwitchButton tool={tool} exposure={exposure} />
        )}
      </div>
    </li>
  );
}
