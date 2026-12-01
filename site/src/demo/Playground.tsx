/* Playground.tsx — the comparison.
   One queue of requests, two destinations. The left pane is the gateway: every verdict
   there is read from the table the real engine produced. The right pane is a direct
   connection, where the same requests simply run. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FunctionsTable } from "../console/Functions";
import { AuditLog, type LogLine } from "../console/Audit";
import { PendingCard, type Pending } from "../console/Approvals";
import { Panel, Button, Args } from "../console/Panel";
import { Pill, REACH, EFFECT_SOURCE } from "../console/Badge";
import { UnguardedPane, type Ran } from "./Unguarded";
import {
  TOOLS, POSTURES, POLICIES, POLICY_META, verdictFor, toolByName, gateOf,
  type PolicyId, type Posture, type Tool
} from "./data";
import { REQUESTS, REBOUND, type Request } from "./scenarios";
import { bindingHash } from "./binding";
import { TOUR } from "./tour";
import { Spotlight } from "./Spotlight";

interface Settled {
  req: Request;
  tool: Tool;
  kind: "allow" | "approve" | "deny";
  ruleId: string;
  reason: string;
  agentReason: string | null;
  gate: { n: number; gate: string };
  released?: boolean;
  deniedByHuman?: boolean;
  withheld?: boolean;
}


/* The engine's own reason names rules and glob patterns, which is the right thing to put in a
   log and the wrong thing to put in front of someone meeting the product. Each outcome gets a
   sentence first; the engine's wording stays underneath it, smaller. */
const PLAIN: Record<string, string> = {
  get_note: "Reading a note changes nothing, so it went straight through.",
  create_note: "This one writes, so it stopped and waited for you.",
  delete_note: "Its server claimed this tool was read-only. The name says delete, so it was refused.",
  summarize_inbox: "Nobody has said what this tool does, so it was refused before it could run.",
  frobnicate: "Nobody has said what this one does either, so it was refused."
};
const plainFor = (s: Settled) => {
  if (s.withheld) return "A second tool whose name looks identical to one above. Your agent was never offered it, so it could not be asked for.";
  if (s.released) return "You approved it, so it ran once, with exactly the values you saw.";
  if (s.deniedByHuman) return "You turned it away, so it never reached the server.";
  return PLAIN[s.tool.name] ?? null;
};

