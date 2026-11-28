import { useEffect, useState } from "react";
import type { ProbeOutcome, ProbeTool, ProbeVerdict } from "../../api/onboarding";
import { DECISION, EFFECT } from "../../copy";
import { Button, EffectIcon, Icon, Spinner, VerdictPill, breakAtUnderscores, cx } from "../../kit";
import { SubHead } from "../connections/shared";
import { toolWords } from "../approvals/plain";
import { VERDICT_DECISION, groupTools, testProgressWords, testSummary, worthALook } from "./model";

/** The words that change while Test it runs. */
export function Testing({ transport }: { transport: "stdio" | "http" }) {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <div role="status" aria-live="polite" className="flex flex-col items-center gap-4 py-12 text-center">
      <span className="grid h-14 w-14 place-items-center rounded-full bg-ok-tint text-ok">
        <Spinner size={26} />
      </span>
      <div>
        <p className="text-[17px] font-medium">{testProgressWords(secs, transport)}</p>
        <p className="mt-1 text-[13.5px] text-soft">
          Nothing is saved yet. {secs > 2 && <span className="tnum">({secs} s)</span>}
        </p>
      </div>
    </div>
  );
}

const ORDER: ProbeVerdict[] = ["run", "ask", "blocked"];
const VERDICT_EXPLAIN: Record<ProbeVerdict, string> = {
  run: "Your AI can use these without asking.",
  ask: "Once protection is on, each use waits until you say yes.",
  blocked: "Once protection is on, your AI can't use these."
};

/** What Test it found: tools grouped by what will happen to them, and anything worth a look. */
export function TestResults({
  outcome,
  name,
  watching,
  keyUnchecked
}: {
  outcome: ProbeOutcome;
  name: string;
  /** The toolbox only watches (protection is off): everything runs for now. Null when not known. */
  watching?: boolean | null;
  /** It has a key that listing the tools didn't need, and no check call tried it. */
  keyUnchecked?: boolean;
}) {
  const g = groupTools(outcome);
  const look = worthALook(outcome);
  const groups = ORDER.filter((v) => g[v].length > 0);
  return (
    <div className="flex flex-col gap-6">
      <div role="status" className="flex items-center gap-3 rounded-[18px] bg-ok-tint p-4">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-surface text-ok">
          <Icon name="check" size={20} strokeWidth={2.2} />
        </span>
        <span className="min-w-0">
          <span className="block text-[15px] font-semibold">{keyUnchecked ? `${name} started` : `${name} works`}</span>
          <span className="block text-[13.5px] text-muted">
            {testSummary(outcome)}
            {keyUnchecked && " Your key is checked the first time your AI uses it."}
          </span>
        </span>
      </div>

      {g.offered > 0 && (
        <section>
          <SubHead
            sub={
              watching
                ? "What happens when your AI uses each tool once protection is on. Right now your toolbox only watches, so everything runs and is written down. You can change any of this later on the Tools page."
                : watching === false
                  ? "What happens when your AI uses each tool. Protection is on. You can change any of this later on the Tools page."
                  : "What happens when your AI uses each tool once protection is on. You can change any of this later on the Tools page."
            }
          >
            What your AI can do
          </SubHead>
          {/* One group takes the whole row, so tool names are never cut to "read_fi…" (UT3/UT4). */}
          <div className={cx("grid gap-3", groups.length === 2 ? "md:grid-cols-2" : groups.length >= 3 ? "lg:grid-cols-3 md:grid-cols-2" : "")}>
            {groups.map((v) => (
              <Group key={v} verdict={v} tools={g[v]} wide={groups.length === 1} />
            ))}
          </div>
        </section>
      )}

      {(look.lines.length > 0 || look.quiet) && (
        <section>
          <SubHead>{look.lines.length > 0 ? "Please check" : "Note"}</SubHead>
          <ul className="flex flex-col gap-2 text-[13.5px]">
            {look.lines.map((l, i) => (
              <li key={i} className={cx("flex gap-2 rounded-2xl p-3", l.tone === "warn" ? "bg-warn-tint" : "border border-line")}>
                <Icon
                  name={l.text.startsWith("Won't be offered") ? "eye-off" : "warning"}
                  size={17}
                  className={cx("mt-0.5 shrink-0", l.tone === "warn" ? "text-warn" : "text-soft")}
                />
                <span className="min-w-0">
                  {l.tool && <code className="mono mr-1 font-semibold">{l.tool}</code>}
                  {l.text}
                  {l.technical && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-[12.5px] text-soft select-none">Details</summary>
                      <p className="mono mt-1 text-[12px] break-words text-soft">{l.technical}</p>
                    </details>
                  )}
                </span>
              </li>
            ))}
            {look.quiet && (
              <li className="rounded-2xl border border-line p-3 text-muted">
                <details>
                  <summary className="cursor-pointer select-none">
                    {look.quiet.text} <span className="text-soft underline">Details</span>
                  </summary>
                  <ul className="mt-2 flex max-h-64 flex-col gap-1 overflow-auto text-[12px] text-soft">
                    {look.quiet.details.map((d, i) => (
                      <li key={i} className="mono break-words">
                        {d.tool && <span className="font-semibold">{d.tool}: </span>}
                        {d.text}
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}

function Group({ verdict, tools, wide }: { verdict: ProbeVerdict; tools: ProbeTool[]; wide?: boolean }) {
  const [all, setAll] = useState(tools.length <= 8);
  const shown = all ? tools : tools.slice(0, 8);
  const decision = VERDICT_DECISION[verdict];
  return (
    <div className="rounded-[18px] border border-line p-4">
      <div className="flex items-center gap-2">
        <VerdictPill decision={decision} />
        <span className="tnum text-[13px] text-soft">{tools.length}</span>
      </div>
      <p className="mt-1.5 mb-2 text-[12.5px] text-soft">{VERDICT_EXPLAIN[verdict]}</p>
      <ul className={cx("grid", wide && "sm:grid-cols-2 sm:gap-x-6")} aria-label={DECISION[decision].label}>
        {shown.map((t) => (
          <li key={t.name} className="flex items-center gap-2 border-b border-faint py-1.5 last:border-b-0">
            <EffectIcon effect={t.effect} />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] [overflow-wrap:anywhere]" title={t.description ? `${t.name}: ${t.description}` : t.name}>
                {t.title ?? toolWords(t.name).label}
              </span>
            </span>
            <span className="sr-only">{EFFECT[t.effect]?.label}</span>
            {t.packRule && (
              <span className="shrink-0 text-[11.5px] text-muted" title="Decided by a ready-made rule for this server">
                Ready-made rule
              </span>
            )}
          </li>
        ))}
      </ul>
      {!all && (
        <Button size="sm" variant="ghost" className="mt-1" onClick={() => setAll(true)}>
          Show all {tools.length}
        </Button>
      )}
      {/* The names the server itself uses, for anyone matching them to its documentation (UT1 #10). */}
      <details className="mt-2 text-[12px] text-soft">
        <summary className="cursor-pointer select-none">Details</summary>
        <p className="mt-1">
          The server's own names:{" "}
          {tools.map((t, i) => (
            <span key={t.name}>
              {i > 0 && ", "}
              <code className="mono break-normal">{breakAtUnderscores(t.name)}</code>
            </span>
          ))}
        </p>
      </details>
    </div>
  );
}
