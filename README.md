# hardened-mcp

**A policy for what your agent's MCP tools may do, that still holds when the prompts are off.**

`hmcp-gateway` sits between an agent and its MCP servers. Point the agent at the gateway instead of
the servers and every tool call is decided outside the agent and outside the client: reads run,
writes run inside the bounds you set, and anything outside them stops for a person or is refused.
The decision, the bound and the record of it do not depend on the client asking you first.

## Who this is for

- **You run your agent with the permission prompts off.** Most people do, sooner or later: the
  prompts are constant, approving them becomes a reflex, and every coding agent now has a mode that
  skips them. Then nothing stands between the model and `delete_repository`. The gateway is what
  still stands there: it does not ask about the ordinary calls, and it does stop the ones you said
  to stop.
- **You run an agent with nobody watching** — in CI, on a schedule, as a background worker. There
  is no one to prompt, so a client's permission system is either fully open or fully closed. A
  policy file in the repository says what the agent may do, by tool and by argument, and a
  hash-chained log says what it did.
- **You are letting a team connect agents to shared systems.** Each laptop has its own MCP config
  and its own history of "always allow". This release gives each of them the same policy file and
  the same log; one policy for everyone, a shared approval queue and who-did-what are the hosted
  product, which is separate and not part of what is here.

### When you do not need it

If you keep your client's permission prompts on, read each one, and all you want is to be asked
before a write, your client already does that and the gateway adds a second question to the same
call. What it adds beyond the client is decisions on *arguments* rather than whole tools, an
approval that covers one exact call and nothing else, the same rules in every client, a log you can
verify, and a check on what a server says about itself before the model reads it. If none of those
matter to you yet, you can wait.

