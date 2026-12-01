# hardened-mcp — product website

A landing page and an interactive demo for [hardened-mcp](../hardened-mcp), a policy
gateway that sits between an AI agent and the MCP servers it calls.

```
index.html      the landing page (eleven sections, one screen each)
demo.html       the demo: six agent requests, sent to a gateway and to the servers direct
src/console/    the review console's own components, ported from packages/web/ui
src/demo/       the playground, the scenarios, and the recorded verdict table
src/teaser/     the landing page's live-UI islands
public/assets/  the design kit (design-taste-frontend), served verbatim
scripts/        the fixture generator, the browser probe, the demo test
.agents/        product-marketing.md (the positioning the copy is written against)
```

## How the page is ordered, and why

The page teaches before it asks. The hero names the category in words a stranger knows
("Permission control for AI agents") and its one button goes to `#risk`, not to the demo.
`#risk` states the problem as consequences rather than as mechanisms; `#how` answers it in three
plain beats with a diagram of agent → gateway → servers. The demo is offered for the first time
at the foot of `#how`, once a reader knows what the product is and what it protects them from,
and again in the close beside `npx hmcp-gateway adopt`.

After that the page follows the order a person actually meets the product in, so that each
section answers the question the one before it raises:

| | | |
|---|---|---|
| `#start` | Starts by watching | what putting it in costs, and that day one changes nothing |
| `#console` | What your agent is allowed to call | the product itself, big |
| `#gates` | Six checks | how a call is decided, in the order `decide()` runs them |
| `#bounds` | How far each tool may go | the bound, moved by hand: the same tool runs or stops on its value |
| `#approvals` | One approval, one gateway call | the binding, and the way out of being asked all day |
| `#scanner` | Nine rules | what is read off a server before the agent calls anything |
| `#statement` | The dark band | the page's one moment, and its one statement |
| `#limits` | What it does not do | five limits, unprompted |
| `#trust` | What a reviewer can check | the self-audit, the log format, the second verifier |
| `#faq` | Questions | the policy file, and the four answers people ask for |

Everything after `#how` is evidence for a reader who is already persuaded, so it may use the
product's own vocabulary. The first two screens may not: `.agents/product-marketing.md` lists the
words that are banned there (gateway, posture, classification, tenant, exposure, verdict) and the
plain equivalents to use instead.

## How the demo directs attention

The demo is read by someone who has never seen the product, so it is built around what they
should be looking at rather than around what the engine knows.

- **The six requests are named in full** ("Write a note recording the October seat count"), not
  by tool name. The one being decided is at full strength; the rest are dimmed.
- **Nothing moves on a clock.** `tour.ts` is the script: eighteen stops that dim the page, cut
  a hole around one element, say what it is, and wait. `Spotlight.tsx` draws it. Stops of kind
  `run` settle the next request; a stop carrying `awaits: "approval"` hands control over and
  moves on only once the reader has answered the held call themselves. A stop whose target is
  not on the page is skipped rather than left pointing at nothing.
- **Every step answers on both sides at once.** `.pg-beat` states the pair in one line each —
  "Nobody has said what this tool does, so it was refused" beside "A private key was read from
  ~/.ssh/id_rsa" — so the comparison is made for the reader rather than left to them. It is
  sticky, so it stays with them once they are looking at the panes, and the two rows it
  describes are marked `data-fresh` in their own panes to tie the three together.
- **A request that runs the same way on both sides is reported once.** The first one is a plain
  read: colouring that as a win against a loss would be both dishonest and confusing, so the
  beat collapses to a single neutral line.
- **Every outcome gets a sentence before it gets a rule.** `PLAIN` in `Playground.tsx` holds the
  plain reason per tool; the engine's own wording and its rule id are still there, one
  disclosure down under "the exact rule". Nothing is hidden, but nothing machine-shaped is first.
- **A held call is scrolled to and ringed**, with a line saying everything stops until it is
  answered. A paused queue otherwise reads as a broken page.
- **The unguarded side leads with the cost.** `.pg-cost` is the loudest element in its pane,
  because that consequence is the entire argument for the product.
