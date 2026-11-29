# hmcp-gateway

A policy gateway for MCP servers you did not write and do not control.

`hmcp-gateway` sits between an agent and its MCP servers. Point the agent at the
gateway instead of the server and a tool can be switched off, a write can be
held for a human and bound to its exact arguments, and every decision is
recorded in a hash-chained log — without touching either side.

Most people never run this directly. [`npx hardened-mcp`](https://www.npmjs.com/package/hardened-mcp)
opens a console that sets up a gateway, adds servers from a ready-made catalog
(shipped here in `catalog/`, with ready-made rules for them in `packs/`) and
connects your AI app to it. This package is what that app then runs.

## Adopting the servers you already have

```sh
npx hmcp-gateway adopt              # report what wrapping them would do
npx hmcp-gateway adopt --apply      # write the config and swap the client over
npx hmcp-gateway adopt --revert     # put the original entries back
```

`adopt` reads the MCP servers your client has configured, shows how each tool
would be classified and which ones would be refused, generates `gateway.yaml`
and `policy.yaml`, and replaces those entries with a single gateway entry. It
writes nothing without `--apply`.

## Running it directly

```sh
hmcp-gateway serve -c gateway.yaml        # stdio
hmcp-gateway serve -c gateway.yaml --http # Streamable HTTP on 127.0.0.1:7878
hmcp-gateway tools -c gateway.yaml        # what it would expose, and how it classified each tool
hmcp-gateway scan  -c gateway.yaml        # scan every upstream's advertised surface
hmcp-gateway exposure off <tool>          # withdraw one tool and refuse every call to it
```

## Guarding every tool Claude Code uses

The gateway sees only the MCP servers it fronts. Claude Code also has a terminal,
file edits, web fetches, plugins and claude.ai connectors. The guard is a Claude Code
hook that checks each of those calls against the same policy before it runs:

```sh
hmcp-gateway guard install --config ~/.hmcp/gateways/mine/gateway.yaml   # all projects
hmcp-gateway guard install --config gateway.yaml --scope project         # .claude/settings.local.json here
hmcp-gateway guard uninstall                                             # takes out only its own hooks
```

A project install writes `.claude/settings.local.json`, Claude Code's file for one
person's own settings, not the `settings.json` a team commits; if the project's
`.gitignore` does not list it, `install` says so.

In policy a Claude Code tool is called `claude-code__<tool>` (`claude-code__Bash`,
`claude-code__mcp__github__create_issue`), so a rule can match it. Reads (`Read`,
`Grep`, `WebFetch`…) and Claude Code's own session tools (plan mode, asking you a
question, its task list) are reads. File edits, scheduled tasks and every `Bash`
command are writes, and an MCP tool is classified by its name. A call that needs
approval waits in the console's "Waiting for you"; if nobody answers in time, Claude
Code is told to try the same call again once it is approved.

The toolbox's own tools (`mcp__hmcp__<server>__<tool>`) are left to the gateway, which
already decides them, but only when the `hmcp` server is in your own `~/.claude.json`
and is exactly the entry `adopt` or the console writes: `npx -y hmcp-gateway@<version>
serve -c <absolute path to this gateway.yaml>`, or this build's own `cli.js` run by an
absolute `node`. If any project (a `.mcp.json` here or in a parent folder, or a
per-project entry) defines a server called `hmcp`, whatever it says, nothing is
exempt. Those calls are checked like any other, and the log notes why
(`guard.lookalike-toolbox`).

A call that would switch the guard off is held for you whatever the policy says, in
observe mode too (`guard.protect-self`). That covers an edit to Claude Code's settings
files or `~/.claude.json`, or to the guard's config, policy, approvals database, audit
log or anything in `~/.hmcp`. It also covers a terminal command that names one of
those or runs `guard uninstall`.

A call the policy permits gets no answer from the guard, so Claude Code's own permission
prompts still apply. Restart Claude Code after installing.

**WebFetch can send information out.** Fetching a page counts as reading, so it runs
without asking, and anything Claude puts in the address goes to that site. The guard
does not stop that unless a rule names it. To be asked first:

```yaml
- { id: webfetch-asks, match: "claude-code__WebFetch", decision: approve }
```

### If Claude Code refuses every tool

A guard that cannot start (its config was moved or broken, or the program it runs was
deleted) refuses every call, including the terminal and file edits, and its refusal
says how to switch it off: the exact command for the copy the hook runs. From a terminal
outside Claude Code, run that command; with a published version it is:

```sh
npx -y hmcp-gateway@latest guard uninstall --scope user
npx -y hmcp-gateway@latest guard uninstall --scope project --project-dir /path/to/project
```

Or open `~/.claude/settings.json` (or the project's `.claude/settings.local.json`) and
delete the entries under `"hooks"` whose command runs `hmcp-gateway … guard`. Then
restart Claude Code. `install` refuses to point the hook at anything inside a
`.claude/worktrees` folder, which Claude Code deletes, for this reason.

### Agent SDK

For an agent you run yourself with the Claude Agent SDK, the same check runs in-process
(the SDK runs hooks even under `bypassPermissions`):

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { hmcpGuardHooks } from "hmcp-gateway";

// Pinned and absolute, exactly as here: only this form is taken as the toolbox.
const mcpServers = { hmcp: { command: "npx", args: ["-y", "hmcp-gateway@0.2.0", "serve", "-c", "/srv/agent/gateway.yaml"] } };
const hooks = hmcpGuardHooks({ config: "/srv/agent/gateway.yaml", mcpServers });

for await (const message of query({
  prompt: "Tidy up the release notes",
  options: { hooks, mcpServers }
})) {
  console.log(message);
}
```

Each matcher comes with a `timeout` 30 seconds longer than the approval wait, and
`onFailure: "block"`. The hook timeout has to stay longer than the wait: if you set
your own, keep it above the wait (`approvals.wait_seconds`, or 120). If the SDK gives
up anyway, the guard stops waiting at once and refuses the call, and an approval
given afterwards is kept for the retry.

Full documentation, including the policy schema and what the gateway does and
does not protect against, is in the [repository README](https://github.com/aoutix/hardened-mcp#readme).

## License

Free to use, including at work, and you may change it for your own use. You may not sell it,
publish it, share copies of it, or offer it to others as a service. The terms are the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0)
with an added permission for personal use; see `LICENSE`. © 2026 Aditya Das
