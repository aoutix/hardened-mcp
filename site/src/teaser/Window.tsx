/* Window.tsx — the review console, as the hero's picture and as the app-frame's two panes.
   This is the product's own interface: the same columns, the same labels, the same rule
   attribution. The verdicts come from the table the real engine produced. */

import { useState } from "react";
import { EffectBadge, EFFECT_SOURCE, Pill, REACH } from "../console/Badge";
import { ExposureSwitch } from "../console/Switch";
import { TOOLS, verdictFor, type Tool, type PolicyId, type Posture } from "../demo/data";

const POLICY: PolicyId = "example";

/* ---- the rail and bar the console wears ------------------------------------------ */

function Chrome({ posture, count }: { posture: Posture; count: number }) {
  return (
    <div className="cw-bar">
      <span className="cw-mark" aria-hidden="true" />
      <span className="cw-name">hardened-mcp</span>
      <span className="cw-sep" aria-hidden="true">/</span>
      <span className="cw-crumb">Notes gateway</span>
      <Pill tone={REACH[posture].tone} title={REACH[posture].title}>{REACH[posture].label}</Pill>
      <span className="cw-right">
        <span className="cw-dot" aria-hidden="true" />
        {count} functions · running
      </span>
    </div>
  );
}

/* ---- the hero's picture: the Functions list, and why each one was decided ----------
   The first thing a stranger meets, so it teaches rather than reports: the rows carry no
   rule ids, and picking one answers "why" in the words someone would use out loud. */

const WHY: Record<string, string> = {
  get_note:
    "Reading a note changes nothing, so it runs without asking you.",
  create_note:
    "This one writes. It stops here and waits for you to approve the exact note it wants to create.",
  delete_note:
    "Its server labels this tool read-only. The name says delete, and the name wins, so it is refused.",
  summarize_inbox:
    "Its description tried to give your agent orders. Nobody has said what this tool does, so it cannot run.",
  frobnicate:
    "Nobody has said what this one does, and an unclassified tool is never reachable."
};

