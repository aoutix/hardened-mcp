# What an audit of this codebase found

Written for someone deciding whether to trust this with their agents' tool
access.

A security tool that has never published what is wrong with it is asking to be
taken on faith. This is the record: what an adversarial review of this
codebase found, what was done about each thing, and what is still open.

The review was carried out against the codebase itself, with probe scripts
that drove the real binaries rather than only the unit tests. Those probes are
in `docs/release/probes/`, and the full finding-by-finding detail is in
`docs/release/AUDIT.md`.

## The numbers

The audit pass found **44**, of which 43 carry an id in `docs/release/AUDIT.md`:
1 critical, 6 high, 16 medium, 21 low.

**43 findings have been fixed** in total — 36 of the audit's 43 ids, plus seven
found afterwards. Each has a test written *before* the fix, so every test is
known to have failed against the old behaviour. The suite went from 834 tests
to 1,334 in the course of it.

Those seven were not in the audit at all: three were found by running the real
binaries during the follow-up work, and four by reviewing the fixes
themselves. That is the part worth knowing about a one-pass audit — the pass
is not the end of it.

Two more were filed low and were not: a gateway that read only the first page
of an upstream's tools, and a scanner rule the README advertised that could
never fire. Both are described below, because a severity that turns out to be
wrong is the other thing a one-pass audit does.

**7 are still open**, and the list is short enough to give in full here:
three wait on a decision that is not a security question (where the free/paid
line goes, whether the repository is public, whether a positioning document
ships); three are documented trade-offs rather than pending work; and one is
the console's token, which does not rotate and whose sessions do not expire.
Each is under "What is still open" below.

## The ones that mattered

Each of these was a real bypass, demonstrated against a running gateway before
it was fixed.

**An approval released a call it was not issued for.** A `__proto__` key
nested in the arguments produced the same binding hash as a benign call, so
approving the benign one released the hostile one. Rebuilding an argument
object with plain assignment silently drops exactly the key an attacker gets
to choose, which made the hash agree with a copy of the arguments rather than
with what reached the upstream. Every path that rebuilds arguments now goes
through one function that defines the property instead of assigning it.

**A server's dishonest `readOnlyHint` was believed.** The check that refuses
to believe an upstream which marks its own delete tool read-only only
recognised 35 verbs, so `erase_all_records` was served as a read. The
vocabulary was widened considerably, and a hint is now believed only where the
name also reads as a read.

**Injected text reached the model through fields nobody scanned.** The scan
covered a tool's `description`. An upstream only had to move its instructions
one field over — into a schema annotation at any depth, or
`annotations.title`. Both are scanned now, and text in a place that cannot be
removed without changing what the tool accepts causes the tool to be withheld
instead.

**Invisible and look-alike tool names survived the kill switch.** Unicode tag
characters and variation selectors were not detected, so a second tool whose
name rendered identically to the first could be served — meaning an operator
could switch one off and leave the other live. Both are refused now, along
with confusable and fullwidth forms.

**A standing grant released the one call a bound existed to stop.** A
pre-approval made to stop being asked about ordinary transfers also released
the transfer the bound was holding for a person. A grant now releases a call
held by a bound only when the grant itself bounds that argument.

**`serve --http` was an unauthenticated endpoint.** With no tenant block
configured it could be bound to any interface with no warning and no
credential. It now refuses to start off loopback without a shared token or a
verified tenant source, and refuses a request carrying a browser `Origin`
unless one is allowed.

**A call ran when its audit record could not be written.** "It ran but we
cannot prove what happened" was reachable by pointing the log at an
unwritable path. `audit.on_failure` now defaults to refusing the call.

**The private-address check missed several IPv6 forms.** Hex IPv4-mapped,
NAT64 and 6to4 notations got past the SSRF guard. Also found: a redirect
carried credentials across origins.

**Redaction missed camelCase secret names**, so `apiKey` was written to the
log where `api_key` was not.

**Two cross-tenant bugs** had been found and fixed earlier in the
multi-tenant work: approval consumption matched on the binding hash alone, and
grant consumption on tool, effect and arguments, so one tenant's approval
could release another's call.

## Found while reviewing the fixes

Four more, none of which the original pass caught. Numbered beyond the audit's
own range, since they are not in it:

- **SEC-27: a grant released a held call on `required: true` alone.** That constraint
  says an argument must be *sent*, not what it may be, so a grant carrying it
  released exactly what the bound was holding. The function's own
  documentation already said presence must not count; the code disagreed with
  it.
