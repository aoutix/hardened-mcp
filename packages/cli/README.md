# hardened-mcp

[hardened-mcp](https://github.com/aoutix/hardened-mcp) puts a safety check
between your AI app (Claude, Cursor, VS Code and others) and the MCP servers
that give it tools. Reading runs straight away. Changing or deleting something
can wait for your OK, and what you don't want can be blocked. Every call is
written down.

## Start here

You need Node.js 22.19 or newer. Then run:

```sh
npx hardened-mcp
```

That opens the hardened-mcp console in your browser, already signed in, on a
short guide. It takes about five minutes:

1. **Welcome**: what MCP servers are, and what the toolbox does.
2. **Check your computer**: finds what servers need (Node.js, uv, Docker,
   Python, Git), with install steps for anything missing.
3. **Add your first server**: pick a ready-made one such as **Files on this
   computer** or GitHub, search the public list, or paste a server's setup
   instructions. **Test it** shows every tool before you save anything.
4. **Connect your AI app**: one click, then restart that app once.
5. **Try it**: a first thing to ask your AI.
6. **Choose how careful to be**: **Protect me now** (changes wait for your
   OK), or **Watch first** (everything runs and is written down, and you turn
   protection on later).
7. **You're set**.

Your AI apps keep working when the console is closed. You only need it to
approve things and to sign in to services. Run `npx hardened-mcp` again whenever you
want it back. The guide is always at `/start`.

Servers written in Python need a small program called uv. If you don't have it,
the guide shows you how to install it (on a Mac, one line to paste into
Terminal).

## Commands

`npx hardened-mcp` with no command is `npx hardened-mcp start`. Once installed
(`npm install -g hardened-mcp`), the same commands also answer to the shorter `hmcp`.
The rest are for the terminal, and
work whether or not your AI app can ask you itself:

```sh
hmcp start                # open the console (the default)
hmcp pending              # calls waiting for your decision
hmcp approve <id>         # let one through, bound to its exact arguments
hmcp deny <id>
hmcp approvals            # what has been decided
hmcp grant ...            # see and withdraw pre-approvals
hmcp audit tail           # every decision, allowed or refused
hmcp audit verify         # check the activity log has not been edited
hmcp policy [file]        # what a policy actually says, defaults included
hmcp --version
```

Full documentation is in the
[repository README](https://github.com/aoutix/hardened-mcp#readme).

## License

Free to use, including at work, and you may change it for your own use. You may not sell it,
publish it, share copies of it, or offer it to others as a service. The terms are the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0)
with an added permission for personal use; see `LICENSE`. © 2026 Aditya Das