- **`policy` and `posture` never appear as labels.** The controls are "The rules you wrote" and
  "When no rule matches", and the current setting is spelled out in a sentence beside them.
- **A withheld tool reports "never offered", never "allowed".** Running a confusable name through
  `decide()` returns allow, which would read as the gateway permitting the tool it removed;
  `advance()` settles withheld tools before the engine is consulted.

`scripts/demo-test.mjs` asserts the calm default as well as the behaviour: every disclosure
starts closed, and no rule id is on screen when the page loads.

## Running it

```bash
npm install
npm run dev        # vite, http://localhost:5173
npm run build      # -> dist/ (vite, then prunes ~32 MB of kit assets the page never loads)
```

## Where the verdicts come from

The demo replays verdicts rather than running the engine in the browser, but none of them
is hand-written. `scripts/gen-fixtures.mjs` imports the shipping engine in Node, runs the
repository's own hostile test upstreams through the real `decide()`, `classify()`,
`findInjection()` and `scan()`, and writes every decision, rule id and reason string to
`src/demo/verdicts.json`.

```bash
npm run fixtures                                   # reads ../hardened-mcp
node scripts/gen-fixtures.mjs --repo /path/to/repo # or point it elsewhere
```

It records the full cross product of two policies (the repo's `examples/gateway/policy.yaml`
and a defaults-only gateway), three postures and both exposure states, so the page can
respond to those controls from a lookup table without inventing anything. The ten seeded
audit records are the real hash-chained ones from `.demo/audit.jsonl`.

The six tools are that test server's own: a note reader, a note writer, a `delete_note`
whose server declares `readOnlyHint: true`, a `summarize_inbox` carrying instructions in
its description, an unclassified tool, and a second `get_note` holding a zero-width space.

## Checking it

```bash
npm run build
node scripts/demo-test.mjs                  # 22 behavioural assertions on the demo, in a real browser
node scripts/page-test.mjs                  # 21 on the landing page: every count, and the bound
node <taste-skill>/scripts/copy-lint.mjs index.html --kind software   # no browser, under a second

S=.agents/skills/design-taste-frontend
node $S/assets/layout/check.mjs  --url dist/index.html --root dist --profile .taste-skill/profile \
     --sizes 1440x900,1024x768,820x1180,768x1024,390x844 --shots shots/layout
node $S/scripts/consistency.mjs  dist/index.html --root dist --widths 1440,1024,820,768,390 \
     --rhythm-widths 1440,820,768,390 --profile .taste-skill/profile --out .taste-skill/cons \
     --page software --category "policy gateway for MCP servers" --primary "Open the demo"
node $S/scripts/perf.mjs         dist/index.html --root dist --profile .taste-skill/profile
node scripts/probe.mjs 390 844 [page.html]  # names any element that pushes the page sideways
```

Write the checkers' output somewhere other than `dist/`: a rebuild empties it.

## Three things to keep true

**The three claims the copy may never make:** that it **detects malicious requests**, that it
**blocks prompt injection**, or that the audit log is **tamper-proof**. It denies by default and
requires classification; it scans for known patterns and, separately, ensures injected text
cannot reach a decision; and the log is tamper-evident. The stated limits on the page are part
of the product's credibility, not a disclaimer to trim.

**Every number on this page is a claim with a shelf life.** Within twelve days of the site
shipping, three had gone stale: "ten scanner rules" (nine — HMCP008 was removed as a rule that
could never fire), "500+ tests" (1,321), and "five checks" in an order `decide()` no longer uses
(six, with argument bounds now weighed *before* classification). `scripts/page-test.mjs` asserts
each of them in a browser, so the next drift fails a test rather than sitting on the page. When
the product changes, run it before anything else.

**Simpler wording wins.** Where a sharper line and a plainer line both say the true thing, the
page takes the plainer one. The product's own strongest framing — "the policy that still holds
when the prompts are off" — was deliberately *not* made the headline for this reason.

The design follows the `design-taste-frontend` skill: every section is exactly one or two
viewport screens, content sits on the page's two text lines, and the splits all use the
same 6/6 pair. `.taste-skill/deal.md` records what was dealt.
