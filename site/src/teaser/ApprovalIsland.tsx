/* ApprovalIsland.tsx — the Approvals card, with the hash the approval is bound to.
   The hash is computed in the page, the way core/src/canonical.ts computes it. */

import { useState } from "react";
import { PendingCard } from "../console/Approvals";
import { Args } from "../console/Panel";
import { useBindingHash } from "../console/Approvals";
import { REBOUND } from "../demo/scenarios";
import { POLICY_META } from "../demo/data";

const ARGS = { amount: 10, currency: "usd", memo: "October seats" };
const BIGGER = { amount: 10000, currency: "usd", memo: "October seats" };

export function ApprovalIsland() {
  const [state, setState] = useState<"waiting" | "approved" | "denied">("waiting");
  const approvedHash = useBindingHash("billing__create_transfer", ARGS);
  const otherHash = useBindingHash("billing__create_transfer", BIGGER);

  return (
    <div className="cw cw--card ui ui-panel" data-ui role="img" aria-label="A call held for a human, with the arguments the approval is bound to">
      <div className="hmcp" data-theme="light">
        {state === "waiting" && (
          <PendingCard
            pending={{
              id: "apr_7f2c",
              tool: "billing__create_transfer",
              args: ARGS,
              effect: "write",
              reason: "the approve-writes rule holds every call that changes data",
              ruleId: "approve-writes",
              ttlSeconds: POLICY_META.approvals.ttlSeconds
            }}
            onApprove={() => setState("approved")}
            onDeny={() => setState("denied")}
          />
        )}

        {state === "denied" && (
          <div style={{ display: "grid", gap: 8, fontSize: 12 }}>
            <div className="hmcp-banner" data-tone="info">
              <span aria-hidden="true" style={{ fontWeight: 600 }}>i</span>
              <span>Denied. The call never ran, and the refusal is in the log with your name on it.</span>
            </div>
            <button type="button" className="hmcp-btn" onClick={() => setState("waiting")}>Ask again</button>
          </div>
        )}

        {state === "approved" && (
          <div style={{ display: "grid", gap: 9, fontSize: 12 }}>
            <div className="hmcp-banner" data-tone="ok">
              <span aria-hidden="true" style={{ fontWeight: 600 }}>&#10003;</span>
              <span>Released, once, for those arguments.</span>
            </div>
            <div>
              <div className="label">Then the agent asked again</div>
              <Args args={BIGGER} />
            </div>
            <div>
              <div className="label">Your approval is bound to</div>
              <div className="hmcp-hash">{approvedHash ?? "…"}</div>
              <div className="label" style={{ marginTop: 6 }}>This call hashes to</div>
              <div className="hmcp-hash">{otherHash ?? "…"}</div>
            </div>
            <div className="hmcp-banner" data-tone="warn">
              <span aria-hidden="true" style={{ fontWeight: 600 }}>!</span>
              <span>
                The hashes differ, so this is a different request. It goes back to a human, and the{" "}
                <span className="mono">amount</span> bound to 50,000 in the rule refuses it outright
                above that.
              </span>
            </div>
            <button type="button" className="hmcp-btn" onClick={() => setState("waiting")}>Start over</button>
          </div>
        )}
      </div>
    </div>
  );
}

export { REBOUND };
