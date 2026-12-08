# Security policy

## Reporting a vulnerability

Report it privately through GitHub: open the
[**Security** tab](https://github.com/aoutix/hardened-mcp/security) and choose
**Report a vulnerability**
([direct link](https://github.com/aoutix/hardened-mcp/security/advisories/new)).
Only the maintainer sees the report.

Please include what you need to make the case: the version or commit, the
configuration, and the smallest thing that demonstrates it. A failing test
against `main` is the most useful form — this project's own security fixes are
each written that way — but prose is fine.

Please do not open a public issue for a vulnerability first.

What to expect:

- an acknowledgement within 3 working days;
- an assessment, with whether it is accepted and how severe, within 10 working
  days;
- a fix released before any public description, and credit in the release
  notes if you want it.

This is a small project maintained by one person. Those are intentions rather
than a contractual SLA, and if a reply is slow it is slowness, not a decision.

## What is in scope

The published packages: `hardened-mcp`, `hmcp-gateway`, `hmcp-core`, `hmcp-scanner`,
`hmcp-web`. Anything that lets a caller reach past what a policy permits is
in scope, and so is anything that makes the audit log wrong. Particularly:

- a call that runs when policy says it should be refused or held;
- an approval or a standing grant releasing a call it was not issued for;
- one tenant's controls, approvals or grants affecting another's;
- text from an upstream reaching the model as instructions when the configured
  action says it should not;
- a decision that happens but is not recorded, or is recorded wrongly;
- the egress guard being bypassed: an allowlisted host leading somewhere else,
  a private address reached, a credential sent to the wrong place;
- a secret reaching the audit log or a notification.

## What is not a vulnerability

Said plainly so nobody spends their time on it:

- **Observe mode not enforcing.** `enforcement: observe` runs every call on
  purpose. It is a recording, not a control.
- **A tool nothing classified being reachable** when the policy says
  `on_unclassified: approve` or `allow`. That is the setting doing what it
  says.
- **The pattern scanners missing something.** Injection and secret detection
  are pattern-based, and a careful attacker gets past them. A *bypass of a
  pattern that is supposed to match* is worth reporting; a novel phrasing
  nobody has a pattern for is a gap, and the threat model says so.
- **`within:` not following symlinks.** Documented: it is a lexical check, and
  a symlink inside the directory pointing out of it is not caught.
- **An operator with write access to policy.yaml, the approvals database or
  the audit log.** They are the operator; those files are the configuration.
- **A compromised MCP client.** The gateway trusts the client to show its
  approval prompts to a person. If the client is lying, nothing downstream of
  it can help.
- **Anything requiring an attacker who can already run code as the gateway's
  user.** At that point they can edit the policy.

See `docs/THREAT-MODEL.md` for where those lines come from.

## Supported versions

Pre-1.0: fixes go onto the latest minor version only. There are no backports.

## This project's own findings

`docs/SELF-AUDIT.md` lists what an audit of this codebase found and what was
done about it, including the issues that are still open and why. It is
published for the same reason this file exists: a security tool that has never
said what is wrong with it is asking to be taken on faith.

## Acknowledgements

People who have reported findings or reviewed this codebase, with their
permission:

- **Ahmed Khan** ([@genossecurity](https://github.com/genossecurity), Genos
  Security Corporation) — an external review of all five packages, the CI
  workflows and the example configurations, sent privately on 8 December 2026.
  It raised thirteen findings: none critical or high, four medium, five low and
  four informational. Several are behaviours this file already names as not
  vulnerabilities, and those are unchanged; the rest are being worked through.

If you report something and want credit here, say so — the default is that a
reporter is not named.