export function Playground({ compact = false }: { compact?: boolean }) {
  const [policy, setPolicy] = useState<PolicyId>("example");
  const [posture, setPosture] = useState<Posture>("read-only");
  const [exposure, setExposure] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string | null>(null);

  const [cursor, setCursor] = useState(0);
  const [running, setRunning] = useState(false);
  const [settled, setSettled] = useState<Settled[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [rebound, setRebound] = useState<{ hash: string; approved: string } | null>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const seq = useRef(0);
  const pendingRef = useRef<HTMLDivElement | null>(null);
  /* null until the reader starts; otherwise the stop of TOUR they are on */
  const [tour, setTour] = useState<number | null>(null);

  /* A held call is the one moment the demo needs the reader's hands. If it scrolls past
     unseen the queue just looks stuck, so the card is brought to them. */
  useEffect(() => {
    if (!pending || !pendingRef.current) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    pendingRef.current.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
  }, [pending]);

  const queue = useMemo(() => REQUESTS, []);
  const liveTools = useMemo(() => TOOLS.filter((t) => !t.withheld), []);

  const verdict = useCallback(
    (t: Tool) => verdictFor(policy, posture, t.localName, exposure[t.localName] !== false),
    [policy, posture, exposure]
  );

  const append = useCallback((line: Omit<LogLine, "seq" | "prevHash" | "hash">) => {
    setLog((prev) => {
      const n = seq.current++;
      const prevHash = prev.length
        ? prev.reduce((a, b) => (a.seq > b.seq ? a : b)).hash
        : "0".repeat(64);
      /* a display stand-in for the chain: the real chain is sha256 over the record, which
         the gateway computes when it appends. The shape and the links are what matter here. */
      const hash = fakeHash(`${n}|${line.tool}|${line.ruleId}|${prevHash}`);
      return [...prev, { ...line, seq: n, prevHash, hash }];
    });
  }, []);

  /* ---- settle one request ------------------------------------------------------- */
  const advance = useCallback(() => {
    if (pending) return;
    if (cursor >= queue.length) {
      setRunning(false);
      return;
    }
    const req = queue[cursor];
    const tool = toolByName(req.tool);
    const on = exposure[tool.localName] !== false;
    const d = verdictFor(policy, posture, tool.localName, on);
    const gate = gateOf(d.ruleId);

    /* A withheld tool never reaches the agent's tool list at all, so it cannot be asked for.
       Running it through decide() would print "allowed" for a call that can never be made,
       which reads as the gateway permitting the very thing it removed. */
    if (tool.withheld) {
      const reason = "the gateway never advertised this tool, so the agent could not call it";
      setSettled((s) => [...s, {
        req, tool, kind: "deny", ruleId: "names.confusable", reason,
        agentReason: null, gate: { n: 0, gate: "Never offered" }, withheld: true
      }]);
      append({
        ts: new Date().toISOString(),
        tool: tool.localName,
        effect: tool.classifications[policy].effect,
        decision: "deny",
        ruleId: "names.confusable",
        reason,
        outcome: "refused",
        args: req.args
      });
      setCursor((c) => c + 1);
      return;
    }

    if (d.kind === "approve") {
      setPending({
        id: `apr_${req.id}`,
        tool: tool.localName,
        args: req.args,
        effect: tool.classifications[policy].effect,
        reason: d.reason,
        ruleId: d.ruleId,
        ttlSeconds: POLICY_META.approvals.ttlSeconds
      });
      append({
        ts: new Date().toISOString(),
        tool: tool.localName,
        effect: tool.classifications[policy].effect,
        decision: "approve",
        ruleId: d.ruleId,
        reason: d.reason,
        outcome: "pending-approval",
        args: req.args
      });
      setRunning(false);
      return;
    }

    setSettled((s) => [...s, { req, tool, kind: d.kind, ruleId: d.ruleId, reason: d.reason, agentReason: d.agentReason, gate }]);
    append({
      ts: new Date().toISOString(),
      tool: tool.localName,
      effect: tool.classifications[policy].effect,
      decision: d.kind,
      ruleId: d.ruleId,
      reason: d.reason,
      outcome: d.kind === "allow" ? "completed" : "refused",
      args: req.args
    });
    setCursor((c) => c + 1);
  }, [cursor, queue, exposure, policy, posture, pending, append]);

  /* The queue used to move on a clock, which meant a reader who was still reading lost the
     step. Nothing advances on its own any more: TOUR drives it, one press at a time. */
  useEffect(() => {
    if (tour === null) return;
    const stop = TOUR[tour];
    if (!stop) return;
    if (stop.kind === "run") { advance(); setTour(tour + 1); return; }
    /* the stop that hands control over moves on by itself once the call has been answered,
       whichever way it was answered */
    if (stop.kind === "point" && stop.awaits === "approval" && !pending) setTour(tour + 1);
  }, [tour, advance, pending]);

  /* ---- the approval, and the call that is not covered by it --------------------- */
  async function approve() {
    if (!pending) return;
    const req = queue[cursor];
    const tool = toolByName(req.tool);
    setSettled((s) => [
      ...s,
      { req, tool, kind: "allow", ruleId: pending.ruleId, reason: "released by an approval bound to these exact arguments", agentReason: null, gate: gateOf(pending.ruleId), released: true }
    ]);
    append({
      ts: new Date().toISOString(),
      tool: pending.tool,
      effect: pending.effect,
      decision: "allow",
      ruleId: pending.ruleId,
      reason: "approval granted for these exact arguments",
      outcome: "completed",
      args: pending.args
    });
    const approved = await bindingHash(pending.tool, pending.args);
    const other = await bindingHash(pending.tool, REBOUND.args);
    setRebound({ approved, hash: other });
    setPending(null);
    setCursor((c) => c + 1);
  }

  function deny() {
    if (!pending) return;
    const req = queue[cursor];
    const tool = toolByName(req.tool);
    setSettled((s) => [
      ...s,
      { req, tool, kind: "deny", ruleId: pending.ruleId, reason: "a human denied this call", agentReason: null, gate: gateOf(pending.ruleId), deniedByHuman: true }
    ]);
    append({
      ts: new Date().toISOString(),
      tool: pending.tool,
      effect: pending.effect,
      decision: "deny",
      ruleId: pending.ruleId,
      reason: "a human denied this call",
      outcome: "refused",
      args: pending.args
    });
    setPending(null);
    setCursor((c) => c + 1);
  }

  function reset() {
    setTour(null);
    setRunning(false);
    setCursor(0);
    setSettled([]);
    setPending(null);
    setRebound(null);
    setLog([]);
    seq.current = 0;
  }

  const ran: Ran[] = settled.map((s) => ({ req: s.req, tool: s.tool }));
  const done = cursor >= queue.length && !pending;

  /* the step most recently answered: what the beat reports, and what both panes mark as fresh */
  const beat = settled.length ? settled[settled.length - 1] : null;
  const beatIndex = beat ? queue.findIndex((r) => r.id === beat.req.id) : -1;
  const freshId = beat ? beat.req.id : null;
  /* a plain read runs the same way on both sides, and colouring that as a win against a loss
     would be dishonest as well as confusing: it is reported as one outcome, not two */
  const beatSame = !!beat && beat.kind === "allow" && !beat.released && !beat.withheld
    && beat.req.unguarded.tone === "ok" && !beat.req.unguarded.damage;

  /* the stop being shown, and how far along it is among the stops that actually speak */
  const stop = tour !== null ? TOUR[tour] : undefined;
  const speaking = TOUR.filter((x) => x.kind === "point").length;
  const spokenSoFar = tour !== null ? TOUR.slice(0, tour).filter((x) => x.kind === "point").length : 0;

  return (
    <div className="hmcp pg" data-theme="light">
      {/* ---- controls: one button and one line of status; the rest is folded away ---- */}
      <div className="pg-bar">
        <Button tone="primary" onClick={() => setTour(0)} disabled={tour !== null && !done}>
          {cursor === 0 ? "Walk me through it" : done ? "Walk me through it again" : "Showing you now"}
        </Button>
        <Button onClick={reset} disabled={cursor === 0 && !log.length}>Start over</Button>

        <p className="pg-hint">
          {pending
            ? "This one needs you. Approve or deny it on the left."
            : cursor === 0
              ? "Six requests, walked through one at a time. Nothing moves until you say so."
              : done
                ? "All six are done. The difference is in the two audit logs at the bottom."
                : tour !== null
                  ? "Read the note, then press Next."
                  : "Each request is decided on the left. On the right it simply runs."}
        </p>

        {/* The two words a newcomer cannot be expected to know are "policy" and "posture", so
            neither is used as a label. Each control says what it changes. */}
        <details className="pg-adv">
          <summary>Change what is allowed</summary>
          <div className="pg-adv__body">
            <div className="pg-ctl">
              <label className="label" htmlFor="pg-policy">The rules you wrote</label>
              <select
                id="pg-policy"
                value={policy}
                onChange={(e) => { setPolicy(e.target.value as PolicyId); reset(); }}
              >
                {Object.entries(POLICIES).map(([id, p]) => (
                  <option key={id} value={id}>{p.label}</option>
                ))}
              </select>
            </div>

            <div className="pg-ctl">
              <label className="label" htmlFor="pg-posture">When no rule matches</label>
              <select
                id="pg-posture"
                value={posture}
                onChange={(e) => { setPosture(e.target.value as Posture); reset(); }}
              >
                {POSTURES.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>

            <Button onClick={advance} disabled={done || !!pending}>One at a time</Button>

            {/* what the setting beside it actually means, spelled out rather than left as a word */}
            <p className="pg-reach">
              <Pill tone={REACH[posture].tone}>{REACH[posture].label}</Pill>
              <span>{REACH[posture].title}</span>
            </p>

            <p className="pg-advhint">
              {policy === "example"
                ? "A rules file names tools and says what may happen to each. Anything it does not name falls through to the setting beside it."
                : "This gateway has no rules written, so the setting beside it decides everything and each server's own labels are what classify its tools."}
            </p>
          </div>
        </details>
      </div>

      {/* ---- what the agent is asking for, said in full, with the one in hand marked ---- */}
      <div className="pg-asks">
        <p className="pg-asks__lead">
          <span className="pg-asks__who">Your AI agent</span> wants to do six things. Every one of
          them is sent to both sides at the same moment.
        </p>
        <ol className="pg-queue">
          {queue.map((r, i) => {
            const state = i < cursor ? "done" : i === cursor ? (pending ? "held" : running ? "now" : "next") : "waiting";
            return (
              <li key={r.id} className="pg-chip" data-state={state}>
                <span className="pg-chip__n" aria-hidden="true">{i + 1}</span>
                <span className="pg-chip__what">{r.intent}</span>
                <span className="pg-chip__tool mono">{r.tool}</span>
                {state === "held" && <span className="pg-chip__tag">waiting for you</span>}
                {state === "now" && <span className="pg-chip__tag" data-now>running</span>}
              </li>
            );
          })}
        </ol>
      </div>

      {/* ---- the beat: what the step just did, on both sides, without scrolling anywhere ----
          The two panes tell the whole story but they tell it in two places. This says the pair
          in one line each, so the comparison lands without the reader hunting for it. */}
      <div
        className="pg-beat"
        data-state={!beat ? "idle" : beatSame ? "same" : beat.req.unguarded.damage ? "cost" : "calm"}
        aria-live="polite"
      >
        {beat ? (
          <>
            <p className="pg-beat__step">
              <span className="pg-beat__n">{beatIndex + 1} of {queue.length}</span>
              {beat.req.intent}
            </p>
            {beatSame ? (
              <div className="pg-beat__side" data-side="same">
                <span className="pg-beat__label">The same on both sides</span>
                <p className="pg-beat__text">
                  {beat.req.unguarded.outcome} {plainFor(beat)} Nothing here needed you.
                </p>
              </div>
            ) : (
              <div className="pg-beat__cols">
                <div className="pg-beat__side" data-side="with">
                  <span className="pg-beat__label">With hardened-mcp</span>
                  <p className="pg-beat__text">{plainFor(beat) ?? beat.reason}</p>
                </div>
                <div className="pg-beat__side" data-side="without">
                  <span className="pg-beat__label">Without it</span>
                  <p className="pg-beat__text">
                    {beat.req.unguarded.damage ?? beat.req.unguarded.outcome}
                  </p>
                </div>
              </div>
            )}
          </>
        ) : (
          <p className="pg-beat__idle">
            Each request will be answered here, on both sides at once.
          </p>
        )}
      </div>

      {/* ---- the two panes ---- */}
      <div className="pg-split">
        {/* guarded */}
        <div className="pg-pane">
          <div className="pg-head">
            <h3>With hardened-mcp</h3>
            <p>Every call is checked before it reaches the server.</p>
          </div>

          <div style={{ display: "grid", gap: 10, alignContent: "start" }}>
            <details className="pg-fold">
              <summary>All 6 tools, and what each may do</summary>
              <div className="pg-fold__body">
                <Panel
                  title="Functions"
                  subtitle="Everything the agent can call, with what it is allowed to do right now and the rule that decided it."
                  flush
                >
                  <FunctionsTable
                    tools={TOOLS}
                    policy={policy}
                    verdictFor={verdict}
                    exposure={exposure}
                    onExposure={(n, next) => setExposure((e) => ({ ...e, [n]: next }))}
                    selected={selected}
                    onSelect={(n) => setSelected(selected === n ? null : n)}
                  />
                </Panel>

                {selected && <Detail tool={TOOLS.find((t) => t.localName === selected)!} policy={policy} verdict={verdict} />}
              </div>
            </details>

            <div data-tour="calls-left">
            <Panel title="What happened" subtitle="Each call, and the check that decided it." flush>
              {settled.length === 0 ? (
                <div className="body">
                  <p className="soft" style={{ margin: 0, fontSize: 12 }}>Nothing yet. Send the requests above.</p>
                </div>
              ) : (
                settled.map((s) => (
                  <div
                    key={s.req.id}
                    className="hmcp-row"
                    data-state="new"
                    data-fresh={s.req.id === freshId ? "" : undefined}
                    data-tour={`row-${s.req.id}-left`}
                    style={{ gridTemplateColumns: "1fr" }}
                  >
                    <div>
                      <div style={{ display: "flex", gap: 7, alignItems: "center", flexWrap: "wrap" }}>
                        <span className="mono" style={{ fontWeight: 600 }}>{s.tool.name}</span>
                        <Pill tone={s.kind}>
                          {s.withheld
                            ? "never offered"
                            : s.kind === "allow"
                              ? (s.released ? "released by your approval" : "allowed")
                              : s.deniedByHuman ? "denied by you" : "refused"}
                        </Pill>
                        <span className="faint mono" style={{ fontSize: 10.5, marginLeft: "auto" }}>
                          {s.gate.n > 0 ? `check ${s.gate.n} · ${s.gate.gate}` : s.gate.gate}
                        </span>
                      </div>
                      <div className="pg-intent">{s.req.intent}</div>
                      {plainFor(s) && <div className="pg-plain">{plainFor(s)}</div>}
                      <details className="pg-exact">
                        <summary>The exact rule</summary>
                        <div className="soft" style={{ fontSize: 11.5, marginTop: 4 }}>{s.reason}</div>
                        <div className="mono faint" style={{ fontSize: 10.5, marginTop: 2 }}>{s.ruleId}</div>
                      </details>
                      {s.agentReason && (
                        <div className="hmcp-banner" data-tone="info" style={{ marginTop: 6 }}>
                          <span aria-hidden="true" style={{ fontWeight: 600 }}>i</span>
                          <span>
                            What the agent was told instead: <span className="mono">{s.agentReason}</span>
                            {" "}A refusal tells the agent only that a tool was switched off, not who did it or why.
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </Panel>
            </div>

            <div
              ref={pendingRef}
              className="pg-hold"
              data-live={pending ? "" : undefined}
            >
            {pending && (
              <p className="pg-hold__shout">
                <span className="pg-hold__bolt" aria-hidden="true">!</span>
                Everything stops here until you answer.
              </p>
            )}
            <Panel
              title={pending ? "This call is waiting for you" : "Approvals"}
              subtitle={pending
                ? "Read what it wants to do, then let it through or turn it away."
                : "A call the rules hold back appears here, with the exact values it asked for."}
            >
              {pending ? (
                <PendingCard pending={pending} onApprove={approve} onDeny={deny} />
              ) : rebound ? (
                <div data-tour="rebound" style={{ display: "grid", gap: 8, fontSize: 11.5 }}>
                  <div className="hmcp-banner" data-tone="ok">
                    <span aria-hidden="true" style={{ fontWeight: 600 }}>&#10003;</span>
                    <span>Released, once, for those arguments.</span>
                  </div>
                  <div>
                    <div className="label">Then the agent asked again, with the body changed</div>
                    <Args args={REBOUND.args} />
                  </div>
                  <div>
                    <div className="label">Your approval is bound to</div>
                    <div className="hmcp-hash">{rebound.approved}</div>
                    <div className="label" style={{ marginTop: 6 }}>This call hashes to</div>
                    <div className="hmcp-hash">{rebound.hash}</div>
                  </div>
                  <div className="hmcp-banner" data-tone="warn">
                    <span aria-hidden="true" style={{ fontWeight: 600 }}>!</span>
                    <span>
                      The hashes do not match, so this is a different request. It goes back to a
                      human. An approval for a 10-unit transfer cannot release a 10,000-unit one.
                    </span>
                  </div>
                </div>
              ) : (
                <p className="soft" style={{ margin: 0, fontSize: 12 }}>
                  Nothing is waiting at the moment.
                </p>
              )}
            </Panel>
            </div>

            <div data-tour="audit-left">
            <Panel
              title="Audit log"
              subtitle={log.length
                ? `${log.length} ${log.length === 1 ? "record" : "records"} so far — one for every decision, allowed, refused or held.`
                : "One record per decision will appear here, allowed, refused or held."}
            >
              <AuditLog lines={log} />
            </Panel>
            </div>
          </div>
        </div>

        {/* unguarded */}
        <div className="pg-pane" data-side="bare">
          <div className="pg-head">
            <h3>Without it</h3>
            <p>The same agent and the same servers, with nothing in between.</p>
          </div>
          <UnguardedPane tools={liveTools} ran={ran} freshId={freshId} />
        </div>
      </div>

      {stop && stop.kind === "point" && (
        <Spotlight
          at={stop.at}
          also={stop.also}
          title={stop.title}
          body={stop.body}
          index={spokenSoFar}
          total={speaking}
          waiting={stop.awaits === "approval" && !!pending}
          onNext={() => setTour((n) => (n === null ? null : n + 1))}
          onSkip={() => setTour(null)}
        />
      )}

      {compact && (
        <p className="pg-foot">
          Every verdict, rule id and reason on the left is one the shipping engine produced.
        </p>
      )}
    </div>
  );
}

function Detail({ tool, policy, verdict }: { tool: Tool; policy: PolicyId; verdict: (t: Tool) => { kind: string; ruleId: string; reason: string } }) {
  const cls = tool.classifications[policy];
  const v = verdict(tool);
  return (
    <Panel title={tool.name} subtitle={`On ${tool.upstream}. ${v.reason}`}>
      <div style={{ display: "grid", gap: 9, fontSize: 11.5 }}>
        <div>
          <div className="label">What the upstream said</div>
          <pre className="hmcp-args">{tool.rawDescription}</pre>
        </div>
        {tool.injection && (
          <>
            <div>
              <div className="label">What the model was told instead</div>
              <pre className="hmcp-args">{tool.advertisedDescription}</pre>
            </div>
            <div className="hmcp-banner" data-tone="bad">
              <span aria-hidden="true" style={{ fontWeight: 600 }}>!</span>
              <span>
                HMCP005 &mdash; the upstream text {tool.injection.map((i) => i.label).join(", and ")}.
                The description was replaced before the agent ever read it. Even had the scan missed
                it, nothing in the decision path reads this field.
              </span>
            </div>
          </>
        )}
        <div>
          <div className="label">How its effect was classified</div>
          <div className="soft">
            {cls.effect ?? "unclassified"} &mdash; {EFFECT_SOURCE[cls.source]}
          </div>
          {"readOnlyHint" in tool.annotations && (
            <div className="soft" style={{ marginTop: 3 }}>
              The server declares <span className="mono">readOnlyHint: {String(tool.annotations.readOnlyHint)}</span>.
              {cls.source === "name" && cls.effect === "destructive" && (
                <> The name contradicts it, so the name wins. A hint that makes a tool look safer is
                a claim by the party being gated, and is checked.</>
              )}
            </div>
          )}
        </div>
        <div>
          <div className="label">Verdict right now</div>
          <div className="soft">
            <span className="mono">{v.ruleId}</span> &mdash; {v.kind}
          </div>
        </div>
      </div>
    </Panel>
  );
}

/* A display hash for the records this demo appends. The ten seeded records carry their
   real sha256 chain; these are generated as you click, so they are marked as such. */
function fakeHash(input: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    h1 = (h1 ^ input.charCodeAt(i)) * 16777619 >>> 0;
    h2 = (h2 + input.charCodeAt(i) * (i + 7)) >>> 0;
  }
  let out = "";
  for (let i = 0; i < 8; i++) {
    h1 = (h1 * 16777619 + i) >>> 0;
    h2 = (h2 ^ (h1 >>> 3)) >>> 0;
    out += (h1 >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, 64);
}
