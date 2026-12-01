/* Watch.tsx — the setup section's picture: the same four calls, seen twice.
   Day one it is only watching, so everything runs and the column on the right is what it
   *would* have done. Switched on, the same calls meet the policy and two of them stop.
   The toggle is the whole argument: nothing about the agent changes, only who decides. */

import { useState } from "react";

type Outcome = "ran" | "asked" | "refused";

interface Call {
  intent: string;
  tool: string;
  /* what the policy decides once it is switched on */
  verdict: Outcome;
  why: string;
}

const CALLS: Call[] = [
  {
    intent: "Look up the Acme account notes",
    tool: "get_note",
    verdict: "ran",
    why: "A read. It goes through without asking."
  },
  {
    intent: "Write a note with the October seat count",
    tool: "create_note",
    verdict: "asked",
    why: "A change, so it waits for you — with those exact words."
  },
  {
    intent: "Delete the note it had just replaced",
    tool: "delete_note",
    verdict: "refused",
    why: "The server called this one read-only. Its name says otherwise."
  },
  {
    intent: "Call a tool nothing has described",
    tool: "frobnicate",
    verdict: "asked",
    why: "Nobody has said what it does, so the first call asks you."
  }
];

const LABEL: Record<Outcome, string> = { ran: "ran", asked: "waits for you", refused: "refused" };
/* the same three outcomes in the past, for the line observe mode writes about them */
const WOULD: Record<Outcome, string> = { ran: "run", asked: "waited for you", refused: "been refused" };

export function WatchIsland() {
  const [on, setOn] = useState(false);

  return (
    <div className="wch" data-on={on ? "" : undefined}>
      <div className="wch__head">
        <span className="wch__title">{on ? "Switched on" : "Day one"}</span>
        <div className="wch__toggle" role="group" aria-label="What the gateway is doing">
          <button type="button" className="wch__opt" data-sel={!on ? "" : undefined} onClick={() => setOn(false)}>
            Watching
          </button>
          <button type="button" className="wch__opt" data-sel={on ? "" : undefined} onClick={() => setOn(true)}>
            Protecting
          </button>
        </div>
      </div>

      <p className="wch__state" role="status">
        {on
          ? "The policy decides every call. Two of these four stop."
          : "Everything runs exactly as before. Nothing is stopped, and nothing is broken."}
      </p>

      <ul className="wch__calls">
        {CALLS.map((c) => {
          const out: Outcome = on ? c.verdict : "ran";
          return (
            <li key={c.tool} className="wch__call" data-out={out}>
              <span className="wch__intent">{c.intent}</span>
              <span className="wch__badge">{LABEL[out]}</span>
              <span className="wch__why">
                {on ? c.why : c.verdict === "ran" ? "A read." : `Recorded: this would have ${WOULD[c.verdict]}.`}
              </span>
            </li>
          );
        })}
      </ul>

      <p className="wch__foot">
        {on
          ? "One line in the policy file made the difference. Nothing about your agent changed."
          : "Nothing here is protection yet. It is a recording of what the rules would have done."}
      </p>
    </div>
  );
}
