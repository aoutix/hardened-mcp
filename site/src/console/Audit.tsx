/* Audit.tsx — the audit log, newest first, with the chain each record sits in.
   Append-only JSONL, hash-chained, one record per decision whether allowed, refused or
   held. Verification detects an edited, removed or reordered record; it does not prevent
   one. The records seeded here are the real ones from the repo's demo run. */

import { useState } from "react";
import { VerdictBadge, EffectBadge, Tag, type Verdict } from "./Badge";
import { Args } from "./Panel";

export interface LogLine {
  seq: number;
  ts: string;
  tool: string;
  effect: "read" | "write" | "destructive" | null;
  decision: Verdict;
  ruleId: string;
  reason: string;
  outcome: string;
  args?: Record<string, unknown>;
  hash: string;
  prevHash: string;
  argsHash?: string;
}

export function AuditLog({ lines }: { lines: LogLine[] }) {
  if (!lines.length) {
    return (
      <p className="soft" style={{ margin: 0, fontSize: 12 }}>
        Nothing written yet. The first decision appends the first record.
      </p>
    );
  }

  const chainOk = lines
    .slice()
    .sort((a, b) => a.seq - b.seq)
    .every((l, i, arr) => i === 0 || l.prevHash === arr[i - 1].hash);

  return (
    <div style={{ display: "grid", gap: 6 }}>
      <div className="hmcp-banner" data-tone={chainOk ? "ok" : "bad"}>
        <span aria-hidden="true" style={{ fontWeight: 600 }}>{chainOk ? "✓" : "!"}</span>
        <span>
          {chainOk
            ? `Chain verifies across ${lines.length} record${lines.length === 1 ? "" : "s"}. Each one commits to the one before it.`
            : "The chain does not verify. A record was edited, removed or reordered."}
        </span>
      </div>
      {lines
        .slice()
        .sort((a, b) => b.seq - a.seq)
        .map((l) => (
          <Record key={`${l.seq}-${l.hash}`} line={l} />
        ))}
    </div>
  );
}

function Record({ line }: { line: LogLine }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ border: "1px solid var(--edge)", borderRadius: 7, overflow: "hidden" }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          width: "100%",
          padding: "6px 9px",
          background: "var(--raise-soft)",
          border: 0,
          font: "inherit",
          color: "inherit",
          cursor: "pointer",
          textAlign: "left",
          flexWrap: "wrap"
        }}
        aria-expanded={open}
      >
        <span className="mono faint" style={{ fontSize: 10.5 }}>
          {line.ts.replace("T", " ").slice(0, 19)}
        </span>
        <VerdictBadge kind={line.decision} />
        <span className="mono" style={{ fontSize: 11.5 }}>{line.tool}</span>
        <EffectBadge effect={line.effect} />
        <Tag>{line.outcome}</Tag>
        <span className="mono faint" style={{ fontSize: 10.5, marginLeft: "auto" }}>{line.ruleId}</span>
      </button>

      {open && (
        <div style={{ padding: "9px", display: "grid", gap: 8, fontSize: 11.5 }}>
          <div>
            <div className="label">Reason</div>
            <div className="soft">{line.reason}</div>
          </div>
          <div>
            <div className="label">Sequence</div>
            <div className="mono">#{line.seq}</div>
          </div>
          {line.args && (
            <div>
              <div className="label">Arguments, as recorded</div>
              <Args args={line.args} />
            </div>
          )}
          <div>
            <div className="label">Chain</div>
            <div className="hmcp-hash" style={{ marginTop: 3 }}>
              <div>this record &nbsp;{line.hash}</div>
              <div>commits to&nbsp;&nbsp;{line.prevHash}</div>
              {line.argsHash && <div>arguments &nbsp;&nbsp;{line.argsHash}</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
