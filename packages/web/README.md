# hmcp-web

The [hardened-mcp](https://github.com/aoutix/hardened-mcp) review console.

Most people start it with [`npx hardened-mcp`](https://www.npmjs.com/package/hardened-mcp),
which opens this console on a getting-started guide. To run the console on its
own:

```sh
npx hmcp-web            # http://127.0.0.1:7777, signed in through the printed link
npx hmcp-web --version
```

Everything the gateway and the CLI can do, from a browser, in plain words: the
seven-step getting-started guide; adding a server from the ready-made catalog,
the public MCP list, or a pasted README, with **Test it** before anything is
saved; signing in to services that use "Sign in with…", and keys kept in a
locked file; connecting Claude Desktop, Claude Code, Cursor, VS Code, Codex and
the ChatGPT desktop app, GitHub Copilot CLI, Antigravity CLI, Devin Desktop (or older Windsurf), Junie or Roo
Code to a gateway in one click (and undoing it); servers added, changed or
removed on a running gateway without a restart; creating and starting gateways;
deciding approvals (once, or "don't ask again" for a while); pre-approvals;
what each tool may do and its input limits; turning tools off; reviewing tools
that changed; every policy and gateway setting, the rules and the raw files;
suggestions from watch-only mode; the safety check; and the activity log with
its integrity check.

Loopback only. Its tool lists come from what a running gateway published. The
one time it speaks MCP itself is **Test it**, which starts the server once, in a
throwaway setup with its own scratch policy, to list its tools, and then stops
it.

Tightening is one click. Anything that lets more through — watch-only mode, a
wider rule, more network access, a weaker scan — is refused until the request
says it was confirmed, and under `policy_overrides: false` it is refused
outright. The console can never change `policy_writes` or `policy_overrides`,
the two settings that decide what it may do. A key you type or paste goes
from the browser to the console once and is never sent back or shown again;
keys live in `~/.hmcp/secrets.json`, and gateway.yaml names them. Every change writes an audit record.

A gateway shows no tools until it has served at least once, and its tool list is
marked stale whenever no gateway process is alive.

The console's web page bundles React and two fonts (Manrope and JetBrains Mono);
their licences are in `THIRD-PARTY-NOTICES.md` and `dist-ui/fonts/OFL.txt`.

## License

Free to use, including at work, and you may change it for your own use. You may not sell it,
publish it, share copies of it, or offer it to others as a service. The terms are the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0)
with an added permission for personal use; see `LICENSE`. © 2026 Aditya Das