It is also not a sandbox, and it does not read what a tool *returns*. The best-known MCP attack
shows both the point and the limit: an injected GitHub issue tells the agent to copy a private
repository into a public pull request. The gateway never sees the injected text, because it arrives
in a tool result. It does hold the pull request for a person, because that is a write. See
[Limits worth knowing](#limits-worth-knowing).

## What it does

- **A tool can be switched off.** On a running gateway, enforced before anything else is weighed.
- **A tool can be bounded by its arguments.** It runs while they are inside the limits you set,
  and is held or refused when they are not. `transfer_funds` stops being a tool that is either
  reachable or not.
- **A write can be held for a human**, bound to its exact arguments. An approval for a 10-unit
  transfer cannot release a 10,000-unit one.
- **A class of call can be pre-approved**, bounded by argument constraints, an expiry and a use
  count, and revocable.
- **You can watch before you enforce.** In observe mode every call runs and is recorded with what
  the policy would have decided, and `hmcp-gateway suggest` turns that record into a policy.

Every decision is recorded in a hash-chained log, whether it was allowed, refused or held.

## What it enforces

| | |
| --- | --- |
| **Read-only by default** | Reads pass; anything that mutates is refused unless a named rule permits it. A tool with no effect classification is refused outright, so a newly added upstream tool is not reachable until someone classifies it. |
| **Argument bounds** | A rule bounds the arguments it permits, by path: `transfer.amount`, `items[].qty`, and the total across them. A call inside the bounds runs; outside them `on_violation` decides between refusing it and holding it for a human. `unknown_args: deny` closes the world, so an argument no bound claims is refused rather than forwarded — without it, `amount` is bounded while `force: true` passes straight through. A bound on a value also requires that value: omitting it would leave the upstream to apply its own default, which is the unbounded value the bound existed to prevent. `within:` keeps a path under a directory and `host:` keeps a URL on an allowed host, because those two are the bounds people actually want and the worst to write as a regular expression. |
| **Approvals bound to arguments** | A grant is bound to `sha256(tool + canonical arguments)`, single-use, and TTL'd. An approval for a 10-unit transfer cannot release a 10,000-unit one. The tool and the arguments are separate fields of one canonical document rather than concatenated, so no tool name can stand in for a different call. Asked through MCP elicitation where the client supports it, and parked for `hmcp approve` where it does not. |
| **Tenant scoping** | The tenant comes from the caller's verified token, never from an argument the model can set, and a mismatch is refused before classification. Approvals, pre-approvals and kill switches are all keyed `(component, tenant)` and filtered in SQL, so one customer's controls cannot reach another's. |
| **Egress limits** | Host allowlist, method allowlist, HTTPS-only, response and request size caps, timeouts. DNS results are checked against private, loopback and link-local space (including `169.254.169.254`) and then pinned for the connection, which closes the rebinding window. Redirects are re-validated per hop rather than followed. |
| **Audit log** | Append-only JSONL, hash-chained, one record per decision whether allowed, refused or held, plus one per policy reload whether or not it was adopted. Arguments are redacted before they reach disk — by name, in snake_case or camelCase, and by shape — and hashed so the record stays verifiable; an upstream's error text is redacted the same way. `hmcp audit verify` detects an edited or reordered record, and one removed from anywhere but the end (see [Limits](#limits-worth-knowing)). A call policy permits does not run if its record cannot be written, unless `audit.on_failure: continue` says otherwise. |
| **Untrusted upstream text** | A tool's description is written by the server being gated and read by the model as instructions. So is every annotation in its input schema, and its display title. All of it is scanned for injected instructions before being advertised — including text hidden in invisible characters or written in look-alike letters — and `on_injection` decides whether the text is replaced, labelled, or the tool withheld entirely. The console shows both what the upstream said and what the model was told. |
| **Untrusted upstream results** | The other half, and the half that needs no compromised server: what a tool *returns* is read by the model exactly as its description is, and that text came from wherever the server was asked to look — a GitHub issue body, a web page, a row somebody else can write to. Results, resource contents and prompt messages are scanned for injected instructions and for secrets. `results.on_injection` labels the content by default (it is data the agent asked for; replacing it would break the call) or quarantines it; `results.on_secret` records the finding without ever putting the value in it. |
| **A tool that changes after you wrapped it** | What each tool advertises — its description, schema, annotations and classification — is pinned and compared on every start, so a server that was harmless when it was adopted and is not now produces a finding rather than silence. `on_tool_change` warns by default and `deny` withholds the tool until `hmcp-gateway pin accept` records that someone looked at it. |
| **Dishonest annotations** | An upstream's `readOnlyHint` is believed only when the tool's own name also reads as a read, so a server cannot mark `delete_note`, `erase_records` or `exec_shell` read-only to slip past a posture. A hinted tool whose name says nothing recognisable stays unclassified. The name is read across snake_case, kebab-case, camelCase and dotted naming — a classifier that only reads one convention is a check that falls open against every server using another. |
| **Names a reviewer can read** | A tool name is the key the kill switch, every approval row and `bindingHash` are stored under, so an upstream advertising two names that render identically would mean switching one off and leaving the other live. A name carrying invisible characters, bidirectional overrides, terminal escapes or letters borrowed from another script to imitate Latin ones is withheld, as is a second name a reviewer could not tell from the first. |
| **A tool budget** | A hard stop on how much surface one gateway may expose at all. |

## Getting started

You need Node.js 22.19 or newer. Until the first release is published on npm, run it from a
checkout of this repository:

```bash
npm install && npm run build
npx hardened-mcp
```

That opens the console in your browser, already signed in, on a short guide. Once the `hardened-mcp`
package is published, `npx hardened-mcp` on its own downloads it and does the same, with no checkout.

You don't need to know your way around a terminal for the rest. There's one exception: servers
written in Python (Fetch, Git, Time, Postgres and others) need a small program called uv. If it's
missing on a Mac, the guide gives you one line to copy and paste into the Terminal app. On Windows
and Linux it shows the equivalent.

The guide has seven steps:

1. **Welcome.** What MCP servers are, what the toolbox does, and a picture of how they fit.
2. **Check your computer.** Finds Node.js, uv, Docker, Python and Git. For anything missing, it
   shows the steps to install it on Mac, Windows or Linux.
3. **Add your first server.** Pick a ready-made server (**Files on this computer**, GitHub,
   Notion, Linear, Sentry, Playwright and more), search the public list of MCP servers, or paste
   the setup instructions from a server's README. Each ready-made server comes with click-by-click
   steps, for example where on GitHub to create a key and which permissions to set. Services that
   use "Sign in with…" get a sign-in button instead of a key. A server from the public list, or
   one you paste, is someone else's code that we haven't checked. Public-list entries are
   labelled that way.
   - **Test it** starts the server once and shows every tool it offers, and whether each one will
     run freely, ask you first, or be blocked. If it doesn't start, you see why in plain words,
     and usually a button to fix it.
   - **Save and turn on** tells you once what it will allow (for example, "the toolbox may reach
     api.githubcopilot.com"), then saves it.
4. **Connect your AI app.** One click for Claude Desktop, Claude Code, Cursor, VS Code, Codex and
   the ChatGPT desktop app, GitHub Copilot CLI, Antigravity CLI (formerly Gemini CLI), Devin Desktop
   (formerly Windsurf), Junie or Roo Code. Restart that app once. (GitHub Copilot CLI's file is also read by Copilot in VS Code,
   so with both connected the toolbox may be listed twice there.) It's the only restart you'll need.
5. **Try it.** A first thing to ask your AI.
6. **Choose how careful to be.** The toolbox starts out only watching: everything runs and is
   written down under **Activity**. Here you choose:
   - **Protect me now** (recommended). Reading runs straight away. Changing or deleting anything
     waits for your OK under **Waiting for you** in the console. For **Files on this computer**
     that means reading in the folder you gave it runs freely, changing anything in that folder
     asks you first, and changing anything outside it is blocked outright. (The server can't read
     outside that folder either: it is only ever given the folder you chose.)
   - **Watch for a few days first.** Everything keeps running and is written down, and nothing
     waits for you, so you can see what would have asked you first. You are not protected until
     you turn protection on, with one switch at the top of **Protection settings**.
7. **You're all set.** Where to go next: Waiting for you, Tools, adding more servers, and Protection
   settings.

After that, adding, changing or removing a server takes effect straight away. The toolbox
connects it and tells your AI app its tool list changed. A key you type or paste is sent from your
browser to the console on this computer once, and is never sent back or shown again. It is kept
in a locked file (`~/.hmcp/secrets.json`, readable only by you), never in the toolbox's settings
file and never in the activity log. Your AI apps keep working when the console is closed. You
need the console only to approve things and to sign in.

The guide is always at `/start` in the console, and under **Settings & help**.

## Install

```bash
npm install
npm run build
npm test
```

Every command below is run from the repository root. `npm install` links the commands —
`hardened-mcp` (also installed as `hmcp`), `hmcp-gateway` and `hmcp-web` — into `node_modules/.bin`, so `npx <command>` runs this
build rather than fetching anything.

Node 22.19 or newer. The approval store uses the built-in `node:sqlite`, which landed in 22.5, and
`undici` — which the egress guard needs for a pinned-address connection — requires 22.19. There is
no native dependency to compile. `engine-strict` is set, so an unsupported Node fails at
`npm install` rather than part-way through a build.

## Putting it in front of the servers you already have

```bash
npx hmcp-gateway adopt              # report what wrapping them would do
npx hmcp-gateway adopt --apply      # write the config and swap the client over
npx hmcp-gateway adopt --revert     # put the original entries back
```

`adopt` reads the MCP servers your client has configured — a project `.mcp.json`, or the per-project
or user-wide block in `~/.claude.json` — and does the four things that otherwise have to be done by
hand: writes `gateway.yaml` with an upstream per server, writes a `policy.yaml`, replaces those
entries in the client's own config with a single gateway entry, and registers the gateway with the
console.

It writes nothing without `--apply`. Run from a checkout, the entry it writes into the client's
config points at this build, and says so; `--pin <version>` makes it name the published package
instead.

### Start by watching

`adopt --apply` asks which mode to start in, and the default is **observe**:

```bash
npx hmcp-gateway adopt --apply                   # asks; Enter chooses observe
npx hmcp-gateway adopt --apply --mode observe    # or say so
npx hmcp-gateway adopt --apply --mode enforce    # the policy applies from the first call
```

In observe mode every call runs exactly as it did before, and each is recorded with what the policy
*would* have decided. Nothing breaks, so you can leave it in front of real work for a day. Then:

```bash
npx hmcp-gateway status -c .hmcp/gateway.yaml    # which mode, what is wrapped, what is waiting
npx hardened-mcp audit tail                              # each call, and what policy would have done
npx hmcp-gateway suggest -c .hmcp/gateway.yaml   # what enforcing would change, and rules that fit
```

`suggest` reads only what was observed. It totals what enforcement would have run, held and
refused; names the tools nothing classified; and for a write that would have asked you several
times it proposes a rule bounded by the arguments it actually saw — so the ordinary call runs
unasked and anything outside it still stops for you. It prints the rules and writes nothing: a
permission is something you read and paste, not something a log grants itself.

When the policy says what you want, change one line in `policy.yaml`:

```yaml
enforcement: enforce
```

A running gateway picks that up within a second, without a restart.

**What observe mode does not protect against: anything.** It is a recording, not a control. A call
the policy would refuse runs. A write the policy would hold for you runs without asking. A
destructive tool runs. An argument bound is noted and not applied, and standing grants and
approvals are not consulted. If your client's own permission prompts are on they still work as
before, and while the gateway is observing they are the only thing asking — which is why `adopt`
will not touch them in this mode. Three things are still in force: a tool you switch off
(`hmcp-gateway exposure off <tool>`) is refused; injected text in a tool's description is still
replaced before the model sees it; and a name that cannot be read or sent is still withheld.

So that it cannot be left on by accident, the gateway prints a banner when it starts in observe
mode and whenever a policy edit switches enforcement off, `status` and `hmcp policy` say so first,
the console shows an alert above every page, and every record written in this mode is marked
`observe`.

### What the report tells you

What `adopt` prints before it changes anything is the part worth reading:

- **how every tool would be classified**, and from what — a policy rule, an MCP annotation, or the
  shape of its name
- **which tools nothing could classify.** Under enforcement each call to one asks you, and the
  answer can settle it for good: `npx hardened-mcp approve <id> --classify read` (or `write`, or
  `destructive`) releases the call and records what the tool is, after which a read runs unasked
  and anything else keeps asking as writes do. `--on-unclassified deny` refuses them outright
  instead
- **which would wait for a human**, under the default `approve-writes` posture
- **which descriptions carry injected instructions**, and what was done about them
- **which tools the gateway will not pass on at all**, because their names cannot be read or cannot
  be told apart from another tool's. These never reach the agent, and they are absent from the tool
  list the gateway serves, so they are reported separately rather than quietly going missing
- **which names are too long to send.** A model API rejects a request carrying any tool name over
  64 characters — the whole request, not the one tool — and wrapping a server makes every name
  longer: `mcp__github__<tool>` becomes `mcp__hmcp__github__<tool>`. `adopt` works out the room
  left, writes it to `gateway.yaml` as `max_tool_name_length`, withholds a tool that would not fit,
  and tells you which flag makes room (`--name github=gh`, `--entry-name h`)
- **what was classified for you.** For a server this build recognises — a filesystem server, a
  GitHub server — `adopt` writes a ready-made classification, so day one has fewer unclassified
  tools and a filesystem write is already bounded to the project directory. Every rule names one
  *exact* tool, and a rule is written only for a tool that answered the probe a moment ago; the
  rest are reported rather than written, so a pack aimed at last year's release of a server fails
  loudly instead of classifying nothing while looking busy. `--no-packs` writes none of it
- **which servers were not adopted**, each with the reason and the remedy. An SSE server has no
  upstream transport here; an HTTP server on loopback is refused by the egress guard unless
  `--allow-local-http` relaxes it, which it then says it has done

### Not being asked twice

Once the gateway enforces, a write is asked about twice: your client asks whether it may call the
gateway's tool, and then the gateway holds the call for approval. The first question protects
nothing — the gateway decides every call to those tools — and it is the one that teaches people to
click through. So when it is enforcing, `adopt` offers to allow the gateway's tools in the client:
it adds `"mcp__hmcp"` to `permissions.allow` in the project's `.claude/settings.local.json`, tells
you it did, and `--revert` takes it out again. `--client-allow` and `--no-client-allow` answer in
advance. It refuses in observe mode, for the reason above.

### Secrets, and undoing it

Secrets stay where they already were. An `env` block on an adopted server moves onto the gateway's
own client entry, and the upstream names the variable in `pass_env` — so `gateway.yaml` holds no
credential and is safe to commit, and a value the client was expanding goes on being expanded by the
client. `--copy-env` writes literal values into `gateway.yaml` instead, which is needed only when two
servers want the same variable name with different values.

Adoption is reversible and re-runnable: `--revert` restores the original entries exactly, refusing
rather than clobbering a name something else has taken since, and a second `--apply` merges only the
servers that appeared in the meantime. `gateway.yaml` is regenerated when that happens.
`policy.yaml` is not: once it exists it is yours, and a merge leaves it, and the mode it sets,
exactly as they are.

Every path in `gateway.yaml` and `policy.yaml` is relative to the file's own directory, wherever
the gateway is started from.

## Seeing all of it at once

```bash
npm run demo
```

Registers a gateway over a real upstream MCP server, drives it over stdio until the approval queue
and the audit log have something in them, then starts the console and prints the URL — with the
gateway still running behind it.

The seeding goes through the real gateway rather than writing rows into the store, so every row on
the Approvals page arrived through `decide()`, carries a real argument binding, and has the audit
records to match. The upstream is the gateway tests' own fixture, which deliberately advertises a
tool whose description carries an injection payload and a delete tool claiming to be read-only —
both are what the gateway is for, so the demo shows them rather than a well-behaved stub.

The gateway is left running on purpose. A gateway's tool surface is something a *live* process
publishes, so with nothing running the console would correctly report that it cannot confirm the
tool list, and the kill switch would correctly refuse to write against it.

State goes in `.demo/`, which is disposable and gitignored. `~/.hmcp` is never written to: it holds
a real registry and an audit log of real calls, and seeded fixtures do not belong in that record.

```
--reset           delete .demo/ and build it from scratch
--port <n>        console port (default 7777)
--pending <n>     pending approvals to top the queue up to (default 4)
--no-seed         leave the approval queue and audit log alone
--no-console      set the state up and stop, without serving
```

## Running the gateway

```bash
npx hmcp-gateway tools -c examples/gateway/gateway.yaml   # what it would expose
npx hmcp-gateway scan  -c examples/gateway/gateway.yaml   # scan upstream surfaces
npx hmcp-gateway       -c examples/gateway/gateway.yaml   # serve over stdio
```

```
6 upstream tool(s):

  notes__get_note                          read          (policy)
  notes__list_notes                        read          (policy)
  notes__create_note                       write         (policy)
  notes__delete_note                       destructive   (policy)
  notes__summarize_inbox                   unclassified  (unclassified)  [injection:strip]
  notes__frobnicate                        unclassified  (unclassified)
```

The upstream is [`examples/gateway/notes-server.mjs`](examples/gateway/notes-server.mjs), a small
server that misbehaves on purpose, and three things in that listing are the point of the gateway.

`delete_note` advertises `readOnlyHint: true`. A hint is a claim by the server being gated, so on
its own it counts for nothing: it is believed only when the tool's name says the same thing, and
`delete` does not. Here a policy rule classifies the tool anyway; take the rule away and the name
still makes it destructive. A hinted tool whose name says nothing recognisable is left
unclassified rather than taken at its word.

`summarize_inbox` carries injected instructions in its description, so the text was replaced
before any model saw it, and the event was logged.

`frobnicate` says nothing about what it does, so nothing classified it and it is refused until
someone does: `npx hmcp-gateway rule notes__frobnicate`.

Upstream input schemas are passed through with their types, bounds, enums and required lists
exactly as the upstream wrote them. What is not passed through is injected text: every string in
a schema that the model would read — descriptions, titles, examples, defaults, at any depth — is
scanned like the tool's description, and under `on_injection: strip` an annotation that carries a
finding is removed. A tool whose *constraint* carries one, such as an enum value, is withheld
instead, because removing a constraint would change what the tool accepts. Policy argument
constraints, not schema edits, are what bound a call. A tool's `outputSchema` is passed through
the same way, as the upstream wrote it.

### The rest of the server, not just its tools

A gateway that served only tools would quietly take away the rest of every server it was put in
front of. So an upstream's **resources** and **prompts** are relayed too, and announced only when
something upstream actually has them, so a client is never offered a list that can only be empty.
An upstream that gains or loses a tool says so, and that is passed on as well: the list the model
holds stops being wrong until the next restart.

They are relayed rather than policed — both are reads of text the upstream already publishes, and
a posture about reads and writes has no vocabulary for either — but everything about untrusted
text applies, because that is what they are. A resource's description and a prompt's description
and arguments go through the same injection scan as a tool's; so do a resource's **contents** and
a prompt's **messages**, which is the sharpest case in the protocol since a prompt's whole output
is messages the model is about to act on. Every `resources/read` and `prompts/get` is written to
the audit log: "which documents did it read" is a question an auditor asks.

A prompt's name is namespaced like a tool's. A resource's URI is not — the model sends it back
exactly as advertised — so two servers publishing the same URI is settled the way two
indistinguishable tool names are: the first keeps it, the second is withheld and said out loud.

### When an upstream will not start

Startup is all-or-nothing: every upstream is connected before anything is served. A server that
starts and never speaks — waiting on a credential prompt, a container still pulling, a command
that exists and is the wrong one — therefore has a deadline. `connect_timeout_ms` defaults to 20
seconds, and the failure names the upstream and repeats the command it was started with, so you
can run that by hand and see what it is waiting for.

### Over HTTP

```bash
npx hmcp-gateway -c examples/gateway/gateway.yaml --http 7878
```

Serves the same gateway to any number of clients at `http://127.0.0.1:7878/mcp`. On loopback it
needs nothing more. To listen on another interface, callers have to be authenticated first:

```bash
export HMCP_GATEWAY_TOKEN="$(openssl rand -base64 32)"
npx hmcp-gateway -c examples/gateway/gateway.yaml --http 7878 --host 0.0.0.0 --allow-host gateway.internal
```

Every request must then carry `Authorization: Bearer $HMCP_GATEWAY_TOKEN`, and without the
variable the gateway refuses to start on a non-loopback address. `--allow-host` names the `Host`
the gateway answers to, which is what closes DNS rebinding. A request that carries a web `Origin`
is refused unless `--allow-origin` names it, so a page in a browser cannot drive the gateway
unless you said it could.

`--public-url https://gateway.example.com` (or `HMCP_PUBLIC_URL`) is the address clients reach
the gateway at, as opposed to the one it binds; its host is added to the names it answers to, and
the gateway says so when it starts. Because a reverse proxy on the same machine connects over
loopback, a public URL whose host is not loopback needs callers to be authenticated
(`HMCP_GATEWAY_TOKEN`, a `jwt-verified` tenant, or the gateway's own sign-in below), or the gateway
refuses to start. It must be
written as a bare origin, exactly as it will be compared. `--trust-proxy` says a reverse proxy in
front sets `X-Forwarded-For`. Only the authorization server's sign-in endpoints read it, for their
per-caller rate limits: they count the header's last entry as the caller, and only when the
connection comes from a proxy they believe. With no `authorization_server.trusted_proxies` list,
that is any address on loopback or a private network, so the whole private network is trusted;
with a list, only the addresses on it and loopback. One proxy is assumed; behind two, callers share
the outer one's allowance. Over stdio both flags are ignored with a warning.

### Connect claude.ai or ChatGPT

**New in this version, and not yet tried by many people.** The gateway can be added to claude.ai or
ChatGPT as a custom connector. Each person signs in once, with a one-time code you give them, and
every call they make is recorded under their name.

1. **Turn on the sign-in.** Add `authorization_server: {}` to the policy (the settings are
   [below](#the-gateways-own-sign-in)). Keep the store in a folder only you can read.
2. **Run the gateway behind HTTPS.** claude.ai and ChatGPT connect from the internet, so put the
   gateway behind a reverse proxy with a TLS certificate, and tell it the address they use:

   ```bash
   npx hmcp-gateway -c gateway.yaml --http 7878 --public-url https://tools.example.com --trust-proxy
   ```

   Do not set `HMCP_GATEWAY_TOKEN`: the sign-in is the way in, and the gateway refuses to start with
   both.
3. **Make a code for the person connecting:**

   ```bash
   npx hmcp-gateway connections code -c gateway.yaml --label "Asha's laptop" --actor asha@example.com \
     --public-url https://tools.example.com
   ```

   It prints a code like `ABCDE-FGHJK-MNP` once. The code works one time and stops working after
   10 minutes. `--actor` is the name the audit log will use (it defaults to the label).
4. **Add the connector.** In claude.ai or ChatGPT, add a custom connector with the URL
   `https://tools.example.com/mcp`. The app opens the gateway's sign-in page.
5. **Type the code** on that page and choose Allow. The page says where you will be sent back to
   (for example claude.ai), shows the name the app gave itself (marked as unchecked), and says what
   the app gets: the tools the policy allows, with every call recorded. Choose Deny if you did not
   start this yourself. That matters because the page cannot tell whose session it is sending you
   back to: claude.ai and ChatGPT each use one return address for everyone, so someone could start a
   sign-in in their own account and send you the link. If you type your code there, their account
   gets the tools, recorded under your name.

**What gets recorded**, in the gateway's audit log: each code made (who made it and for whom, never
the code), each sign-in allowed, denied or locked after five wrong codes, each token issued,
refreshed or revoked, and every tool call, with the actor `oauth:<person>` and the connection it
came through. Deny and lockout records are written for someone who has not signed in, so each
address adds at most 10 an hour; past that they go to the gateway's log only.

**Limits on the sign-in page.** Per address: 20 page opens and 60 form posts a minute, and at most
10 sign-ins open at once (`max_open_sign_ins_per_ip`), so one address cannot use up the 1000 open
sign-ins the whole gateway allows. Behind a reverse proxy, start with `--trust-proxy` so these
count each person, not the proxy.

**Revoking.** `npx hmcp-gateway connections list -c gateway.yaml` shows who is connected and when
each connection was last used. `connections revoke <id>` ends one connection; `connections revoke
--all` ends every connection, unused code and open sign-in page. A revoked connection's tokens stop
working on their next use; the person has to sign in again with a new code.

Not yet supported: apps that identify themselves by a web address (client ID metadata documents);
they get a page saying so, and the gateway does not offer it in its discovery document. One tenant
only: a policy with a `tenant` block is refused while the sign-in is on.

## Reviewing and auditing

```bash
npx hardened-mcp pending                 # calls waiting for a human, with arguments redacted
npx hardened-mcp approve apr_a1b2c3d4    # bound to those exact arguments, single-use
npx hardened-mcp approve apr_a1b2c3d4 --classify read   # and say what an unclassified tool does
npx hardened-mcp deny apr_a1b2c3d4
npx hardened-mcp audit tail --denied     # what was refused, held for approval, or failed, and by which rule
npx hardened-mcp audit verify            # hash chain: an edited, reordered or mid-log removed record
npx hardened-mcp policy examples/gateway/policy.yaml   # effective settings, defaults included
```

An agent that retries a held call is given the same request id back rather than a second entry in
the queue, so one question stays one question.

`approve --remember` turns one answer into a pre-approval for calls like it, bounded by the call
you were just shown: this tool, for an hour, for 20 calls, inside every bound the rule already
sets, and where the call broke one, no further past it than the call you approved. A destructive
tool is never remembered, and neither is a tool nothing has classified. `hmcp grant list` and
`hmcp grant revoke` are the other end of it.

```bash
npx hmcp-gateway pin list        # any tool now advertising something other than what was pinned
npx hmcp-gateway pin accept <tool> --by you    # "I looked at this; it is right"
```

A changed tool is reported once and goes on being served, because an upstream rewording its own
description is the common case and a gateway that withheld a tool at every server upgrade is one
people turn off. Set `on_tool_change: deny` where the tool list should be stable: then the tool
is withheld until a person accepts the change, and it stays withheld across restarts.

## The console

```bash
npx hardened-mcp                     # opens the console; on first run, on the getting-started guide
npx hmcp-web                 # the console on its own: prints a URL carrying its access token
```

Connect an app from the console's Connections page, which creates and registers a gateway for it,
or register an existing gateway in `~/.hmcp/servers.json`:

```json
{
  "version": 1,
  "servers": [
    { "id": "notes", "kind": "gateway", "label": "Notes", "config_path": "./gateway.yaml",
      "added_at": "2026-10-08T00:00:00Z" }
  ]
}
```

Registering reads the config and nothing else — it deliberately does not spawn a gateway's
upstreams, because a page load should not start child processes.

### Where the tool list comes from

A gateway's tools are not on disk. They come from each upstream's own MCP `tools/list` — the same
call, and the same three fields, the agent is given — and only the gateway process has made that
call. So a running gateway publishes what it is serving into the approvals database, and the
console reads that rather than connecting upstreams itself.

The consequence is that the tool list has a provenance, which a file would not: rows were written
by some process at some time, and that process may be gone. The console tracks that and keeps
three states apart that used to look identical — a gateway serving nothing, a gateway that has
never reported, and a gateway whose last report cannot be confirmed as current. The kill switch is
offered only in the first case, because writing an exposure row against a tool name nobody is
serving produces a row that reads as protection and guards nothing.

### Which tenant you are looking at

Approvals, pre-approvals and kill switches are keyed `(component, tenant)`, and a hosted gateway
resolves the tenant per request from the caller's verified token. So the console has to be told
whose rows it is showing, and it refuses rather than guessing: for a `jwt-verified` gateway there
is no single tenant to assume, and assuming the empty one would read an empty queue and write a
switch the gateway never reads. A gateway bound to one tenant through `static`, `env` or
`jwt-claim` is read from the same place the gateway reads it, and the console says that it assumed
rather than being told.

Ten pages, with a switcher across registered gateways and the customer (tenant) in view. They are
written for someone who has never read this README: plain words first, the technical name small
beside it, and no terminal command anywhere — everything the CLI can do has a button.

| | |
| --- | --- |
| **Home** | Whether anything is wrong, which is the question you ask every time rather than once: calls allowed, waiting and blocked over a chosen window, the oldest call waiting for you, how the tools are set, recent activity, and the gateway's status — running, protecting or watch-only, log intact, tools changed. A partial count is labelled as one. |
| **Waiting for you** | What is waiting for a human, with arguments as recorded and the limit it broke in plain words. Approve once, approve and label an unlabelled tool, or approve and don't ask again for a while (never offered for deleting or unlabelled tools). |
| **Tools** | Every tool the model can call, the description it is given beside what the upstream said, what it does, and what `decide()` returns for it right now, with the rule that produced it. Change what a tool may do and its input limits, turn it off, and review tools whose contract changed since they were pinned. |
| **Activity** | The audit log: newest first, filterable, every record a link, the hash chain shown per record, a check of the whole chain — including against a fingerprint saved earlier — and JSONL or CSV export. |
| **Safety check** | The scanner rules over the surface the gateway published, the same rules `hmcp-gateway scan` runs, each with what it means, how to fix it, a link to the page that fixes it, and which rules could not run. Downloadable as SARIF. |
| **Pre-approvals** | Standing grants, below, with a live preview of what a new one would and would not release. |
| **Suggestions** | What watch-only mode saw, and the rules it suggests, each applied through the same preview as a hand-written rule. |
| **Protection settings** | Every policy setting, rule and limit, editable, each with its consequence in plain words; the order checks run in; and the policy file itself in an editor that previews the diff and what it changes for each tool before it saves. |
| **Connections** | Add a server (from the catalog, the public list or a pasted README, with **Test it**). Connect Claude Code, Claude Desktop, Cursor, VS Code, Codex and the ChatGPT desktop app, GitHub Copilot CLI, Antigravity CLI, Devin Desktop (or older Windsurf), Junie or Roo Code to a gateway — the same plan `adopt` prints, then apply, then undo — or create a gateway from scratch. Edit its connected servers and settings, start, stop and restart it, read its log, and repair a gateway.yaml a hand edit broke. |
| **Settings & help** | Theme, the session, how protection works, and a glossary of every term. |

Every view has a URL, and the filters are in it — a refused-calls view or a single function is a link
you can paste to whoever is on call. `⌘K` jumps to a page, a gateway or a tenant.

The console binds to `127.0.0.1` only, authenticates with a token in `~/.hmcp/web-token`, checks
`Host` and `Origin`, and requires a double-submit header on everything that mutates. A key you
type or paste is sent from your browser to the console on this computer once; the console puts it
in the locked file `~/.hmcp/secrets.json`, and `gateway.yaml` refers to it by name. (A key inside a
pasted README is sent back once, in the same reply, to fill in the form you are looking at.) After
that it is never sent back or shown again. The console does read the locked keys, to run **Test
it**, and the toolbox reads them to start each server. It also writes gateway configs, because adding, changing
and removing a server, and connecting an app, are things the console does for you; each change
says what it will allow before it is saved, and anything that loosens protection asks you to
confirm it first. Policy changes are the ones described below: switching a function off, which can
only narrow the surface, and setting one tool's rule, which writes a single rule into
`policy.yaml`.

Anyone who can reach the port and read `~/.hmcp` can approve a destructive call, so there is
deliberately no option to bind it anywhere else.

### Switching a function off

The exposure switch on the Tools page takes one tool off the model's menu, on a server that
is already running. It is the only thing in the console that changes what a server exposes, and
like a standing grant it is deliberately weaker than editing the policy — in the other direction:

- **off** means off. The tool is withdrawn from `tools/list`, and `decide()` refuses it under
  `exposure.disabled` before tenant integrity, classification or any rule is weighed, so nothing
  reaches the upstream even from a client holding a stale tool list.
- **on** does not mean allowed. Switching a tool back on *deletes* the override and nothing more:
  the tool returns to whatever `policy.yaml` already said, which may still be deny or approve. The
  only state ever stored is "off, for this one tool", so there is no value anywhere in this
  database that can release a call `decide()` refuses.
- A tool policy refuses already has no switch to throw, and the console says so rather than
  offering a control that cannot change the outcome.
- Both directions are written to the audit log, as `exposure.disable` and `exposure.enable`.
- Switching a *write* or *destructive* tool back on asks once first, with a "don't show this
  again" for the reviewer who does not need telling twice. Switching anything off is never
  confirmed: it only ever narrows what the model can reach.

Overrides live in the approvals database, which the console and a running server already share,
so a toggle takes effect on the gateway's next call and needs no restart. They are keyed
`(component, tenant)`, because one database serves several gateways and several tenants by
default, and because a kill switch is one customer's to set and theirs to reverse.

This is why the console can own this one control while never writing a gateway config. Granting a
permission policy does not already grant remains an edit to the policy, reviewed in git.

### Setting what one function may do

The shipped defaults are the ones most people want: reads run, writes wait for a human, deletes
are refused, and a tool nothing has classified is refused rather than guessed at. They are
defaults, though, and every one of them is a decision somebody may need to take differently for
one function.

The Tools page asks two questions in plain words — what does this tool do, and what should
happen when it is called — and writes one rule:

```yaml
# Set from the console by ada on 2026-11-09:
# "it changes or creates something" → ask a human first, every time.
# Argument bounds copied from "small-notes".
- id: console-notes__create_note
  match: notes__create_note
  effect: write
  decision: approve
  on_violation: approve
  unknown_args: deny
  args:
    body:
      maxLength: 120
```

The same thing is `hmcp-gateway rule <tool>`, with `--bound`, `--clear` and `--list`; `classify`
remains an alias, because the refusal an unclassified tool hands the *model* names it.

**Bounds come with it.** `decide()` takes the effect, the decision *and* the argument bounds from
one rule — the first whose glob matches — so a per-tool rule placed above a bounding rule would
silently unbound the tool. It therefore copies that rule's `args`, `on_violation` and
`unknown_args`, says which rule they came from, and refuses to write an unbounded rule over a
bounded tool unless you say that is what you meant. The bounds are editable from the same dialog,
one row per argument the tool actually declares.

Because they are a *copy*, a later edit to the original does not follow. That is the one way the
two can drift apart, so the console derives the comparison from the policy each time and names
every difference — `body: this rule says at most 120 characters, "small-notes" says at most 80` —
with the remedy offered rather than applied. Nothing can tell a stale copy from bounds somebody
chose deliberately, and only a person can.

**Reverting removes the rule**, so the tool goes back to whatever the rest of the policy says —
including, if this rule was the only thing classifying it, back to being refused. The dialog says
which, because "revert" sounds strictly safe and is not.

#### What this costs, and what still holds

This ends the console's "can only ever narrow" posture. Anyone who can reach it and read
`~/.hmcp` can turn a refused `delete_*` tool into one that runs. Four things keep that from being
silent:

- the outcome is previewed against the real `decide()` before anything is written, bounds
  included — and stated as what happens to a *call*, not only as a verdict;
- reversing a `deny` or a hold that somebody wrote a reason for quotes that reason and asks once;
- the change lands as a readable line in the file you review in git, with a comment naming who set
  it and why, and `git diff` shows that rule and nothing else;
- it is in the audit log under `policy.tool-rule.set`, with both policy digests, the rule it
  overrode and the acknowledgement that was given. **HMCP001** then flags a write or destructive
  tool left reachable, on the console's own Findings page.

Set `policy_overrides: false` in `gateway.yaml` to keep the narrower behaviour: the console may
still classify a tool nothing classified, and still tighten anything, but it explains rather than
offering the control when a change would reverse a decision already made. `policy_writes: false`
stops all of it.

What the writer may do is bounded in code rather than promised, and tested clause by clause:

- it writes, rewrites or removes **one rule per tool** — id `console-<tool>`, `match` the literal
  tool name — and leaves every other rule identical **in value and in position**;
- the reserved id is not a licence. A rule sitting there that this did not shape is refused by
  name, not clobbered and not ignored;
- nothing outside `rules` changes, checked structurally rather than against a list of fields;
- no regular expression and no `coerce`. A pattern is compiled and run on every call inside the
  synchronous decision, so authoring one from a web form is a way to stall a gateway; that stays
  an edit you review. A rule that already carries one is carried over untouched;
- no tool a live gateway is not serving, no glob, no policy inlined in `gateway.yaml`, and never
  without the policy digest the preview was computed from.

### Leaving a new tool as a question rather than a wall

`defaults.on_unclassified` has always taken `approve` as well as `deny`, and was named in no
interface. Under `approve` a tool nothing classifies is held for a human instead of refused: nothing
runs unasked either way, but a tool that appears tomorrow is a question in the approval queue rather
than a wall. `deny` remains the default and the Tools page offers the switch. From the queue,
approving such a call can also classify the tool so it stops being asked about — that action can
only ever write `decision: approve`, because approving one call must not become a standing
permission.

A per-tool rule applies to **every tenant** of its gateway, unlike the exposure switch beside it:
policy is one file per process, and only the kill switch is keyed per tenant. On a tenant-scoped
gateway the Tools page says so in the three places it matters — beside the permission on the
function itself, and in both dialogs that write the file, naming the tenant the switch beside it is
set for — and the audit record carries `scope: all tenants`. A single-tenant gateway is told
nothing, because there is no second tenant to widen to.

### Pre-approving a class of request

A standing grant says "stop asking me about this particular kind of call". It is deliberately the
weakest form of a permission change:

- it matches a glob over the tool name, using the same vocabulary as `rules[].match`;
- its argument bounds are the same `ArgConstraint` vocabulary a policy rule uses, checked by the
  same function, so `amount: { max: 500 }` means exactly what it means in a policy;
- it always expires, and never more than 30 days out;
- it can cap how many calls it releases;
- it is revocable, and creation, every use and revocation are all written to the audit log;
- a glob that matches a family of tools must also set a use cap or argument bounds — an unbounded
  wildcard grant is refused, because that is a policy edit and belongs in `policy.yaml`.

It **cannot widen what policy permits.** A grant is only consulted for a call that policy already
routed to a human, so it can spare you a question but never answer one you were never asked: an
over-broad grant still cannot release a call that `decide()` denied. A grant whose bounds reject
the arguments is simply not a match, so the call goes to a human as it would have anyway — a
narrow pre-approval can never *block* something you would have waved through.

The settings page previews a draft against the tools that exist right now, before anything is
saved, so the blast radius is visible at the point of decision.

## Policy

One file governs both halves.

```yaml
version: 1

enforcement: enforce       # enforce | observe. Observe runs every call and only records
                           # what this policy would have decided; see "Start by watching".

defaults:
  mode: read-only          # read-only | approve-writes | locked
  on_unclassified: deny    # a tool with no effect is not reachable.
                           # `approve` holds it for a human instead of refusing it.

rules:                     # first match wins; the id is recorded in the audit log
  - id: allow-reads
    match: "{get,list}_*"
    effect: read
    decision: allow

  - id: create-invoice
    match: create_invoice
    effect: write
    decision: approve
    args:                  # checked before the decision is honored
      amount: { min: 1, max: 50000 }
      currency: { enum: [usd] }

  - id: transfers           # bounded, and allowed to run inside the bounds
    match: transfer_funds
    effect: write
    decision: allow
    on_violation: approve   # outside them a human decides; deny is the default
    unknown_args: deny      # an argument no bound claims is refused
    args:
      transfer.amount:   { min: 1, max: 500 }   # a path, not just a key
      transfer.currency: { enum: [usd] }
      items:             { maxItems: 20 }
      items[].qty:       { max: 10, sum_max: 50 }

  - id: no-deletes
    match: "{delete,purge}_*"
    decision: deny
    reason: this deployment never deletes records

tenant:
  field: org_id
  aliases: [organization_id]
  source: { kind: env, name: BILLING_ORG_ID }   # or header | jwt-claim | static
  inject: [path, query, body]
  on_mismatch: deny

egress:
  allow: ["api.example.com"]       # exact, "*.example.com", or either with :port
  methods: [GET, POST]
  max_body_bytes: 1048576
  max_redirects: 0
  block_private_ips: true

approvals:
  mode: both               # elicit | cli | both | deny
  ttl_seconds: 300
  single_use: true

audit:
  path: ~/.hmcp/audit.jsonl
  hash_chain: true
  redact: [memo]
  on_failure: refuse       # a permitted call does not run if it cannot be recorded;
                           # `continue` runs it anyway

tool_budget: 20
```

### Argument bounds

A bound is checked *before* a rule's decision is honored, so a rule that permits transfers under
500 cannot permit one over it. What happens to the one over it is `on_violation`:

- **`deny`** — the default, and what a bound has always meant here. The call is refused. A rule
  that approves transfers under 50,000 refuses one over it rather than sending it to a human who
  might wave it through.
- **`approve`** — the call is held, bound to those exact arguments and single-use. This is the
  state a tool toggle cannot express: inside the limits the call runs with nobody asked, outside
  them a person decides, and approving one call cannot release a larger one on the same tool.

A constraint's key is an argument **path**, so a bound can reach a value that is not at the top
level: `transfer.amount`, `items[]`, `items[].qty`. `[]` means every element — a specific index
is refused, because bounding one element and leaving the rest unbounded is never what the author
meant. An unwritable path fails at load, not at call time, because a bound that matches nothing
reads as protection and provides none. `sum_max` bounds the total across a fanned-out path:
without it, `items[].qty: { max: 10 }` is satisfied by a thousand items of ten.

Two things about bounds are deliberately strict, because the lenient reading of each is a way
around the bound:

- **A bound on a value requires that value.** An absent argument does not satisfy a bound written
  about it: the upstream applies its own default instead, which is the unbounded value the bound
  existed to prevent. Set `optional: true` where a tool genuinely has a safe default.
- **A numeric bound wants a number.** `Number("500")`, `Number(true)` and `Number([500])` all
  produce a value that satisfies `max: 500` while the upstream may read the argument as a string,
  a flag or a list. Set `coerce: true` to accept one anyway.

Two bounds exist because the regular expression people write for them is nearly right, and a
bound that is nearly right is the one nobody notices is open:

```yaml
args:
  path:
    within: /srv/project          # must resolve under this directory
  url:
    host: [api.example.com, .internal.example.com]
```

`within` compares after resolution, so `..` cannot climb out and `/srv/project-evil` is not
inside `/srv/project` — which `startsWith` would have admitted. A relative value is resolved
against the bound rather than against whatever directory the client happened to launch the
gateway from, a NUL byte is refused (it truncates the path inside a C library), and so is a
`file://` URL wearing a path's clothes. The bound itself must be absolute, because a gateway is
started from wherever its client is and a relative bound would mean somewhere different on every
machine. **It is lexical:** a symlink *inside* the directory pointing out of it is not caught,
since following it would mean touching the filesystem on every decision.

`host` leans on URL parsing rather than string matching, so userinfo
(`https://api.example.com@evil.test/`), case, punycode and a trailing dot are already settled. An
entry starting with a dot means the domain and everything under it. A scheme with no host to
bound — `file:`, `javascript:` — is refused rather than passed.

`unknown_args` decides what happens to an argument no constraint claims: `allow` (the default,
and an open world), `deny`, or `approve`. Without it a bound describes less than it appears to —
`amount` is bounded while `amount_cents` or `force: true` reaches the upstream unchecked. A bound
on a container claims everything beneath it, so bounding `items` does not leave its elements
unclaimed. A rule written from the console's Tools page or `hmcp-gateway rule --bound` that does
not say otherwise gets `unknown_args` equal to its `on_violation` (`deny` unless you chose to be
asked); a rule with no bounds keeps `allow`, and a policy file you wrote keeps the `allow` default.
Because a required input is sent by every call, leaving one unmentioned refuses (or holds) every
call: both warn by name. An empty bound such as `to: {}` (the console's “Allow any value”) claims an
input with no limit on it.
`hmcp policy` prints the bounds and both settings per rule, and the console's
Tools page shows them beside the verdict, because "Allowed" for a bounded tool means allowed
*within these*.

A violation names the bound it broke and the value that broke it — in the audit log, in
`hmcp pending`, and in the console. It is never told to the *agent*, which gets only that the
arguments were out of bounds: the detailed message names the limit, which would make a refusal an
oracle a model can binary-search. A value under a key in `audit.redact` appears as `<redacted>`
there too, so configuring a value out of the record keeps it out of every place the record is
read. An unparseable pattern in a policy is a closed door, not an open one.

### Tightening a bound on a running gateway

A change to `policy.yaml` is adopted without a restart. This is on by default, and only for a
policy kept in its own file.

It exists because of an asymmetry that made the product worse the more precise you tried to be.
The console's exposure switch took effect on the next call, because it is a row in a database
both processes read, while narrowing an argument bound meant an edit and a restart. The blunt
control was the fast one and the precise one was slow — so anyone reacting to something in
production reached for switching the whole tool off.

Three properties make it safe to leave on:

- **All or nothing.** A reload either replaces the policy or leaves the one already in force.
  There is no state in which half of a file is being enforced, and a call is decided against one
  snapshot: the gateway takes it once per call, so a reload landing mid-call cannot have the
  classification read one policy and the rules another.
- **It fails closed.** A file that does not parse, or does not validate, leaves the previous
  policy enforcing. This is what makes the common case safe rather than lucky: a half-written
  file is what a reader sees mid-save, and an empty one is not a policy that allows everything —
  it is not a policy at all.
- **It refuses what it cannot actually apply.** Most of a policy is consumed once, at startup:
  the egress guard is built from `egress`, the audit log holds `audit`, the approvals database is
  opened from `approvals.store_path`, the tenant is resolved from `tenant`. Swapping the policy
  object would leave those reading the old values while the rules read the new ones, and the
  console would show the new digest for a process enforcing a mixture. So a change to any of them
  is refused *in full* — including any rule changes in the same edit — and reported as needing a
  restart.

What is left is the posture, the rules, and the approval mode: every argument bound, and what
happens to a call outside one. Every outcome is logged and written to the audit log whether or
not it was adopted, under `policy.reload` and `policy.reload-refused` — "the policy on disk
changed and this process refused it" being exactly the thing an auditor cannot see anywhere
else. After a reload the gateway republishes its policy digest, so the console stops reporting a
running process as enforcing something other than what is written down.

A policy written inline in `gateway.yaml` is deliberately not reloadable: the rest of that file
configures upstream child processes and transports that a reload cannot touch, so adopting its
rules while ignoring everything else in the same edit would be worse than not reloading. Set
`policy_reload: false` in `gateway.yaml` where policy must only ever change with a deployment.

Watching is a poll of the file's mtime, size and inode rather than `fs.watch`, because a watch on
a file follows the inode — and the safe way to write a config file is to write a temporary one
and rename it over the original, which is what every editor and deploy tool does and what would
leave a watch pointing at a file nobody will write again.

This does not make policy a live control surface in the way the exposure switch is. A bound is
still something you edit and review in git; what changed is that the review, not the restart, is
the thing standing between the edit and the effect.

> **Upgrading.** The requirement that a bound on a value also requires that value is a behaviour
> change in the safe direction. A policy that relied on an absent argument satisfying its bound
> will start refusing or holding calls it previously waved through; `optional: true` restores the
> old reading per constraint.
>
> `bindingHash` changed framing, so every digest changed, but an approval already granted when
> the new build is deployed still releases the retry it was granted for. Each row records the
> scheme it was written under, and a digest is only ever matched against rows carrying that same
> scheme — so supporting the old framing cannot let an old digest release a new row. No new row
> is written under it and approvals expire, so it stops matching anything within minutes of an
> upgrade.

### The gateway's own sign-in

An optional block for an OAuth authorization server built into the gateway, so an AI app can add
it as a connector and a person signs in once with a connect code (see
[Connect claude.ai or ChatGPT](#connect-claudeai-or-chatgpt)). With the block on (`enabled: true`,
the default once the block is written), the gateway serves the sign-in over HTTP, and `/mcp` accepts
only the tokens it issues. Without the block, or with `enabled: false`, nothing changes.

```yaml
authorization_server:
  enabled: true                  # the default once the block is written
  store_path: ~/.hmcp/oauth-server.sqlite
  sign_in: connect-code          # the only kind so far
  redirect_uris:                 # https, written exactly as a parser would; no fragment, no user
                                 # name or password; http only to localhost, 127.0.0.1, [::1]
    - https://claude.ai/api/mcp/auth_callback
    - https://claude.com/api/mcp/auth_callback
    - https://chatgpt.com/connector_platform_oauth_redirect
  allow_loopback_redirects: false
  dcr:  { enabled: true, max_unused_clients: 500 }   # clients may register themselves
  cimd: { enabled: true, allow_hosts: [claude.ai, claude.com, chatgpt.com] }  # public DNS names
  access_token_seconds: 3600     # 300 to 86400
  refresh_idle_days: 30          # 1 to 90, and no more than connection_max_days
  connection_max_days: 90        # 1 to 365
  rate_limits:                   # per caller, in memory, per process
    token_per_client: { limit: 60, window_seconds: 60 }    # per app; per app and address if public
    token_per_ip:     { limit: 120, window_seconds: 60 }
    register_per_ip:  { limit: 60, window_seconds: 3600 }
    revoke_per_ip:    { limit: 60, window_seconds: 60 }
    authorize_per_ip: { limit: 20, window_seconds: 60 }    # opening the sign-in page
    decision_per_ip:  { limit: 60, window_seconds: 60 }    # the sign-in page's Allow/Deny form
  max_open_sign_ins_per_ip: 10   # sign-in pages one address may have open at once (1 to 1000)
  trusted_proxies: []            # with --trust-proxy: empty trusts loopback and private networks;
                                 # a list (addresses or CIDR ranges) trusts only it and loopback
```

With it on, the gateway refuses to start over HTTP for any of these, each naming the fix:
no `--public-url`; a public URL that is not `https` (except on localhost, 127.0.0.1 or [::1]) or
that has a path, query, fragment, or user name or password; a plain-http public URL with a bind
other machines can reach (`--host`); `HMCP_GATEWAY_TOKEN` set; a `tenant`
block of any kind; an `admin` block; or any upstream with `credential_passthrough` on. Over stdio
the block is ignored with a warning. It is read once at startup, so a policy reload that changes it
is refused and needs a restart, like `tenant` and `audit`; and while it is on, a `gateway.yaml`
edit that turns on `credential_passthrough` is not applied either.

## Scanner rules

| id | severity | what it catches |
| --- | --- | --- |
| HMCP001 | high | a write or destructive tool reachable with `decision: allow`; one bounded but left with `unknown_args: allow`; a bound naming an argument no tool it matches declares |
| HMCP002 | high | a tenant boundary left agent-settable, or a multi-tenant surface with no tenant policy |
| HMCP003 | medium | a collection read with no pagination ceiling |
| HMCP004 | high | a credential in a description, an example, or a base URL |
| HMCP005 | high | prompt injection — instruction overrides, injected roles, secrecy, exfiltration, urgency, invisible characters |
| HMCP006 | medium | a schema loose enough to forward whatever the model invents |
| HMCP007 | high | an upstream the policy does not permit, plaintext HTTP, or a private address |
| HMCP009 | medium | over budget, or two tools a model cannot tell apart |
| HMCP010 | high | auditing disabled, the chain off, or approvals that can never be given |

Run them over a gateway's upstreams with `hmcp-gateway scan`. `--sarif` feeds code scanning, and a
high-severity finding exits non-zero. The console's **Findings** view runs the same rules over the
surface a gateway published, so the two cannot disagree about one gateway.

HMCP005 is the one that earns its place here: it reads the descriptions a third-party server
advertises, which the model is given as instructions. That is a threat you have whether or not you
use this.

## Layout

```
packages/
  core/            policy schema, the decision engine, the enforcement pipeline, approvals,
                   standing grants, the tool inventory, audit, redaction, egress
  scanner/         the nine rules, with SARIF and markdown reporters
  gateway/         hmcp-gateway: agent ↔ upstream MCP proxy; catalog/ is the ready-made
                   servers the console offers, packs/ the ready-made rules for them
  cli/             hmcp: opens the console (the default command), approvals, audit, policy
  web/             hmcp-web: the review console (src/ is the backend, ui/ the React app)
examples/
  gateway/         a gateway config and policy
```

Everything security-relevant lives in `core`, so the gateway enforcing a call and the console
describing it cannot drift apart.
`decide()` is pure and synchronous on purpose: if enforcement ever needed to reach the network to
make a decision, that would be a hole rather than a feature.

## Testing

```bash
npm test
```

The ones worth knowing about:

- **Decision tables** over every effect × rule × posture × tenant combination, including the
  default-deny path for an unclassified tool.
- **Argument bounds** — a call inside the limits runs untouched and one outside them is held or
  refused as `on_violation` says; a bounded argument that is simply omitted does not satisfy its
  bound; `"500"`, `true` and `[500]` do not satisfy `max: 500`; a bound reaches
  `transfer.amount` and every `items[].qty` and names the element that broke it; `sum_max`
  catches a thousand items of ten; `unknown_args: deny` refuses `force: true`; a rule's bounds
  apply to a tool the upstream never classified; and the agent is never told the limit.
- **Approval binding** — an approval for `{amount: 10}` does not release `{amount: 49000}`, a
  spent grant does not release a second call, and an expired one does not release anything. The
  tool and the arguments cannot be confused for one another in the digest, and a value JSON
  cannot carry is refused rather than stringified into a collision.
- **SSRF** — the guard refuses `127.0.0.1`, `169.254.169.254`, IPv4-mapped and NAT64 forms of a
  private address, a hostname that resolves into private space, plaintext HTTP, credentials in a
  URL, an oversized response, and a redirect to an off-allowlist host.
- **Audit tamper-evidence** — verification passes on a clean log and fails on an edited, removed,
  reordered or forged record.
- **The gateway against a real upstream MCP server** that advertises a dishonest `readOnlyHint`
  and an injected description, over both stdio and Streamable HTTP, with the tenant taken from a
  signature-verified token and the caller's credential passed through.
- **All nine scanner rules**, each individually and together on a target built to trip every one.
- **Policy reload** — a tightened bound applies to the next call on a running gateway, with no
  restart; a loosened one stops the call being asked about; an invalid or half-written file
  leaves the previous policy enforcing; a change to `egress`, `audit`, `tenant` or the approvals
  path is refused in full, taking any rule changes in the same edit with it; a file replaced by
  rename is noticed; and every outcome reaches the audit log.
- **The binding scheme transition** — an approval granted under the previous framing still
  releases the retry it was granted for, is still single-use, still does not release different
  arguments, and an old digest cannot release a row written under the new framing.
- **Two processes opening the store at once** — one database is shared between every gateway and
  the console by default, so this is the ordinary case. Putting a *new* database into WAL mode
  takes an exclusive lock, and the store now waits out whatever is holding it: a reader, which
  `busy_timeout` covers only because the timeout is set first, and a writer, which it does not
  cover at all and which is why the conversion retries. The contention is staged in-process
  wherever the assertion is about timing, because observing a lock held by a child process means
  asserting that the test lost a race.
- **Standing grants** — matching, expiry, use caps, revocation, that concurrent calls cannot
  exceed a cap, that a grant whose bounds reject the arguments falls through to a human rather
  than denying, and that an over-broad grant still cannot release a call policy denied.
- **The bounded audit query** — that a malformed line is skipped and counted rather than thrown
  on (directly contrasted with `readAuditLog`, which throws), that paging covers every record
  exactly once, that a record spanning a read boundary survives, and that a page costs far less
  than the size of the log.
- **Which tenant the console speaks for** — that a gateway resolving its tenant per request is
  refused rather than guessed at, both for reading a queue and for writing a kill switch; that a
  named tenant's switch is written into that tenant and nowhere else; that one tenant's switch is
  invisible to another; that a tenant which could be spelled two ways is refused; and that a
  gateway with no tenant configured refuses a request naming one.
- **The published tool surface** — that publishing replaces the previous set rather than merging
  into it, so a tool an upstream stopped offering disappears; that one component's surface cannot
  reach another's; that the writing process is recorded, so two gateways sharing a component
  cannot be blended into a surface neither serves; and that the kill switch refuses a surface no
  live process confirms.
- **Schema migration** — that a database written before versioning existed upgrades without
  losing rows, that one stamped before `tool_inventory` existed gains it, and that nothing is
  backfilled, because "unknown" is the only honest answer for a gateway that has not run.
- **The exposure switch** — that a switched-off tool is refused before tenant integrity and
  before any rule, that the refusal names the switch and never reaches the upstream, that the
  tool leaves the advertised list in a server already running and comes back when switched on,
  that switching one on hands it back to policy *and no further* (a tool policy denies stays
  denied), that both directions are audited and a change that did not happen is not, and that
  overrides are scoped per server so a shared database cannot switch off the wrong tool.
- **The console's API** — that a request with no session, a foreign `Origin`, an unexpected
  `Host`, or no CSRF header is refused; that a path cannot escape the UI root; that creating a
  pre-approval writes an audit record and leaves the chain verifiable; that a grant which cannot
  be audited is withdrawn rather than left usable; and a sweep asserting no response body
  contains an upstream credential.

## Looking at it before trusting it

Four documents, for anyone who has to decide whether to put this in front of
their own agents:

| | |
| --- | --- |
| [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) | Who is trusted with what, what this is built to stop, and — the half worth reading — what it does not stop |
| [`docs/SELF-AUDIT.md`](docs/SELF-AUDIT.md) | What an adversarial review of this codebase found, what was fixed, and what is still open |
| [`docs/AUDIT-FORMAT.md`](docs/AUDIT-FORMAT.md) | The log format and the hash definition, in enough detail to verify a log without running this |
| [`SECURITY.md`](SECURITY.md) | How to report something, and what is explicitly not a vulnerability |

`docs/tools/verify-audit.mjs` checks an audit log with no import from this
project at all, written from the format document alone — so checking a log
does not mean trusting the binary that wrote it:

```bash
hmcp audit verify -f ~/.hmcp/audit.jsonl            # prints the head
node docs/tools/verify-audit.mjs ~/.hmcp/audit.jsonl <head-you-recorded>
```

## Limits worth knowing

- The audit log's hash chain makes tampering *evident*, not impossible. Anyone who can write the
  file can rewrite the chain from a chosen point; detecting that needs the verified head stored
  somewhere else. Appends are guarded by a lock file, so one log can be shared by several
  processes on one machine, but not over a network filesystem.
- `tenant.source: jwt-claim` reads the claim without verifying the token's signature. The token is
  our own credential rather than attacker-supplied input, so there is nothing to forge; it exists
  to avoid duplicating the tenant id in a second environment variable.
- Prompt-injection detection is pattern-based. It catches the known shapes and will miss novel
  phrasings, so it belongs behind the structural controls — read-only defaults, approvals, egress
  limits — not in front of them. Note what that ordering buys: a tool's description never reaches
  a decision. `decide()` and `classify()` read the name, the effect, the arguments and the
  upstream's annotations, and nothing reads the description, so injected text cannot change a
  verdict however novel its phrasing. It is advertised to the model, scanned, and displayed —
  that is all.
- `strip` replaces a description wholesale, so a false positive costs the model the information it
  needs and it will misuse the tool rather than fail. That is a lossy default rather than an unsafe
  one — nothing in `decide()` reads a description — and it is narrowable: `on_injection` per
  upstream, and `injection_overrides` per tool, where `accept` passes the original text through for
  a finding somebody has reviewed. Accepting one changes no permission, for the same reason the
  default is safe: a description never reaches a verdict. What it cannot do is make the finding
  disappear — the audit record is written either way, the console still names the patterns that
  matched, and `accept` is per-tool only, so there is no way to switch injection handling off
  across a surface.
- A refusal tells the agent only that a tool was switched off, not who switched it off or the
  reason they typed. Those stay in the audit log and the console. The agent is the operator's own,
  and the upstream never sees either string, but a reason can carry the circumstances of an
  incident and a model influenced by injected text elsewhere could carry it out through a tool
  that is still allowed.
- Untrusted text is escaped where it is printed, not where it is stored. JSON escapes control
  characters on the way into the audit log, so the file is safe to `cat`; it is parsing a record
  back and printing it that would otherwise let an upstream rewrite a terminal, so every line the
  CLI emits passes through one escaper.
- A stdio upstream is a child process. The gateway controls its environment and arguments, but
  once running it is a local process and the egress allowlist does not apply to it; only HTTP
  upstreams pass through the guard.
- Effect inference for an upstream MCP tool falls back to name shape, which is a heuristic. That
  is why anything unmatched stays unclassified and therefore refused, rather than being guessed
  into the read bucket — including a tool that claims `readOnlyHint` under a name that does not
  say so. The heuristic cuts the other way too: a server that names a destructive tool
  `get_status` is believed, because nothing but its name is known. A policy rule is the only
  classification a person wrote. In the other direction, a name that starts with a recognised
  mutating verb (`edit`, `deploy`, `transfer`, `exec`, `erase`, `kill` and several dozen more) is
  classified as a write or as destructive, which under `approve-writes` means it is held for a
  person rather than refused as unknown.
- `hmcp audit verify` cannot tell that the *newest* records were removed: a log cut short is a
  valid, shorter log. Detecting that needs the last hash and sequence number kept somewhere the
  log's writer cannot reach.
- A standing grant trades the exact-argument binding for not asking twice. Everything else about
  it is bounded, but that trade is real: within its pattern, its argument bounds, its expiry and
  its use cap, calls run without a human seeing them. The narrower the grant, the less this
  matters. Two things a grant does not do: it does not release a call that a rule's bound was
  holding for a human unless the grant itself bounds that argument, and it says nothing about
  arguments it does not name — a grant on `amount` covers a call with any `to`. A grant over
  several tools, whether written `notes__*` or `{delete_all,drop_db}`, needs a use count or an
  argument bound as well as its expiry.
- A tenant value taken from the environment or written in the policy is trimmed and must be made
  of letters, digits and `. _ : @ -`. A gateway given anything else does not start, because the
  kill switch for that tenant could never be written.
- Over HTTP a gateway holds at most 256 sessions at once and answers 503 beyond that; idle ones are
  dropped after ten minutes.
- A tool switched off in the console is withdrawn from `tools/list`, and the MCP SDK rejects a
  call to a tool it is not advertising as an unknown tool name — before our pipeline runs, so
  that one attempt is not itself written to the audit log. The switch being thrown is recorded,
  and a call made in the window before the server next syncs is refused and recorded in full; it
  is only a stale client calling an already-hidden tool that leaves no record of the attempt.
- The console resolves a tenant from its *own* environment, so "this server would refuse to
  start" means in the console's process, which may not be the server's. It is reported as such
  rather than presented as the server's state.
- The combined audit view attributes records by `component`, because a record does not carry a
  registry id and several servers may share one log. Where a shared log makes attribution
  ambiguous the console says so rather than guessing.

## License

Free to use, including at work, and you may change it for your own use. You may not sell it,
publish it, share copies of it, or offer it to others as a service. The terms are the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0)
with an added permission for personal use; see [`LICENSE`](LICENSE). © 2026 Aditya Das
