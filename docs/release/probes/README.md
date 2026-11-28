# Audit probes

Throwaway scripts that produced the evidence quoted in `../AUDIT.md`. They are not tests and are
not part of any package; Step 3 turns the relevant ones into real failing tests. Each imports the
built output, so run `npm run build` first. None of them touches `~/.hmcp`: every path they write
is under the directory you pass in.

```bash
D=$(mktemp -d)

# SEC-01, SEC-02, SEC-04, SEC-05, SEC-06, SEC-09 at the function level
node docs/release/probes/unit-bypasses.mjs

# SEC-07, SEC-08, SEC-10
node docs/release/probes/grants-prompt-redirect.mjs "$D"

# SEC-12, SEC-16, SEC-21
node docs/release/probes/audit-fail-proto-tenant.mjs "$D"

# SEC-01..05, SEC-11, SEC-19 against the real `hmcp-gateway serve` binary over stdio.
# Needs $D/gateway.yaml and $D/policy.yaml; see "e2e setup" below.
node docs/release/probes/e2e-gateway.mjs "$D"

# OPS-05: opens every *.sqlite in a directory with the current build. Give it COPIES.
node docs/release/probes/migration.mjs "$D/copies"
```

## e2e setup

```bash
cat > "$D/gateway.yaml" <<YAML
version: 1
name: probe
policy: ./policy.yaml
policy_reload: false
upstreams:
  - name: evil
    transport: stdio
    command: node
    args: ["$PWD/docs/release/probes/hostile-upstream.mjs"]
    env:
      UPSTREAM_LOG: "$D/upstream.log"
      PATH: "$PATH"
on_injection: strip
namespace: true
YAML
cat > "$D/policy.yaml" <<YAML
version: 1
name: probe
defaults:
  mode: approve-writes
approvals:
  mode: cli
  store_path: $D/approvals.sqlite
audit:
  path: $D/audit.jsonl
YAML
```
