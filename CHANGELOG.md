# Changelog

Written for someone upgrading, or deciding whether to.

Formatted after [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [semver](https://semver.org/), with the pre-1.0 caveat that a
`0.x` minor bump may change behaviour where a security finding requires it —
each one is listed under **Changed** with what to do about it.

## [0.2.5] - unreleased

### Added

- **Add your toolbox to claude.ai or ChatGPT as a custom connector.** A
  gateway served over HTTPS can now sign apps in itself, so claude.ai's
  "Add custom connector" (and ChatGPT's) can use it as one connector in
  front of all your servers: every call those apps make is checked against
  your rules and recorded in Activity under the person who signed in.
  Tested end to end with claude.ai.
  - Turn it on with an `authorization_server` block in the policy and
    `--public-url https://<your address>` (see "Connect claude.ai or
    ChatGPT" in the README). It needs an HTTPS address in front of the
    gateway; plain http only works on this computer.
  - Each person signs in with a one-time connect code:
    `hmcp-gateway connections code --label "<device>" --actor <person>`.
    `connections list` and `connections revoke <id>` (or `--all`) show
    and end connections; a revoked app is refused on its next call.
  - The sign-in page says where you'll be sent back to (checked) and what
    the app calls itself (not checked), and runs no scripts.
  - Tokens last an hour and renew; a replayed one signs that connection
    out. Only fingerprints of codes and tokens are stored, in a separate
    locked file.
  - Limits per address on registering, signing in and getting tokens, all
    settable in the policy. Behind a reverse proxy, use `--trust-proxy`
    (and `trusted_proxies` to name it).
  - Activity records sign-ins, tokens and revocations, and each call names
    the person (`oauth:<person>`) and which connection made it.
- Calls from claude.ai connectors show as "Your AI app (calls itself Claude
  Code or a claude.ai connector)": that is the name they report.

### Changed

- A gateway given a public address that isn't on this computer now
  refuses to start unless something checks who is calling (a token, or
  this sign-in), so a reverse proxy in front of it can't open every tool
  to anyone.

## [0.2.4] - 2026-11-30

### Added

- **Update a connected app to the current toolbox in one click.** When an AI
  app you connected runs an older copy of your toolbox (an earlier version,
  or a copy in a project folder), its card on Connections says so and offers
  **Update**. One click changes only that app's toolbox entry; its other
  servers and settings, and its Undo, stay as they are. It only ever moves an
  app forward to a published copy: never to a project folder, never to an
  earlier version. Activity records it as "Updated Claude Desktop to use
  toolbox 0.2.4".
- For people embedding the gateway: `serveHttp` takes `routes` (extra
  exact-path pages) and `authenticate` (a caller check consulted for `/mcp`
  first), the plug-in point for the coming sign-in for claude.ai and ChatGPT
  connectors. Without them the gateway behaves as before. A caller check can
  never have its token passed to an upstream, name a non-normalised tenant,
  or get an `hmcp:admin` token into `/mcp`.

### Changed

- A response that fails after it has started is cut off rather than left
  waiting.

**What to do:** after upgrading, open the console (`npx hardened-mcp`) and
look at Connections: any app still on an older toolbox shows **Update**.

## [0.2.3] - 2026-11-30

### Added

- **Connect your AI app in one click.** Connections and the setup guide now
  open with a card for each AI app on this computer (Claude Desktop, Claude
  Code, ChatGPT desktop & Codex, Cursor, VS Code and others). Each card says
  which of the app's MCP servers will move behind your toolbox and which
  stay, and why. One click makes a toolbox if you have none, moves the
  servers that pass a test, takes them out of the app, and shows what moved,
  what stayed, any web address it allowed, and what isn't recorded. No
  project folder and no adding servers by hand. Running it again is safe.
- **What one click may allow by itself is narrow.** Only a server's own plain
  `https://` address. A wildcard, an IP address, a local name, or a toolbox
  that already reaches your local network waits for your OK. A second app
  must confirm before joining a toolbox that holds another app's servers and
  keys.
- **Undo connecting X** puts the app back as it was and reverses only what
  that click did. It removes a toolbox only if the click made it, nothing
  else uses it and you haven't changed it. It stays on the app's card after
  a reload.
- **Tools show straight after connecting**, from the test, read-only until
  the app restarts and the live list arrives.
- **Activity names the app that made each call**, as the app reports itself:
  "Your AI app (calls itself Claude)". The name is not checked and never
  decides anything. Records gain an optional `client` field (see
  `docs/AUDIT-FORMAT.md`); older logs still verify.
- The GitHub server's rules now cover the tools GitHub's hosted server really
  offers (from a recorded run): its 27 reads run, the other 19 ask first
  (deleting a file and merging are marked as not undoable), and the GitHub
  card starts read-only.

### Changed

- **One set of plain words across the console:** toolbox, server, app, and
  "How careful the toolbox is". Servers are named the way people know them
  ("GitHub", "Figma"), including ones brought in from Claude Desktop
  extensions.
- A toolbox with no label is named after itself ("Main"), not its file path.
- A toolbox whose id changed (removed and added again) is still recognised
  by the folder the app runs, so Connect and every Undo keep working.
- When an AI app starts the same toolbox twice (Claude Desktop does), the
  tool list stays live while either copy runs, and a stopped toolbox is
  never shown as running.
- "Also record what Claude Code does by itself" starts unticked, and says
  plainly what it does while the toolbox only watches and once it protects.

**What to do:** nothing is required. To use the one-click connect, open the
console (`npx hardened-mcp`), go to Connections and pick your app. An app you
connected with an earlier version keeps working.

## [0.2.2] - 2026-11-29

### Changed

- **Limits now catch what they don't mention.** A rule you make in the
  console that limits some of a tool's inputs treats any input those limits
  don't mention like a call outside them: blocked, or held for you, as you
  chose. So `force: true` no longer slips past a limit on `amount`. The rule
  editor has a new setting, "Anything else the tool is sent" (Block it / Ask
  me first / Let it through), lists every input it would catch, required
  ones first, and offers "Allow any value" for an input you want let
  through. The preview says when every call would be blocked.
  **What to do:** nothing for existing rules; they keep their setting. When
  you add limits to a tool, check the list of inputs the editor shows.
- Rules without limits, and policies written by hand, behave exactly as
  before.
- Editing a rule keeps its setting unless you change it, and removing a
  rule's limits still asks you first.

### Added

- The Tools page flags a rule that leaves some inputs unlimited, and the
  tool's details name them, nested ones included, and say "and any other
  input the tool accepts" when the list can't be complete.
- `hmcp-gateway rule` warns when a required input isn't mentioned by any
  limit, because every call would then be refused.

## [0.2.1] - 2026-11-29

### Changed

- **The Tools page says why, once per server.** A new Simple view, now the
  default, groups each server's tools into "Looks at things", "Makes
  changes", "Deletes or overwrites" and "We're not sure what it does", with
  one sentence saying why they are in that state, plain tool names with the
  code name beneath, and warnings shown without opening anything. The old
  list is still there under **Detailed**, and the console remembers which
  one you prefer.
- Statuses never sound safer than they are: while the toolbox only watches
  they say "would be blocked" and the off switch stays; limits, approvals
  that are switched off, pre-approvals, hidden tools and changed tools held
  back are each named.
- Changing how careful the toolbox is now has one button for all servers,
  which opens the setting on the Protection page.

### Fixed

- A tool that asks first while approvals are switched off was called
  "can never run" even when a pre-approval covered it; its pre-approved
  calls do run, and the console now says so.

## [0.2.0] - 2026-11-29

The theme of this release: your AI app's tool calls should go through the
toolbox, and the console should tell you plainly when they don't.

### Added

**Bring an app's own servers into the toolbox**

- Connecting an app now lists every MCP server that app runs on its own:
  the servers in its settings file and, for Claude Desktop, its installed
  extensions. Tick the ones to bring in. Each is test-started first, and only
  the ones that start are moved: their keys go to your locked keys, the
  toolbox gains the server, and only then is it taken out of the app's
  settings. **Undo** puts the app's settings back exactly.
- A server is left where it is, with the reason, when moving it would lose a
  protection or a key: it limits which tools the app may use, it is switched
  off, it carries a key inside its command or address, or the app fills in a
  value from its own environment.
- Claude Desktop extensions are never changed by hardened-mcp. The console
  tells you to switch one off in Claude and shows "Still on" until you do.
- Connectors you added on claude.ai run in your Claude account, not on your
  computer, and the console now says so instead of implying they are covered.

**More AI apps**

- "Connect an app" and `hmcp-gateway adopt` now support GitHub Copilot CLI,
  Antigravity CLI (formerly Gemini CLI), Devin Desktop (formerly Windsurf),
  JetBrains Junie, Roo Code, and **Codex and the ChatGPT desktop app**
  (`~/.codex/config.toml`). Codex's settings are edited in place, keeping your
  comments and formatting, and a file in a form that can't be edited safely is
  refused with nothing changed.

**Make hmcp the only way Claude changes GitHub**

- A card on Connections lists every route to GitHub that skips the toolbox
  (Claude Code's terminal, a `gh` login, saved git or SSH credentials, tokens
  in the environment, other apps' GitHub servers, Claude's own GitHub access)
  as open, made harder, or can't check. It never calls a route closed that it
  can't see.
- One click blocks `gh`, `git push` and GitHub's API in Claude Code, with
  Undo. The two routes only you can remove (Claude's GitHub app on
  github.com, and the claude.ai connector) get links to the exact pages.
- "Let Claude change GitHub through hmcp" switches a read-only GitHub server to
  one that can make changes, adds GitHub's rules below your own, and refuses
  if any tool would end up less strictly guarded than before. "Check it works"
  grades every tool the server lists and says what each change will meet.

**Guard every Claude Code tool**

- `hmcp-gateway guard install` (or the card on Connections) puts the toolbox in
  front of every tool Claude Code uses: connectors, plugins, the terminal and
  file edits. Each call is allowed, refused, or held in Waiting for you, and
  every one is written to the activity log. If the guard itself fails, the
  call is refused rather than let through.
- Edits to Claude Code's settings and to hardened-mcp's own files are always
  held for you, so the AI can't switch its own guard off.
- The same check is available to agents built with the Claude Agent SDK:
  `hmcpGuardHooks()`.

### Changed

- The Activity page refreshes its newest entries every few seconds; you no
  longer have to press Refresh to see a call that just went through.
- Wording that said an app's servers "already go through your toolbox" is
  gone: it was false for any app that also runs servers of its own.
- `adopt` writes `"type": "stdio"` in VS Code's settings, as connecting from the
  console already did.

### Known limits

- Calls made through an AI app's own cloud connectors (Claude, ChatGPT and
  Gemini all have them) run on that company's servers and can't pass through
  a toolbox on your computer. Remove the app's own access at the service to
  make the toolbox the only way in.
- The new apps' settings locations come from each vendor's documentation and
  have not all been tried against a real install yet.
- The GitHub pack's tool names predate GitHub's current server; until it is
  refreshed from a recorded run, tools it doesn't name fall to your toolbox's
  stance.

## [0.1.0] - 2026-11-28

### License

hardened-mcp is released under the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0),
with an added permission for personal use: free to use, including at work, and you may change it
for your own use, but you may not sell it, publish it, share copies of it, or offer it to others
as a service. See `LICENSE`.

The first release.

### The shape of it

A policy gateway for MCP servers you did not write. An agent points at the
gateway instead of the server; the gateway decides what passes and writes down
every decision. See the README for what it enforces, and
`docs/THREAT-MODEL.md` for what it does not.

### Added

**Setting it up from the console, without learning the config files**

Run `npx hardened-mcp`. It opens the console in your browser, already signed in, on a
getting-started guide. Everything below happens in the browser.

- **A getting-started guide** in seven steps: Welcome, Check your computer, Add
  your first server, Connect your AI app, Try it, Choose how careful to be, and
  You're set. It is always at `/start`, and under Settings & help.
- **Check your computer** finds Node.js, uv, Docker, Python and Git, and for
  anything missing shows how to install it on Mac, Windows or Linux. On a Mac,
  uv (which servers written in Python need) is one line to copy into Terminal.
- **A catalog of ready-made servers**: Files on this computer, GitHub, Notion,
  Linear, Sentry, Playwright, Fetch, Git, Postgres and more, each with
  click-by-click steps for getting a key, and ready-made rules for its tools.
- **The public MCP list**: search it from the console and add a server from
  it. Entries are other people's code and are labelled "not checked by us".
  A search sends the words you type to the public list.
- **Paste a README**: paste a server's setup instructions and the console
  reads the server out of them.
- **Test it**: starts a server once, in a throwaway setup, and shows every tool
  it offers and whether each one will run freely, ask you first, or be
  blocked. If it doesn't start, it says why in plain words and, where it can,
  gives a button that fixes it. A test that hangs is stopped.
- **Locked keys**: keys you type are kept in `~/.hmcp/secrets.json`, readable
  only by you, and the toolbox's settings refer to them by name. A key goes
  from your browser to the console on this computer once, and is never sent
  back or shown again, nor written to the activity log.
- **Sign-in**: services that use "Sign in with…" (Notion, Linear, Sentry,
  Stripe, Supabase, Atlassian, Hugging Face and others) get a sign-in button
  instead of a key. A token is only ever sent to the server it was signed in
  for, and is refreshed on its own.
- **Changes apply live**: adding, changing or removing a server takes effect
  on the running toolbox straight away, and your AI app is told its tool list
  changed. No restart.
- **One-click app connection** for Claude Desktop, Claude Code, Cursor,
  VS Code and Windsurf, and undoing it. The app needs one restart, once.
- **The protect step**: the toolbox starts out only watching, and the guide
  then asks how careful to be. **Protect me now** (recommended): reading runs
  straight away, and changing or deleting anything waits for your OK. **Watch
  first**: everything runs and is written down, and you turn protection on
  later with one switch.
- **The Filesystem rules** match that promise: reading inside the folder you
  gave runs freely, a change inside it asks you first, and a change outside it
  is blocked.
- `hmcp --version`, `hmcp-gateway --version` and `hmcp-web --version`.

**Fixed after review, before release**

The console's new setup flow went through a fresh-user read-through and a
security and release review before this release. What that changed:

- Plain words throughout: "toolbox" rather than "gateway" in the guide, and
  button names in the catalog guides that match the real buttons.
- Fix buttons that do their job, Check again and download links when no AI app
  is found, and a hung test that is really stopped.
- Keys saved partway through a failed install are taken back out; removing a
  server removes the ready-made rules written for it.
- A toolbox with `policy_overrides: false` cannot be loosened from the console.
- An app's entry names a Node.js path that survives a Homebrew upgrade.
- Releasing: the packages publish in dependency order (`hardened-mcp` last, after
  `hmcp-web`), the tarballs no longer carry test fixtures or source maps
  without their sources, and the console's web page ships the licences of the
  fonts and of React, which it bundles.

**Starting without breaking anything**

- `enforcement: observe` runs every call and records what the policy *would*
  have decided, so the gateway can go in front of real work before anyone has
  chosen what to allow. It is announced at startup, in `status`, in
  `hmcp policy`, on every audit record and across every console page, because
  a mode that protects nothing must not be mistakable for one that does.
- `hmcp-gateway suggest` turns an observed history into a proposed policy:
  what enforcement would have run, held and refused, which tools nothing
  classified, and rules bounded by the arguments actually seen. It prints and
  writes nothing.
- `hmcp-gateway status` — the mode, what is wrapped, what is waiting.
- `adopt` asks which mode to start in and defaults to observe; in enforce mode
  an unclassified tool asks rather than being refused, and approving one call
  can classify the tool for good.
- `adopt` offers to allow the gateway's own tools in the client's settings, so
  a write is asked about once rather than twice.
- Ready-made classification for servers `adopt` recognises (a filesystem
  server, a GitHub server), with a filesystem write already bounded to the
  project directory. Every rule names one exact tool and is written only for a
  tool the probe saw; `--no-packs` opts out.
- `adopt` reads Claude Desktop, Cursor and VS Code as well as Claude Code.

**Approvals people keep**

- `hmcp approve --remember` turns one answer into a pre-approval bounded by
  the call that was shown: this tool, a stated time, a stated number of calls,
  inside every bound the rule sets, and no further past a broken bound than
  the approved call went. Never for a destructive tool, and never for one
  nothing has classified.
- The same offer in the client's own approval prompt.
- `hmcp grant list` / `hmcp grant revoke`.
- A desktop notification when a call is parked (macOS verified; Linux and
  Windows best-effort).

**Not taking away the server it wraps**

- An upstream's resources and prompts are relayed, and announced only when
  something upstream has them. Their advertised text, their contents and a
  prompt's messages go through the same injection scan as a tool's
  description. Every read and prompt is audited.
- A tool's `outputSchema` is carried as written.
- An upstream that gains or loses a tool is followed: the served map is
  rebuilt, the inventory republished, and connected sessions told.

**Bounds and findings**

- `within:` keeps a path under a directory, compared after resolution; `host:`
  keeps a URL on an allowed host, via URL parsing rather than string matching.
- Results, resource contents and prompt messages are scanned for injected
  instructions and for secrets (`results.on_injection`,
  `results.on_secret`) — the half of prompt injection that needs no
  compromised server.
- What each tool advertises is pinned and compared on every start
  (`on_tool_change`, `hmcp-gateway pin list` / `pin accept`), so a server that
  was harmless when it was wrapped and is not now produces a finding.
- `hmcp audit verify --expect-head` checks the log against a head recorded
  elsewhere, which is the only thing that detects the end of a log being cut
  off. `verify` now prints the head and says to keep it.
- `connect_timeout_ms` gives each upstream a deadline, and the failure names
  the upstream and repeats the command it was started with.

**Being checkable**

- `docs/THREAT-MODEL.md`, `docs/SELF-AUDIT.md`, `docs/AUDIT-FORMAT.md`,
  `SECURITY.md`, and `docs/tools/verify-audit.mjs` — an audit-log verifier
  with no import from this project, written from the format document alone.

### Changed

These alter what an existing configuration does. Each came out of a security
finding; `docs/SELF-AUDIT.md` has the detail.

- **A `readOnlyHint` is believed only when the tool's name also reads as a
  read.** A hinted tool whose name says nothing recognisable is now
  unclassified rather than a read. *If a tool of yours stops being reachable,
  classify it:* `hmcp-gateway rule <tool>`.
- **Many more verbs classify by name** (`edit`, `deploy`, `transfer`, `exec`,
  `erase`, `kill`, …). Under `approve-writes` such a tool is now held rather
  than refused as unclassified.
- **Injected text is scanned in schema annotations and titles**, not only in
  descriptions. Under `on_injection: strip` an annotation carrying a finding
  is removed and the model is told; a tool whose *constraint* carries one is
  withheld, since removing it would change what the tool accepts.
- **More tool names are refused** (invisible characters, look-alike letters,
  fullwidth forms), and a tool whose wrapped name would exceed the client's
  64-character limit is withheld rather than failing the whole request.
- **A standing grant releases a call held by a bound only if the grant bounds
  that argument** — and `required: true` does not count, since it says the
  argument must be sent, not what it may be.
- **`serve --http` off loopback refuses to start** without
  `HMCP_GATEWAY_TOKEN` or a verified tenant source, and refuses a request
  carrying a browser `Origin` unless `--allow-origin` names it.
- **A permitted call does not run if its audit record cannot be written**
  (`audit.on_failure`, default `refuse`).
- **Relative paths in a config and policy resolve beside the file**, not
  beside whatever directory the client launched the gateway from.
- **`adopt` leaves an existing `policy.yaml` exactly as it is** when merging a
  new server. `gateway.yaml` is still regenerated.
- **A `within:` bound must be absolute.**
- **`--store` pointing at a path that does not exist is refused** rather than
  creating an empty database and answering "nothing is waiting".
- **A store path that is not a SQLite database says so at once.** It used to
  retry for five seconds and then report that another process was holding the
  file, which was the one explanation that could not be true.
- **A missing config names `adopt` and `-c`** instead of reporting `ENOENT`,
  and a path given to `-c` is treated as a typo rather than a missing install.
- **A stdio upstream's stderr is read and printed**, prefixed with the
  upstream's name. It was piped and discarded, so a server that failed to
  start failed silently.
- **The response cap applies to an event stream per event.** It was skipped
  for `text/event-stream` entirely, so one event that never ended had no
  ceiling at all.
- **The packages no longer ship source maps** — not the console's UI map,
  and not the `dist/` maps that pointed at source files the packages never
  contained.

### Fixed

36 of the 43 findings from an adversarial review of this codebase, plus seven
found afterwards — three by running the real binaries, four by reviewing those
fixes: 43 in all. Each has a test written before the fix.
`docs/SELF-AUDIT.md` lists them, including what is still open and what has not
been verified.

**An upstream's tools were read one page deep.** Every list in the protocol
may be paginated; past the first page, tools, resources, templates and prompts
were silently dropped. A tool the gateway never saw is one no rule classified
and nothing pinned, and the agent is simply told it does not exist. All four
lists now follow the cursor.

**A scanner rule that could not fire was advertised as coverage.** HMCP008
needed a declared API document that nothing has produced since the generator
was removed, so it returned nothing for every scan the product can run, while
the README listed it. The rule is gone, the table row with it, and a test now
holds the two equal. *If you suppressed HMCP008 in a baseline, that entry is
now inert.*

The ones worth naming: an approval released a call it was not issued for (a
`__proto__` key produced a colliding binding hash); a dishonest `readOnlyHint`
was believed; injected text reached the model through unscanned fields;
invisible and look-alike tool names survived the kill switch; a standing grant
released the one call a bound existed to stop; `serve --http` was an
unauthenticated endpoint; a call ran when its record could not be written; and
the private-address check missed several IPv6 forms.

### Known limits

Stated here because an upgrade decision needs them, and
`docs/THREAT-MODEL.md` has the rest:

- The injection and secret scanners are pattern-based: a floor, not a
  guarantee.
- `within:` is lexical — a symlink inside the directory pointing out is not
  caught.
- Nothing tracks data flowing between tools.
- The audit log has no rotation, and a hash chain cannot detect truncation.
- The console's token does not rotate and its sessions do not expire.
- Glob rules in `match:` are case-sensitive. A case variant is not matched by
  the rule, and falls through to the posture.
- A stdio upstream is an unsandboxed child process.
- No rate limits; no per-tenant egress quotas.
- Servers from the ready-made catalog are not pinned to a version: each start
  of your AI app runs the latest release of that server. Servers from the
  public list are pinned to the version the list names, but are other people's
  code that nobody has checked.
- Tested on macOS only.
