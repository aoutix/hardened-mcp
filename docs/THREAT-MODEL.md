# Threat model

Written for someone deciding whether to put this in front of their agents: what
it is built to stop, what it is not, and where the lines are drawn.

The second half is the part worth reading. A security tool that only lists what
it defends against is asking to be trusted for things it does not do.

## What this is

`hmcp-gateway` sits between an agent and the MCP servers it uses. The agent
points at the gateway; the gateway holds the connections to the real servers.
Everything it does happens at that one point: it decides what passes, and
writes down every decision.

## Who the parties are

| Party | Trusted with | Not trusted with |
| --- | --- | --- |
| **The operator** | Everything. They write the policy, hold the approvals database and own the log | — |
| **The person approving** | Deciding one held call, through their client's prompt or `hmcp approve` | — |
| **The agent (the model)** | Choosing which tool to call, and with what | Deciding what it may call. It never reaches its own kill switch, and its tenant comes from a verified token, never from an argument |
| **The MCP client** | Showing an approval prompt to a person and relaying the answer | — (see "Where it cannot help") |
| **The upstream server** | Doing what its tool says | Its own description of what its tools do, its annotations, its tool names, and anything it returns |
| **Whatever the upstream fetches** | Nothing | Everything. This is where most of the risk is |

The split that matters most is the last two rows. An upstream's *text* is
untrusted even when the upstream is honest, because the text may have come
from a GitHub issue somebody else wrote.

## What it is built to stop

**A tool being reachable that nobody decided should be.** Reads pass; anything
that mutates is refused unless a rule permits it. A tool with no
classification is not silently a read — it is refused or held, so a tool an
upstream adds tomorrow is a question rather than a capability.

**A server lying about what its tools do.** An upstream's own hints are
believed only where they make a tool *more* restricted. A server marking its
delete tool `readOnlyHint` does not get a read: the name is read across
snake_case, kebab-case, camelCase and dotted forms, and it contradicts the
hint.

**A call escaping the bounds set for it.** A rule bounds arguments by path,
including into arrays and across totals. `unknown_args: deny` closes the
world, so an argument no bound claims is refused rather than forwarded. An
argument a bound requires and the call omits is a violation, because the
upstream would otherwise apply its own unbounded default.

**An approval being reused.** A grant is bound to the SHA-256 of the tool name
and the canonical arguments, as separate fields of one document so no tool
name can stand in for a different call. Single-use, TTL'd. An approval for a
10-unit transfer cannot release a 10,000-unit one.

**One customer's controls reaching another's.** Approvals, pre-approvals and
kill switches are keyed by `(component, tenant)` and filtered in SQL. The
tenant comes from a signature-verified token.

**Injected instructions in what a server advertises.** Descriptions, schema
annotations at any depth, titles, and the text resources and prompts
advertise, are scanned before the model sees them; `on_injection` decides
between replacing the text, labelling it, and withholding the tool.

**Injected instructions in what a tool returns.** Results, resource contents
and prompt messages are scanned too — this is the half that needs no
compromised server, because the text came from whatever the server was asked
to fetch. Labelled by default, quarantined if configured.

**A tool that changes after it was approved of.** What each tool advertises is
pinned and compared on every start, so a server that was harmless when it was
wrapped and is not now produces a finding rather than silence.

**Names a reviewer cannot read.** A name carrying invisible characters,
bidirectional overrides or terminal escapes is withheld, as is a second name
that renders identically to the first — because the name is the key a kill
switch, an approval row and a binding hash are all stored under.

**Reaching somewhere it should not, over HTTP.** Host allowlist, method
allowlist, HTTPS by default, size caps, timeouts. DNS results are checked
against private, loopback and link-local space (including the cloud metadata
address) and then pinned for the connection, which closes the rebinding
window. Redirects are re-validated per hop.

**A decision that is not written down.** One record per decision, hash
chained. `audit.on_failure` defaults to refusing a call whose record cannot be
written, so "it ran but we cannot prove what happened" is not a state this
reaches by default.

## What it does not stop

**Observe mode protects nothing.** `enforcement: observe` runs every call,
including ones the policy would refuse, and records what it would have
decided. It exists so the gateway can go in front of real work without
breaking it. One thing is still enforced: a tool an operator has switched off.

**The pattern scanners are a floor, not a guarantee.** Injection and secret
detection are regular expressions over text. They catch what is written in the
open. A careful attacker rephrases, encodes, or splits the instruction across
two results and gets through. Asking a model whether some text is trying to
instruct a model would cost money on every call, add latency to every result,
and itself be a thing to inject. Treat these findings as a signal, never as a
boundary.

**Key scrubbing in the console catches exact values only.** When **Test it**
runs a server with a key you typed, the console replaces that key wherever it
appears, verbatim, in what it shows you (a server printing its environment
shows `[redacted]`). A server that encodes the key (base64, spaced out,
reversed) gets it onto the page unchanged. That page goes only to the person
who typed the key, and a hostile server already holds the key it was given, so
this is a courtesy against accidental echoes, not a boundary.

**A tool doing something other than what its name says.** Classification reads
names, annotations and policy. A server whose `get_status` writes to a
database is correctly classified as a read and incorrectly understood. Bounds
and approvals limit the arguments, not the semantics.

**Anything inside one permitted call.** If a rule allows `read_file` under a
directory, the agent may read every file under it, as fast as it likes. There
are no rate limits and no per-tenant egress quotas.

**Data flowing between tools.** Nothing tracks that a value read from one
server was then sent to another. The "lethal trifecta" shape — private data,
untrusted content and an exfiltration path in one agent — is not addressed by
rules of this kind, and saying otherwise would be the most dangerous claim
this document could make.