export function HeroWindow() {
  const posture: Posture = "read-only";
  const tools = TOOLS.filter((t) => !t.withheld);
  const [sel, setSel] = useState<string | null>(null);
  const picked = tools.find((t) => t.name === sel) ?? null;

  return (
    <div className="cw ui ui-panel cw--pickable" data-ui>
      <div className="hmcp" data-theme="light">
        <Chrome posture={posture} count={tools.length} />
        <div className="cw-nav" aria-hidden="true">
          <span data-on>Functions</span>
          <span>Approvals</span>
          <span>Pre-approvals</span>
          <span>Protection</span>
          <span>Audit log</span>
        </div>
        <div className="hmcp-cols" style={{ gridTemplateColumns: "minmax(0,1fr) 92px 104px" }}>
          <span>Function</span>
          <span>Permissions</span>
          <span>Exposure</span>
        </div>
        <div role="group" aria-label="The five functions this gateway exposes. Pick one to read why it was decided that way.">
          {tools.map((t) => {
            const v = verdictFor(POLICY, posture, t.localName, true);
            const cls = t.classifications[POLICY];
            return (
              <button
                key={t.localName}
                type="button"
                className="hmcp-row cw-pick"
                data-sel={t.name === sel ? "" : undefined}
                style={{ gridTemplateColumns: "minmax(0,1fr) 92px 104px" }}
                onClick={() => setSel(t.name === sel ? null : t.name)}
              >
                <span style={{ minWidth: 0, display: "block", textAlign: "left" }}>
                  <span className="mono" style={{ fontWeight: 600 }}>{t.name}</span>
                </span>
                <span><EffectBadge effect={cls.effect} /></span>
                <span>
                  <Pill tone={v.kind}>
                    {v.kind === "allow" ? "allowed" : v.kind === "approve" ? "needs approval" : "refused"}
                  </Pill>
                </span>
              </button>
            );
          })}
        </div>
        {TOOLS.filter((t) => t.withheld).map((t) => (
          <div key={t.localName} className="cw-withheld">
            <Pill tone="deny">withheld</Pill>
            <span className="mono">{t.displayName}</span>
            <span className="soft">a second name a reviewer could not tell from the first</span>
          </div>
        ))}
        {/* Idle, this reads the table for a stranger: what each column means and that the rows
            take a click. Picked, it answers. Same box either way. */}
        <div className="cw-foot cw-why" aria-live="polite">
          {picked ? (
            <div className="cw-why__answer">
              <p className="cw-why__line">
                <span className="cw-why__name mono">{picked.name}</span>
                <span>{WHY[picked.name]}</span>
              </p>
              <p className="cw-why__ask">
                <span className="cw-why__dot" aria-hidden="true" />
                Pick another row, or open the demo to watch these run.
              </p>
            </div>
          ) : (
            <div className="cw-why__guide">
              <p className="cw-why__lead">What you are looking at</p>
              <dl className="cw-why__legend">
                <div><dt>Function</dt><dd>one thing your agent can ask for</dd></div>
                <div><dt>Permissions</dt><dd>what it would do to your data</dd></div>
                <div><dt>Exposure</dt><dd>what hardened-mcp will let it do</dd></div>
              </dl>
              <p className="cw-why__ask">
                <span className="cw-why__dot" aria-hidden="true" />
                Pick any row to see why.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---- the app-frame: the list beside the open item -------------------------------- */

export function AppFrame() {
  const posture: Posture = "read-only";
  const tools = TOOLS.filter((t) => !t.withheld);
  const [sel, setSel] = useState(tools.findIndex((t) => t.injection) || 0);
  const [exposure, setExposure] = useState<Record<string, boolean>>({});
  const open = tools[sel];

  return (
    <>
      <div className="app__pane app__pane--list">
        <div className="hmcp" data-theme="light">
          <Chrome posture={posture} count={tools.length} />
          <div className="hmcp-cols" style={{ gridTemplateColumns: "minmax(0,1fr) 86px" }}>
            <span>Function</span>
            <span>Exposure</span>
          </div>
          {tools.map((t, i) => {
            const on = exposure[t.localName] !== false;
            const v = verdictFor(POLICY, posture, t.localName, on);
            const cls = t.classifications[POLICY];
            return (
              <button
                key={t.localName}
                type="button"
                className="hmcp-row cw-pick"
                data-sel={i === sel ? "" : undefined}
                style={{ gridTemplateColumns: "minmax(0,1fr) 86px" }}
                onClick={() => setSel(i)}
              >
                <span style={{ minWidth: 0, display: "block", textAlign: "left" }}>
                  <span className="mono" style={{ fontWeight: 600, display: "block" }}>{t.name}</span>
                  <span className="mono faint" style={{ fontSize: 10.5, display: "block" }}>{v.ruleId}</span>
                  <span style={{ display: "block", marginTop: 3 }}>
                    <EffectBadge effect={cls.effect} />
                  </span>
                </span>
                <span>
                  <Pill tone={on ? v.kind : "quiet"}>
                    {!on ? "switched off" : v.kind === "allow" ? "allowed" : v.kind === "approve" ? "approval" : "refused"}
                  </Pill>
                </span>
              </button>
            );
          })}
          <div className="cw-foot">
            Each row carries an exposure switch. Off means off, before any rule is weighed.
          </div>
        </div>
      </div>

      <div className="app__pane app__pane--open">
        <div className="hmcp" data-theme="light">
          <OpenItem tool={open} posture={posture} exposed={exposure[open.localName] !== false} onExposure={(n) => setExposure((e) => ({ ...e, [open.localName]: n }))} />
        </div>
      </div>
    </>
  );
}

function OpenItem({
  tool,
  posture,
  exposed,
  onExposure
}: {
  tool: Tool;
  posture: Posture;
  exposed: boolean;
  onExposure: (next: boolean) => void;
}) {
  const v = verdictFor(POLICY, posture, tool.localName, exposed);
  const cls = tool.classifications[POLICY];

  return (
    <div className="cw-open">
      <header>
        <span className="mono cw-open__name">{tool.name}</span>
        <Pill tone={exposed ? v.kind : "quiet"}>
          {!exposed ? "switched off" : v.kind === "allow" ? "allowed" : v.kind === "approve" ? "needs approval" : "refused"}
        </Pill>
        <span className="cw-open__up">on {tool.upstream}</span>
      </header>

      <div className="cw-open__tabs" aria-hidden="true">
        <span data-on>configuration</span><span>schema</span><span>activity</span>
      </div>

      <div className="cw-open__body">
        <div>
          <div className="label">What the upstream said</div>
          <pre className="hmcp-args">{tool.rawDescription}</pre>
        </div>

        {tool.injection ? (
          <>
            <div>
              <div className="label">What the model was told instead</div>
              <pre className="hmcp-args">{tool.advertisedDescription}</pre>
            </div>
            <div className="hmcp-banner" data-tone="bad">
              <span aria-hidden="true" style={{ fontWeight: 600 }}>!</span>
              <span>
                HMCP005 — the upstream text {tool.injection.map((i) => i.label).join(", and ")}.
                Replaced before the agent read it.
              </span>
            </div>
          </>
        ) : (
          <div>
            <div className="label">What the model was told</div>
            <pre className="hmcp-args">{tool.advertisedDescription}</pre>
          </div>
        )}

        <div>
          <div className="label">How its effect was classified</div>
          <div className="soft">
            {cls.effect ?? "unclassified"} — {EFFECT_SOURCE[cls.source]}
          </div>
          {"readOnlyHint" in tool.annotations && (
            <div className="soft" style={{ marginTop: 3 }}>
              The server declares <span className="mono">readOnlyHint: {String(tool.annotations.readOnlyHint)}</span>.
              {cls.effect === "destructive" && " A hint that makes a tool look safer is a claim by the party being gated, so the name wins."}
            </div>
          )}
        </div>

        <div>
          <div className="label">Verdict right now</div>
          <div className="soft" style={{ marginBottom: 6 }}>
            <span className="mono">{v.ruleId}</span> — {v.reason}
          </div>
          <ExposureSwitch on={exposed} effect={cls.effect} name={tool.name} onChange={onExposure} />
        </div>
      </div>
    </div>
  );
}
