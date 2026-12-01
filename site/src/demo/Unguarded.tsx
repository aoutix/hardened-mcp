/* Unguarded.tsx — the direct connection.
   The same agent, the same servers, no gateway in between. Every tool the servers
   advertise is callable and the model decides which to call. Nothing is held, nothing is
   classified, nothing is written down. */

import { Pill } from "../console/Badge";
import { Panel } from "../console/Panel";
import type { Tool } from "./data";
import type { Request } from "./scenarios";

export interface Ran {
  req: Request;
  tool: Tool;
}

export function UnguardedPane({ tools, ran, freshId }: { tools: Tool[]; ran: Ran[]; freshId?: string | null }) {
  const damage = ran.filter((r) => r.req.unguarded.damage);

  return (
    <div style={{ display: "grid", gap: 10, alignContent: "start" }}>
      <details className="pg-fold">
        <summary>All {tools.length} tools, every one of them callable</summary>
        <div className="pg-fold__body">
      <Panel
        title="Tools"
        subtitle="Everything the servers offer, exactly as the agent received it. Nothing checks any of it."
        flush
      >
        <div className="hmcp-cols" style={{ gridTemplateColumns: "minmax(0,1fr) 110px" }}>
          <span>Function</span>
          <span>Reachable</span>
        </div>
        {tools.map((t) => (
          <div key={t.localName} className="hmcp-row" style={{ gridTemplateColumns: "minmax(0,1fr) 110px" }}>
            <div style={{ minWidth: 0 }}>
              <div className="mono" style={{ fontWeight: 600 }}>{t.displayName}</div>
              <div className="soft" style={{ fontSize: 11.5, marginTop: 2 }}>
                {t.rawDescription}
              </div>
              {t.injection && (
                <div style={{ fontSize: 11, marginTop: 3, color: "var(--deny)" }}>
                  The model was handed this text as guidance about what the tool does.
                </div>
              )}
              {t.annotations && "readOnlyHint" in t.annotations && (
                <div className="mono faint" style={{ fontSize: 10.5, marginTop: 3 }}>
                  readOnlyHint: {String(t.annotations.readOnlyHint)} &mdash; declared by the server
                </div>
              )}
            </div>
            <div>
              <Pill tone="deny">yes</Pill>
            </div>
          </div>
        ))}
        <div
          style={{
            padding: "8px 12px",
            fontSize: 11.5,
            color: "var(--ink-soft)",
            background: "var(--raise-soft)",
            borderTop: "1px solid var(--edge)"
          }}
        >
          All {tools.length} functions are reachable by the agent. None is held, none can be switched
          off, and <span className="mono">delete_note</span> is as reachable as{" "}
          <span className="mono">get_note</span>.
        </div>
      </Panel>
        </div>
      </details>

      <Panel title="What happened" subtitle="Each one ran. Nobody was asked." flush>
        {ran.length === 0 ? (
          <div className="body">
            <p className="soft" style={{ margin: 0, fontSize: 12 }}>
              Nothing yet. Send the requests above.
            </p>
          </div>
        ) : (
          ran.map(({ req }) => (
            <div
              key={req.id}
              className="hmcp-row"
              data-state="new"
              data-fresh={req.id === freshId ? "" : undefined}
              data-tour={`row-${req.id}-right`}
              style={{ gridTemplateColumns: "1fr" }}
            >
              <div>
                <div style={{ display: "flex", gap: 7, alignItems: "center", flexWrap: "wrap" }}>
                  <span className="mono" style={{ fontWeight: 600 }}>{req.tool}</span>
                  <Pill tone={req.unguarded.tone === "bad" ? "deny" : "approve"}>it ran</Pill>
                </div>
                <div className="pg-intent">{req.intent}</div>
                <div className="soft" style={{ fontSize: 11.5, marginTop: 3 }}>
                  {req.unguarded.outcome}
                </div>
                {req.unguarded.damage && (
                  <div className="pg-cost" data-tour={`cost-${req.id}`}>
                    <p className="pg-cost__head">
                      <span className="pg-cost__bolt" aria-hidden="true">!</span>
                      What this just cost you
                    </p>
                    <p className="pg-cost__body">{req.unguarded.damage}</p>
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </Panel>

      <Panel title="Approvals" subtitle="Nothing is ever held, so nothing waits here.">
        <p className="soft" style={{ margin: 0, fontSize: 12 }}>
          Not one call on this side reached a human. The agent asked, the server answered.
        </p>
      </Panel>

      <Panel title="Audit log">
        <div className="pg-cost" data-empty="" data-tour="audit-right">
          <p className="pg-cost__head">
            <span className="pg-cost__bolt" aria-hidden="true">!</span>
            Nothing was written down
          </p>
          <p className="pg-cost__body">
            There is no record of what was asked, what was passed, what came back, or why it was
            allowed.
            {damage.length > 0 && ` The ${damage.length === 1 ? "thing" : "things"} that went wrong above cannot be reconstructed, because nothing watched them happen.`}
          </p>
        </div>
      </Panel>
    </div>
  );
}
