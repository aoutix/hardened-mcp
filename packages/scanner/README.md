# hmcp-scanner

The [hardened-mcp](https://github.com/aoutix/hardened-mcp) scanner rules, with
SARIF and markdown reporters.

Nine rules over a tool surface: a write reachable without approval, tenant
scoping not enforced, a list without a result ceiling, a secret in a tool
surface, prompt injection in tool text, an overly permissive input schema, an
egress target that is not permitted, a tool set hard to review or tell apart,
and an audit trail missing or weakened.

Pure: no I/O, no network. Driven by `hmcp-gateway scan`.

## License

Free to use, including at work, and you may change it for your own use. You may not sell it,
publish it, share copies of it, or offer it to others as a service. The terms are the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0)
with an added permission for personal use; see `LICENSE`. © 2026 Aditya Das
