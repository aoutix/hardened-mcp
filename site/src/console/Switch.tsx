/* Switch.tsx — the exposure switch.
   Off means off: the tool is withdrawn from tools/list and refused before anything else
   is weighed. On does not mean allowed — it deletes the override and returns the tool to
   whatever policy already said, which may still be deny. So switching a write or
   destructive tool back on asks once; switching anything off never asks, because it can
   only narrow what the model can reach. */

import { useState } from "react";
import type { Effect } from "./Badge";

export function ExposureSwitch({
  on,
  effect,
  name,
  onChange
}: {
  on: boolean;
  effect: Effect;
  name: string;
  onChange: (next: boolean) => void;
}) {
  const [asking, setAsking] = useState(false);
  const risky = effect === "write" || effect === "destructive";

  function toggle() {
    if (on) {
      onChange(false);
      return;
    }
    if (risky) {
      setAsking(true);
      return;
    }
    onChange(true);
  }

  return (
    <div>
      <button
        type="button"
        className="hmcp-switch"
        role="switch"
        aria-checked={on}
        aria-label={`Expose ${name}`}
        onClick={toggle}
        title={on ? "Switch this function off. It leaves the model's menu at once." : "Switch this function back on. Policy still decides whether it may run."}
      >
        <span className="hmcp-switch-track" aria-hidden="true">
          <span className="hmcp-switch-knob" />
        </span>
        <span className="soft" style={{ fontSize: 11 }}>{on ? "on" : "off"}</span>
      </button>

      {asking && (
        <div className="hmcp-banner" data-tone="warn" style={{ marginTop: 6, flexDirection: "column", gap: 6 }}>
          <span>
            Put <span className="mono">{name}</span> back on the model's menu? It is classified{" "}
            {effect}. This only deletes the override — policy still decides whether it may run.
          </span>
          <span style={{ display: "flex", gap: 6 }}>
            <button type="button" className="hmcp-btn" data-tone="primary" onClick={() => { setAsking(false); onChange(true); }}>
              Switch it on
            </button>
            <button type="button" className="hmcp-btn" onClick={() => setAsking(false)}>
              Keep it off
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