- **SEC-28: a remembered approval had no floor.** Approving an adjustment of 5
  pre-approved one of −1000, which for a quantity or an amount is the opposite
  operation.
- **REL-03: a quarantined tool came back on the next restart.** Detecting a changed
  tool recorded it and moved the pin on, so a tool withheld for changing was
  served again by the next process — and merely running a command that
  connects was enough to clear a quarantine nobody had reviewed.
- **UX-01: the console's grant preview was wrong in both directions.** It judged a
  grant against an invented empty call, which breaks every value bound, so a
  carefully bounded grant previewed as covering nothing and an existing one
  was listed against its own tool as not applying.

## Two the audit filed as low, which were not

Severity is a judgement made before the fix, and twice it was wrong by a wide
margin. Both are recorded here rather than quietly re-filed, because how an
audit misjudges things is part of what its reader is weighing.

- **The gateway read only the first page of an upstream's tools** (filed OPS-04,
  "low: tools/list pagination is ignored"). Every list in the protocol may be
  paginated, and a server does it once its inventory is large enough. A tool
  the gateway never saw is one no rule classified, nothing pinned, and no
  audit record mentions — and from the agent's side it simply is not there,
  while the server it is talking to says otherwise. Resources, resource
  templates and prompts had the same hole. All four now follow the cursor to
  the end, with a limit on how many pages are followed so that a server which
  never stops paginating cannot hold up a start.

- **A scanner rule that could never fire, advertised as coverage** (filed
  PKG-04, "low: stale wording"). HMCP008 needed facts from a declared API
  document. Since the generator was deleted nothing populates that field, so
  the rule returned nothing for every scan the product can perform — while the
  README's rule table listed it among what the scanner catches. A rule list
  that overstates coverage is the one thing a security tool's own
  documentation must not do. The rule, the field and its tests are gone, the
  table row with them, and a test now holds the published table and the rule
  registry equal in both directions.

## What is still open

**Deliberately not fixed, and why:**

- **The pattern scanners are a floor.** Injection and secret detection are
  regular expressions. A careful attacker rephrases or encodes and gets
  through. See `docs/THREAT-MODEL.md`.
- **`within:` is lexical.** A symlink inside a bounded directory pointing out
  of it is not caught, because following it would mean touching the filesystem
  on every decision.
- **A changed tool warns by default rather than withholding.** An upstream
  rewording its own description is the common case, and a gateway that
  withheld a tool every time its server was upgraded is one people turn off —
  which protects nothing. `on_tool_change: deny` is there for deployments
  where the tool list should be stable.
- **A secret found in a result is recorded, not withheld.** By the time it is
  seen the value has already travelled through this process; withholding it
  protects the transcript rather than the secret.
- **No rate limits and no per-tenant egress quotas.** Allowlisting and
  auditing exist; a quota engine does not.
- **The console's token does not rotate, and its sessions do not expire.** It
  is a loopback interface and the token is not in the URL any more, but a
  token that never changes is a token that leaks eventually. Open.
- **A glob rule matches case-sensitively**, so `Delete_Note` is not matched by
  `match: "delete_*"`. Such a call is not thereby allowed — it falls through
  to the posture, which is what refuses it — but a rule written to name a tool
  does not name its case variants.
- **An approval's deadline runs from the request**, not from the moment
  somebody approves it, so an approval given late can leave little time to
  retry.
- **A reviewer sees arguments truncated** (long strings, large arrays, deep
  nesting) and secret-named keys redacted, while the approval binds the full
  value. The output marks where it has done this, but what is shown and what
  is bound are not identical.
- **The audit log has no rotation**, and a chain cannot detect truncation.
  `--expect-head` is the mitigation, and `docs/AUDIT-FORMAT.md` is explicit
  about the limit.

**Not yet verified, as of this writing:**

- Nothing is tested on Linux or Windows. The suite runs on macOS.
- The IPv6 fixes have not been seen on a real NAT64 network.
- Desktop notifications are verified on macOS only; the Linux and Windows
  paths are covered by unit tests against a fake process spawner.
- The client allow rule's syntax comes from Claude Code's documentation and
  has not been run against a live client.
- Other clients' config paths are confirmed only as far as the files existing
  on one machine.

## Verifying any of this yourself

The probes are in `docs/release/probes/` and run against the built output.
`docs/tools/verify-audit.mjs` checks an audit log with no import from this
project at all — written from `docs/AUDIT-FORMAT.md` alone, so that checking a
log does not mean trusting the binary that wrote it.
