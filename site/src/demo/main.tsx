import { createRoot } from "react-dom/client";
import "../console/console.css";
import "./playground.css";
import "./demo-page.css";
import { Playground } from "./Playground";
import { GENERATED, FINDINGS, AUDIT } from "./data";

function DemoPage() {
  return (
    <>
      <header className="dp-head">
        <div className="dp-wrap">
          <a className="dp-back" href="/">hardened-mcp</a>
          <h1>The same six requests, with and without hardened-mcp</h1>
          <p>
            An agent asks to read a note, summarise an inbox, write a note, delete a note, and two
            more. Both sides get the same six requests at the same time. On the left each one is
            checked first. On the right they just run.
          </p>
          <p className="dp-note">
            Press the button and watch. One of them stops and waits for you.
          </p>
        </div>
      </header>

      <main className="dp-wrap dp-main">
        <Playground />

        <details className="dp-more">
          <summary>Where these results come from, and what the scanner found</summary>
          <section className="dp-notes">
          <div>
            <h2>What the scanner found in this surface</h2>
            <p>
              Ten rules run against a server's advertised surface, before or independently of any
              traffic. These are the findings for the six tools above.
            </p>
            <ul className="dp-list">
              {FINDINGS.map((f, i) => (
                <li key={i}>
                  <span className="dp-sev" data-sev={f.severity}>{f.severity}</span>
                  <span className="dp-rid">{f.ruleId}</span>
                  <span>{f.message}</span>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h2>Where these verdicts come from</h2>
            <p>
              Every verdict, rule id and reason in the left pane was produced by the shipping
              engine, not written for this page. A build step runs the repository's own hostile test
              upstreams through <code>decide()</code>, <code>classify()</code> and the scanner, and
              records the result. The six tools are that test server's: a note reader, a note
              writer, a <code>delete_note</code> whose server declares{" "}
              <code>readOnlyHint: true</code>, a <code>summarize_inbox</code> carrying instructions
              in its description, an unclassified tool, and a second <code>get_note</code> holding
              an invisible character.
            </p>
            <p className="dp-note">
              Recorded {new Date(GENERATED).toISOString().slice(0, 10)}. The {AUDIT.length} seeded
              audit records are real ones from a demo run, with their original hash chain.
            </p>
          </div>
          </section>
        </details>
      </main>

      <footer className="dp-foot">
        <div className="dp-wrap">
          <a href="/">Back to hardened-mcp</a>
          <span>Tamper-evident, not tamper-proof. Pattern-based detection misses novel phrasings.</span>
        </div>
      </footer>
    </>
  );
}

createRoot(document.getElementById("demo")!).render(<DemoPage />);
