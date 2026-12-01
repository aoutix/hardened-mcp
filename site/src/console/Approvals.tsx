/* Approvals.tsx — what is waiting for a human.
   Each decision covers one call, not the function behind it. Approving releases these
   exact arguments and nothing else: the grant is bound to sha256(tool + canonical
   arguments), single-use, and expires on its own. */

import { useEffect, useState } from "react";
import { EffectBadge, Tag } from "./Badge";
import { Args, Button, Field } from "./Panel";
import { bindingHash } from "../demo/binding";
import type { Effect } from "./Badge";

export interface Pending {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  effect: Effect;
  reason: string;
  ruleId: string;
  ttlSeconds: number;
}

export function PendingCard({
  pending,
  onApprove,
  onDeny,
  note
}: {
  pending: Pending;
  onApprove: () => void;
  onDeny: () => void;
  note?: string;
}) {
  const hash = useBindingHash(pending.tool, pending.args);

  return (
    <article style={{ border: "1px solid var(--edge)", borderRadius: 8, padding: 10, background: "var(--subtle)" }}>
      <header style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", marginBottom: 8 }}>
        <span className="mono" style={{ fontWeight: 600 }}>{pending.tool}</span>
        <EffectBadge effect={pending.effect} />
        <Tag>{pending.id}</Tag>
        <span className="faint" style={{ fontSize: 11, marginLeft: "auto" }}>
          expires in {pending.ttlSeconds}s
        </span>
      </header>

      <div style={{ display: "grid", gap: 8, fontSize: 11.5 }}>
        <Field label="Why it was held">
          <span className="soft">{pending.reason}</span>{" "}
          <span className="mono faint">({pending.ruleId})</span>
        </Field>

        <div>
          <div className="soft" style={{ marginBottom: 4 }}>
            Arguments, as recorded. Approving releases exactly these and nothing else.
          </div>
          <Args args={pending.args} />
        </div>

        <div className="hmcp-binding">
          <Field label="Bound to">
            <span className="hmcp-hash">{hash ?? "computing…"}</span>
          </Field>
        </div>

        {note && (
          <div className="hmcp-banner" data-tone="warn">
            <span aria-hidden="true" style={{ fontWeight: 600 }}>!</span>
            <span>{note}</span>
          </div>
        )}

        <div className="hmcp-decide" style={{ display: "flex", gap: 8 }}>
          <Button tone="approve" onClick={onApprove}>Approve this call</Button>
          <Button tone="deny" onClick={onDeny}>Deny</Button>
        </div>
      </div>
    </article>
  );
}

export function useBindingHash(tool: string, args: Record<string, unknown>): string | null {
  const [hash, setHash] = useState<string | null>(null);
  const key = `${tool}|${JSON.stringify(args)}`;
  useEffect(() => {
    let live = true;
    bindingHash(tool, args).then((h) => {
      if (live) setHash(h);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return hash;
}
