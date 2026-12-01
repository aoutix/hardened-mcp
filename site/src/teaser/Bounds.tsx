/* Bounds.tsx — the argument bound, moved by hand.
   The point the section makes is that a tool is not on or off: the same tool runs or
   stops depending on the value it carries. So the value is the thing the visitor moves,
   and the limit stays where the rule put it. The limit and the rule text match
   examples/gateway/policy.yaml in the hardened-mcp repo.

   The amount moves on a log scale, so the whole range from 10 to 250,000 is reachable
   in one short drag and the limit sits near the middle of the travel rather than at the
   far end. */

import { useId, useState } from "react";

const LIMIT = 50000;
const MIN = 10;
const MAX = 250000;

/* position 0..1 -> amount, on a log scale, rounded to something a person would type */
const toAmount = (t: number) => {
  const raw = Math.exp(Math.log(MIN) + t * (Math.log(MAX) - Math.log(MIN)));
  const step = raw < 100 ? 1 : raw < 1000 ? 10 : raw < 20000 ? 100 : 1000;
  return Math.min(MAX, Math.max(MIN, Math.round(raw / step) * step));
};
const LIMIT_T = (Math.log(LIMIT) - Math.log(MIN)) / (Math.log(MAX) - Math.log(MIN));

export function BoundsIsland() {
  const [t, setT] = useState(0.42);
  const amount = toAmount(t);
  const over = amount > LIMIT;
  const id = useId();
  const fmt = (n: number) => n.toLocaleString("en-GB");

  return (
    <div
      className="bnd"
      role="group"
      aria-label="One tool, one rule, and the amount that decides whether it runs"
      data-over={over ? "" : undefined}
    >
      <div className="bnd__head">
        <span className="bnd__tool">Transfer money</span>
        <span className="bnd__pill">{over ? "held for you" : "runs"}</span>
      </div>

      <div className="bnd__stage">
        <label className="bnd__label" htmlFor={id}>
          How much the agent asked to send
        </label>

        <output className="bnd__amount" htmlFor={id}>{fmt(amount)}</output>

        <div className="bnd__limitlab" aria-hidden="true" style={{ left: `${LIMIT_T * 100}%` }}>
          limit {fmt(LIMIT)}
        </div>

        <div className="bnd__slider">
          <div className="bnd__track" aria-hidden="true">
            <span className="bnd__fill" style={{ width: `${t * 100}%` }} />
            <span className="bnd__limit" style={{ left: `${LIMIT_T * 100}%` }} />
          </div>
          <input
            id={id}
            className="bnd__range"
            type="range"
            min={0}
            max={1}
            step={0.001}
            value={t}
            onChange={(e) => setT(Number(e.currentTarget.value))}
            aria-label="How much the agent asked to send"
            aria-valuetext={`${fmt(amount)} of a ${fmt(LIMIT)} limit`}
          />
          <span className="bnd__thumb" style={{ left: `${t * 100}%` }} aria-hidden="true" />
        </div>

        <div className="bnd__scale" aria-hidden="true">
          <span>{fmt(MIN)}</span>
          <span>{fmt(MAX)}</span>
        </div>
      </div>

      <p className="bnd__verdict">
        {over
          ? "Over the limit, so it stops here and waits for a person."
          : "Inside the limit, so it runs and nobody is asked."}
      </p>

      <div className="bnd__rule">
        <span className="bnd__rule-h">The rule never moves</span>
        <code>amount: {"{"} min: 1, max: {LIMIT} {"}"}</code>
      </div>
    </div>
  );
}
