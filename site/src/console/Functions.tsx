/* Functions.tsx — the console's Functions page, in the grid the product uses:
   Function | Authentication | Permissions | Exposure.

   The page's own idea is that exposure and verdict are different things. A refused
   function is still advertised and still callable; the call dies at the policy check and
   leaves a record naming the rule. A switched-off one is not on the menu at all. */

import { EffectBadge, EFFECT_SOURCE, Pill } from "./Badge";
import { ExposureSwitch } from "./Switch";
import type { Tool, Decision, PolicyId } from "../demo/data";


export function FunctionsTable({
  tools,
  policy,
  verdictFor,
  exposure,
  onExposure,
  selected,
  onSelect
}: {
  tools: Tool[];
  policy: PolicyId;
  verdictFor: (t: Tool) => Decision;
  exposure: Record<string, boolean>;
  onExposure: (localName: string, next: boolean) => void;
  selected: string | null;
  onSelect: (localName: string) => void;
}) {
  const live = tools.filter((t) => !t.withheld);

  const reachable = live.filter(
    (t) => exposure[t.localName] !== false && verdictFor(t).kind === "allow"
  ).length;
  const held = live.filter(
    (t) => exposure[t.localName] !== false && verdictFor(t).kind === "approve"
  ).length;
  const never = live.filter(
    (t) => exposure[t.localName] !== false && verdictFor(t).kind === "deny"
  ).length;
  const off = live.filter((t) => exposure[t.localName] === false).length;

  return (
    <div>
      <div className="hmcp-cols fn-grid">
        <span className="fn-name">Function</span>
        <span className="fn-auth">Authentication</span>
        <span className="fn-perm">Permissions</span>
        <span className="fn-exp">Exposure</span>
      </div>

      {live.map((t) => {
        const on = exposure[t.localName] !== false;
        const v = verdictFor(t);
        const cls = t.classifications[policy];
        const isSel = selected === t.localName;

        return (
          <div
            key={t.localName}
            className="hmcp-row fn-grid"
            style={{
              background: isSel ? "color-mix(in oklab, var(--accent) 12%, transparent)" : undefined,
              boxShadow: isSel ? "inset 3px 0 0 var(--accent)" : undefined,
              cursor: "pointer"
            }}
            onClick={() => onSelect(t.localName)}
          >
            {/* Function */}
            <div className="fn-name" style={{ minWidth: 0 }}>
              <div className="mono" style={{ fontWeight: 600, color: isSel ? "var(--accent-strong)" : undefined }}>
                {t.name}
              </div>
              <div className="mono faint" style={{ fontSize: 11 }}>
                ({signature(t)}) &rarr; {t.upstream}
              </div>
              <div className="soft" style={{ fontSize: 11.5, marginTop: 2 }}>
                {t.injection ? (
                  <>
                    <span style={{ color: "var(--deny)" }}>description rewritten</span>{" "}
                    &mdash; the upstream text {t.injection[0].label}
                  </>
                ) : (
                  t.rawDescription
                )}
              </div>
            </div>

            {/* Authentication */}
            <div className="fn-auth">
              <div style={{ fontSize: 11.5 }}>
                {t.injection ? "description rewritten" : t.upstream}
              </div>
              <div className="mono faint" style={{ fontSize: 10.5, marginTop: 2 }}>
                {on ? v.ruleId : "exposure.disabled"}
              </div>
            </div>

            {/* Permissions */}
            <div className="fn-perm">
              <EffectBadge effect={cls.effect} title={EFFECT_SOURCE[cls.source]} />
              <div className="faint" style={{ fontSize: 10.5, marginTop: 3 }}>
                from {cls.source === "unclassified" ? "nothing" : cls.source}
              </div>
            </div>

            {/* Exposure */}
            <div className="fn-exp" onClick={(e) => e.stopPropagation()}>
              <ExposureSwitch
                on={on}
                effect={cls.effect}
                name={t.name}
                onChange={(next) => onExposure(t.localName, next)}
              />
              <div style={{ marginTop: 4 }}>
                <Pill tone={on ? v.kind : "quiet"} title={on ? v.reason : "Switched off here."}>
                  {!on ? "switched off" : v.kind === "allow" ? "allowed" : v.kind === "approve" ? "needs approval" : "refused"}
                </Pill>
              </div>
            </div>
          </div>
        );
      })}

      {/* the withheld ones, reported rather than quietly missing */}
      {tools.some((t) => t.withheld) && (
        <div className="hmcp-row" style={{ gridTemplateColumns: "1fr", background: "var(--raise-soft)" }}>
          <div>
            {tools
              .filter((t) => t.withheld)
              .map((t) => (
                <div key={t.localName} style={{ fontSize: 11.5 }}>
                  <Pill tone="deny">withheld</Pill>{" "}
                  <span className="mono">{t.displayName}</span>{" "}
                  <span className="soft">&mdash; {t.withheldReason}</span>
                </div>
              ))}
            <div className="faint" style={{ fontSize: 11, marginTop: 4 }}>
              These never reach the agent and are absent from the tool list the gateway serves.
              They are reported here rather than quietly going missing.
            </div>
          </div>
        </div>
      )}

      <div
        style={{
          padding: "8px 12px",
          fontSize: 11.5,
          color: "var(--ink-soft)",
          background: "var(--raise-soft)",
          borderTop: "1px solid var(--edge)"
        }}
      >
        {reachable} function{reachable === 1 ? "" : "s"} reachable by the model. {held} held for
        approval, {never} can never run, {off} switched off here.
      </div>
    </div>
  );
}

function signature(t: Tool): string {
  const keys = Object.keys(t.args);
  if (!keys.length) return "";
  return keys.map((k) => `${k}: ${typeof t.args[k]}`).join(", ");
}
