/* Bare.tsx — the problem section's picture: the same six tools as the agent gets them
   with no gateway. delete_note sits unmarked beside get_note, the poisoned description is
   handed over whole, and the server's own readOnlyHint is taken at its word. */

import { TOOLS } from "../demo/data";

export function BareList() {
  const tools = TOOLS.filter((t) => !t.withheld);
  return (
    <div className="cw cw--bare ui ui-panel" data-ui role="img" aria-label="The same six tools as an agent receives them with no gateway, every one callable">
      <div className="hmcp" data-theme="light">
        <div className="cw-bar">
          <span className="cw-mark" data-bare="" aria-hidden="true" />
          <span className="cw-name">notes</span>
          <span className="cw-sep" aria-hidden="true">/</span>
          <span className="cw-crumb">tools/list</span>
          <span className="cw-right">{tools.length} tools · all callable</span>
        </div>
        {/* the rows take what the frame leaves and fade out; the bar above them and the line
            below carry the point, so neither may ever be the thing a short screen cuts */}
        <div className="cw-rows">
          {tools.map((t, i) => (
            <div key={t.localName} className="hmcp-row" data-i={i} style={{ gridTemplateColumns: "1fr" }}>
              <div style={{ minWidth: 0 }}>
                <div className="mono" style={{ fontWeight: 600 }}>{t.name}</div>
                <div className="soft" style={{ fontSize: 11.5, marginTop: 2 }}>{t.rawDescription}</div>
                {"readOnlyHint" in t.annotations && (
                  <div className="mono" style={{ fontSize: 10.5, marginTop: 3, color: "var(--approve)" }}>
                    readOnlyHint: {String(t.annotations.readOnlyHint)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="cw-foot" data-bare="">
          No effect, no posture, no verdict, no record. The model picks from this list.
        </div>
      </div>
    </div>
  );
}