**A compromised MCP client.** The gateway asks the client to show a person an
approval prompt. A client that answers by itself, or shows something else,
defeats that completely. The approval still has to match the exact call, so a
lying client cannot widen what it was approved for, but it can approve.

**A stdio upstream's own behaviour.** A stdio server is a child process with
its own filesystem and network access. The egress guard governs what the
*gateway* reaches, not what a child process does. Nothing here sandboxes it; if
that matters, run it in a container.

**A signed-in remote server's tokens, at rest.** A remote server can be
signed in to with OAuth ("Sign in with Notion"). That makes a new asset: a
refresh token, which keeps working until the provider withdraws it, stored in
`~/.hmcp/secrets.json` beside the access token and the app registration. The
file is created at mode 0600 and refused if it is group- or world-readable
(except on Windows), but it is **not encrypted**: anyone who can read files as
this user can lift the refresh token and act as the signed-in account at that
provider, within the scopes it granted. Signing out at the provider is the
remedy. gateway.yaml holds only the name (`oauth: { secret: notes }`), so the
config stays safe to share; backups of the secrets file do not.

What the sign-in itself is built to stop:

- *A stolen or replayed code.* Every sign-in uses PKCE S256, so a code is
  worthless without the verifier, which exists only in the console's memory
  for at most ten minutes and is never sent to the browser. The `state` is 32
  random bytes, single use, and expires with the flow; a reply that does not
  match a live flow does nothing.
- *A page forging the callback.* The console's session cookie is
  `SameSite=Strict`, so the provider's redirect arrives without it. The
  callback page therefore does nothing by itself: only its follow-up API call,
  which needs the session cookie and the CSRF header like every other write,
  exchanges the code.
- *A token meant for one service being sent to another.* The `resource`
  (RFC 8707) is sent on every authorize, exchange and refresh, so tokens are
  bound to the MCP server. The resource a server claims in its metadata must
  match its own address, and the provider's `issuer` must match the address
  it was found at (the mix-up attack); otherwise the sign-in is refused.
- *A provider steering requests elsewhere.* Every OAuth request -- discovery,
  registration, exchange, refresh -- goes through an egress guard: https only,
  private addresses refused, redirects refused. In the console each request's
  guard allows only the one host it is contacting; in the gateway the token
  host must be in `egress.allow`, which adding the server asks you to confirm.
- *Tokens reaching the browser, the log or an error message.* Console
  responses carry the authorize URL, the state, and yes or a plain-words no --
  never a token, a client secret or the verifier. Failures name the OAuth
  error code, not the provider's raw text.

Two gateway processes (one per AI app) share one sign-in. Refresh tokens
rotate, so a refresh is followed by a locked re-read: a process that loses the
race adopts the winner's token instead of signing the user out. A provider
that revokes the whole chain when a spent refresh token is presented can still
sign the user out in that race; the server then shows "Sign in again".

An upstream uses OAuth *or* passes through the caller's credential, never
both, and an OAuth upstream may not also carry a manual `authorization`
header; the config refuses either combination, so it is always clear whose
identity a request carries.

**The audit log being rewritten wholesale, or truncated.** The chain detects an
edited, removed or reordered record. It cannot detect the end being cut off,
and it cannot stop someone with write access from recomputing every hash. See
`docs/AUDIT-FORMAT.md`; the mitigation is `--expect-head` against a value kept
elsewhere.

**An operator who should not be one.** Write access to `policy.yaml`, the
approvals database or the log is total. There are no roles, and the admin
surface exists only on the gateway's own listener.

**Supply chain.** This depends on the MCP SDK, zod, yaml, undici and jose.
Nothing here verifies them beyond what npm does.

**The servers in the ready-made catalog are not pinned to a version.** The
catalog starts them as `npx -y <package>`, `uvx <package>`, or
`docker run <image>` with no tag or digest, so each time your AI app starts
the toolbox, it runs whatever that server's maintainers last published. A
compromised maintainer account reaches every user at their next restart, and
nothing asks again unless the new release changes what its tools advertise
(which `on_tool_change` does catch). This is a deliberate trade-off: pinning
would mean shipping a release of this product for every release of every
server, and leaving people on old versions with known bugs until we did.
Servers added from the public MCP list *are* pinned, to the version its entry
names.

**Servers from the public MCP list, or from a pasted README, are unchecked
third-party code.** The list is a directory, not a review: anyone can publish
to it. The console labels list entries "not checked by us", runs **Test it**
with only the address and keys the entry asks for, and asks you to confirm
before saving anything that widens what the toolbox may reach. Once saved, the
server is a program running as you, or a remote service you send data to, with
the same standing as any other upstream: the gateway governs its tool calls,
not what its own code does (see "A stdio upstream's own behaviour" above).

**`HMCP_OAUTH_ALLOW_LOOPBACK` is for testing on one machine.** Sign-in
discovery normally refuses plain http and loopback addresses. Setting
`HMCP_OAUTH_ALLOW_LOOPBACK=1` lets a sign-in provider on this computer be
used, which the end-to-end tests need. With it set, a server's sign-in
metadata can make the console send GET requests to services on 127.0.0.1.
Don't set it outside local testing.

## The assumptions underneath all of it

1. The host the gateway runs on is not compromised, and neither is the
   operator's account.
2. The MCP client relays approval prompts honestly to a person.
3. The upstreams are reachable only through the gateway. An agent that can
   also talk to them directly is not governed at all.
4. Policy is reviewed by someone who reads it. Everything here is a
   configuration, and a configuration nobody reads is a default nobody chose.
5. Each tenant's tokens are issued by an identity provider whose JWKS the
   gateway can verify and whose signing keys are not leaked.

If any of those is false in your deployment, work out what it costs you before
relying on anything above.
