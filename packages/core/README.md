# hmcp-core

The security-relevant half of [hardened-mcp](https://github.com/aoutix/hardened-mcp):
policy schema, the decision engine, the enforcement pipeline, approvals and
standing grants, the tool inventory, the hash-chained audit log, redaction, and
the egress guard.

Everything a gateway enforces and everything the console describes comes from
here, so the two cannot drift apart. `decide()` is pure and synchronous on
purpose: if enforcement ever needed to reach the network to make a decision,
that would be a hole rather than a feature.

This is a library. You most likely want
[`hmcp-gateway`](https://www.npmjs.com/package/hmcp-gateway) instead.

## License

Free to use, including at work, and you may change it for your own use. You may not sell it,
publish it, share copies of it, or offer it to others as a service. The terms are the
[PolyForm Internal Use License 1.0.0](https://polyformproject.org/licenses/internal-use/1.0.0)
with an added permission for personal use; see `LICENSE`. © 2026 Aditya Das
