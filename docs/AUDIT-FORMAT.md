# The audit log format

Written for someone verifying a hardened-mcp audit log without running
hardened-mcp: an auditor, a reviewer, or whoever is writing the script that
checks the chain in CI.

Everything here is enough to verify a log independently. If you only want to
check one, `hmcp audit verify -f <path>` does it; this document exists so you
do not have to trust that command.

## The file

One JSON object per line, UTF-8, newline-terminated (`.jsonl`). Append-only in
practice and not by enforcement: it is an ordinary file, and anything that can
write to it can rewrite it. What the chain gives you is detection, not
prevention. See "What the chain does not cover" below.

A record is written for every decision — allowed, refused or held — and for
each structural event the gateway decides on its own: an injection finding, a
tool withheld for its name, a policy reload, a standing grant created or
revoked, a tool whose advertised contract changed.

## One record

Every key is always present except `observe`, `client` and `via`. A key that
has no value is `null`, never absent.

| Key | Type | Meaning |
| --- | --- | --- |
| `ts` | string | ISO 8601, when the record was written |
| `seq` | number | Position in this file, from 0, with no gaps |
| `id` | string | A UUID for this record |
| `actor` | string | Who made the call: an OS user, the literal `agent`, `gateway` for the gateway's own records, `token:<sub>` once a verified token named the caller, or `oauth:<person>` for a caller signed in through the gateway's own sign-in (the person the connect code was made for; the connection's own name is in `via.label`). Those two are namespaced so that a name a token or a connection carries can never read as an operating-system user or as `agent` |
| `session` | string | One MCP session, not one process |
| `component` | string | Which gateway, as `gateway:<name>` |
| `client` | object or absent | The app that made the call, as it reports itself: `name` and, when sent, `version`. See "The client field" |
| `via` | object or absent | The sign-in connection and app a call came through: `connection`, `client_id` and, when it has one, the connection's `label`. See "The via field" |
| `tool` | string | The agent-facing tool name, or a resource URI for a relayed read |
| `effect` | `"read"` \| `"write"` \| `"destructive"` \| null | What the tool does; null means nothing classified it |
| `decision` | `"allow"` \| `"approve"` \| `"deny"` | What policy decided |
| `rule_id` | string | Which rule decided, or a structural id (see below) |
| `reason` | string | Why, in prose, redacted |
| `tenant` | string \| null | Whose call it was, from a verified token |
| `args_hash` | string | SHA-256 of the canonical form of the arguments **as sent** |
| `args_redacted` | object \| null | The arguments with secret values replaced |
| `upstream` | object \| null | `host`, `method`, `path`, `status`, `bytes` |
| `outcome` | `"completed"` \| `"denied"` \| `"pending-approval"` \| `"error"` | What actually happened |
| `error` | string \| null | Redacted and length-capped |
| `duration_ms` | number \| null | |
| `approval_id` | string \| null | The approval this call waited on |
| `grant_id` | string \| null | The standing grant that released it, or the grant the record is about |
| `observe` | `true` or absent | See "Observe mode" |
| `prev_hash` | string | The previous record's `hash`; 64 zeros for the first |
| `hash` | string | This record's hash (below) |

### Structural rule ids

`rule_id` is normally the id of the policy rule that decided. These are the
gateway's own:

| Id | Means |
| --- | --- |
| `HMCP005` | Injected text found in what an upstream advertised |
| `HMCP011` | A tool's advertised contract changed since it was last seen |
| `HMCP012` | A finding in what a tool returned, rather than in what it advertises |
| `exposure.disabled` | A tool an operator switched off |
| `standing_grant.create` / `.use` / `.revoke` | A pre-approval's life |
| `relay.resource` / `relay.prompt` | A relayed resource read or prompt |
| `policy.reload` / `policy.reload-refused` / `policy.reclassify` | A policy was reloaded, refused, or changed a tool's classification |

## The hash

```
hash = SHA256( prev_hash || canonical_json(record without "hash") )
```

Concretely: SHA-256 over the concatenation of two UTF-8 strings — the
`prev_hash` hex string, then the canonical JSON of the record with the `hash`
key removed. The result is lowercase hex. `prev_hash` for the first record in a
file is `"0" * 64`.

`canonical_json` is `JSON.stringify` over a normalised value:

- object keys sorted by Unicode code point (`Object.keys().sort()`);
- keys whose value is `undefined` dropped (this is what lets a new optional
  field be added without invalidating older records);
- arrays kept in order, each element normalised;
- non-finite numbers (`NaN`, `Infinity`) as their string form;
- `bigint` as its decimal string; `Date` as ISO 8601;
- no whitespace, JSON string escaping as `JSON.stringify` produces it.

`args_hash` is the same canonical hash over the arguments as sent, before
redaction, so a record whose `args_redacted` hides a value still commits to
the value that was actually used.

### Verifying a file

For each line in order: parse it; check `seq` is the previous `seq` plus one
(0 for the first); check `prev_hash` equals the previous record's `hash`;
recompute `hash` as above and compare. Any mismatch means the log was altered
after it was written.

## What the chain does not cover

Worth being explicit, because a chain is easy to over-read:

- **Truncation.** Records 0..n verify perfectly whether or not n+1..m used to
  follow them. Anyone who can write to the file can delete the last hour and
  leave something internally consistent. The only fix is a head hash kept
  somewhere the file's owner does not control: `hmcp audit verify` prints the
  head, and `--expect-head <hash>` checks one.
- **Rewriting the whole file.** Nothing stops someone who can write to the
  file from recomputing every hash. The chain detects *edits*, not an attacker
  with write access and the time to redo it. Ship the log somewhere
  append-only if that matters.
- **What the gateway never saw.** A tool called directly, not through the
  gateway, is not in here. This records what passed through it.
- **The arguments themselves.** `args_redacted` hides secret values on
  purpose, and `args_hash` lets you confirm a value you already have; it does
  not let you recover one you do not.

## Observe mode

A record with `observe: true` ran. In that mode `decision`, `rule_id` and
`reason` are what the policy *would* have decided, and `outcome` says what
actually happened — which is that the call went through. Reading such a record
as a refusal would be exactly backwards.

The key is absent, rather than `false`, on every other record. That is
deliberate: `canonical_json` drops `undefined`, so records written before this
field existed hash to what they always did and an old log keeps verifying.

## The client field

`client` is what the app on the other end of an MCP session sent as
`clientInfo` in its `initialize` request, for example
`{"name": "claude-ai", "version": "0.12.3"}`. It appears on records about a
call: allowed, refused, held, released by a grant, failed, and relayed reads
and prompts.

It is **self-reported and unverified**. Any program can send any name, so it
says what the app claims to be, not what it is. Nothing decides on it: policy,
approvals and standing grants never read it. `actor` and `tenant`, which come
from a verified token where there is one, are the fields to trust.

Before it is written, each value is cleaned, in this order:

1. only the first 800 UTF-16 units of `name` (400 of `version`) are looked at;
2. control and format characters, line and paragraph separators, and lone
   surrogates (Unicode `Cc`, `Cf`, `Zl`, `Zp` and `Cs`) are removed;
3. combining marks (`M`) are limited to two in a row, so stacked accents
   cannot draw over the lines around them;
4. surrounding spaces are trimmed, and `name` is cut to 100 characters and
   `version` to 50, counted in code points.

A `version` that is empty afterwards is left out; a `name` that is empty
afterwards drops the whole key.

The key is absent, not `null`, when the app named nothing, on records that are
not about a call, and on every record written before this field existed. As
with `observe`, that is what keeps older logs verifying.

## The via field

`via` appears when the caller signed in through the gateway's own sign-in (its
OAuth authorization server) and presented the access token it was given, for
example `{"connection": "conn_3k9…", "client_id": "dcr_…", "label": "Asha's laptop"}`:

- `connection` is the connection the token belongs to: one sign-in by one
  person in one app. Revoking it in the gateway ends every token it holds.
- `client_id` is the app the token was issued to: a random id for an app that
  registered itself, or an https URL for an app named by its metadata
  document.
- `label` is the name the connection was given when its connect code was
  made, often the device or app ("Asha's laptop"). The person is in `actor`,
  as `oauth:<person>`; the label is the fallback there only when no person
  was recorded.

Unlike `client`, these values come from the gateway's own token store, not
from anything the app said about itself. It appears on the same records `client`
does: those about a call.

Each value has control and format characters removed and is capped
(`connection` at 64 characters, `client_id` at 2048, `label` at 100). `label`
is left out when the connection has no name. The whole key is absent, not
`null`, when the caller did not come through the sign-in, when `connection`
or `client_id` is missing, and on every record written before this field
existed, which therefore still verify.

## Rotation

There is none. The log grows until something else moves it. Appending does not
read the whole file (the last record is found by seeking backwards), so append
cost does not grow with size, but disk use does. If you rotate it externally,
rotate on a record boundary and keep the head hash of each closed file:
otherwise `verify` on the newer file will report a first record whose
`prev_hash` points at a record it cannot see.
