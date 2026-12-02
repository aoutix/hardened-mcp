#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import { StoreNotFound, storeAt } from "./store.js";
import { NotADatabase } from "hmcp-core";
import { describePending, scopeLabel, describeAuditRecord, describeAuthorizationServer } from "./render.js";
import { escapeForDisplay } from "hmcp-scanner";
import { parse as parseYaml } from "yaml";
import {
  ApprovalStore,
  defaultPolicy,
  expandPath,
  loadPolicy,
  parsePolicy,
  PolicyError,
  queryAuditLog,
  verifyAuditLog,
  type Policy,
  EffectSchema,
  REMEMBER_DEFAULT_TTL_SECONDS,
  REMEMBER_DEFAULT_USES
} from "hmcp-core";
import { VERSION } from "./version.js";
import { ClassifyError, classifyOnApprove } from "./classify.js";
import { GrantCommandError, describeGrant, listGrants, parseDuration, rememberOnApprove, revokeGrant } from "./grants.js";

const program = new Command();

program
  .name("hardened-mcp")
  .description("Start the hardened-mcp console (the default, with its setup guide), review approvals and verify the audit trail.")
  .version(VERSION);

/* ---------------------------------------------------------------------- start */

/*
 * `hmcp` on its own starts the console and opens it in the browser: the one
 * command a new user is told to run. Every other subcommand is unchanged.
 * Loaded on demand so `hmcp pending` does not pay for the console's imports.
 */
program
  .command("start", { isDefault: true })
  .description("Open the hardened-mcp console in your browser (the default when no command is given).")
  .option("-p, --port <number>", "port to listen on (default 7777, or the next free one)")
  .option("-r, --registry <file>", "server registry")
  .option("--no-open", "do not open the browser")
  .action(async (options: { port?: string; registry?: string; open: boolean }) => {
    const web = await import("hmcp-web");
    try {
      await web.startConsole({
        ...(options.port !== undefined ? { port: Number(options.port), strictPort: true } : {}),
        ...(options.registry ? { registryPath: options.registry } : {}),
        open: options.open
      });
    } catch (err) {
      if (err instanceof web.StartError) {
        process.stderr.write(`\nerror: ${err.message}\n`);
        process.exit(1);
      }
      throw err;
    }
  });

/* ------------------------------------------------------------------ approvals */

program
  .command("pending")
  .description("List tool calls waiting for a human decision.")
  .option("-p, --policy <file>", "policy file, to locate the approval store")
  .option("--store <file>", "approval store path")
  .option("--json", "emit JSON", false)
  .action((options) => {
    run(() => {
      const store = openStore(options);
      try {
        const rows = store.listPendingAll();
        if (options.json) {
          log(JSON.stringify(rows, null, 2));
          return;
        }
        if (rows.length === 0) {
          log("Nothing is waiting for approval.");
          return;
        }
        log(`${rows.length} call(s) waiting:`);
        for (const row of rows) log("\n" + describePending(row));
        log("");
        log(`Approve with:  hmcp approve <id>`);
        log(`Refuse with:   hmcp deny <id>`);
      } finally {
        store.close();
      }
    });
  });

program
  .command("approve")
  .description("Release one pending call. The grant is bound to the exact arguments shown.")
  .argument("<id>", "approval id, as shown by `hmcp pending`")
  .option("-p, --policy <file>", "policy file, to locate the approval store")
  .option("--store <file>", "approval store path")
  .option("-m, --note <text>", "note recorded with the decision", "")
  .option(
    "--classify <effect>",
    "also say what the tool does (read | write | destructive), for a call held because nothing classified it"
  )
  .option(
    "--remember [duration]",
    "also allow calls like this one without asking, for this long (10m, 1h, 8h, 2d; default 1h)"
  )
  .option("--uses <count>", "with --remember, how many calls it releases (default 20)")
  .action((id: string, options) => decideOne(id, "granted", options));

program
  .command("deny")
  .description("Refuse one pending call.")
  .argument("<id>", "approval id, as shown by `hmcp pending`")
  .option("-p, --policy <file>", "policy file, to locate the approval store")
  .option("--store <file>", "approval store path")
  .option("-m, --note <text>", "note recorded with the decision", "")
  .action((id: string, options) => decideOne(id, "denied", options));

program
  .command("approvals")
  .description("Show recent approval history, decided or not.")
  .option("-p, --policy <file>", "policy file, to locate the approval store")
  .option("--store <file>", "approval store path")
  .option("-n, --limit <count>", "how many to show", "20")
  .action((options) => {
    run(() => {
      const store = openStore(options);
      try {
        const rows = store.listAll(Number(options.limit));
        if (rows.length === 0) {
          log("No approval requests have been recorded.");
          return;
        }
        for (const row of rows) {
          const decided = row.decided_at ? new Date(row.decided_at).toISOString() : "-";
          log(
            `${row.id}  ${row.state.padEnd(8)} ${scopeLabel(row).padEnd(30)} ${row.tool.padEnd(28)} ` +
              `${(row.effect ?? "?").padEnd(12)} by ${(row.decided_by ?? "-").padEnd(14)} ${decided}`
          );
        }
      } finally {
        store.close();
      }
    });
  });

function decideOne(id: string, state: "granted" | "denied", options: Record<string, unknown>): void {
  run(() => {
    const store = openStore(options);
    try {
      const existing = store.getAny(id);
      if (!existing) throw new CliError(`no approval request with id "${id}". Run "hmcp pending" to see what is open.`);
      if (existing.state !== "pending") {
        throw new CliError(
          `approval "${id}" is already ${existing.state}, so it cannot be decided again. ` +
            `If the agent needs to retry, it must make a fresh request.`
        );
      }

      log(describePending(existing));
      log("");

      /*
       * Before the approval, so that a classification which cannot be written
       * stops here with nothing changed, rather than leaving the call released
       * and the tool still unknown.
       */
      const classify = options["classify"] as string | undefined;
      if (classify !== undefined) {
        if (state !== "granted") throw new CliError("--classify goes with approve, not deny.");
        const effect = EffectSchema.safeParse(classify);
        if (!effect.success) {
          throw new CliError(`--classify must be read, write or destructive, not ${JSON.stringify(classify)}.`);
        }
        try {
          const done = classifyOnApprove({ store, row: existing, effect: effect.data, actor: actor() });
          log(
            `Classified ${existing.tool} as ${effect.data} (rule "${done.ruleId}" in ${done.policyPath}). ` +
              (done.decision === "allow"
                ? "Calls to it now run without asking."
                : "It is no longer unknown; calls to it still wait for a person, as this policy has every write do.")
          );
        } catch (err) {
          if (err instanceof ClassifyError) throw new CliError(`${err.message}\nNothing was approved.`);
          throw err;
        }
      }

      /*
       * Also before the approval, for the same reason: a grant that cannot be
       * written must not leave the call released and the question unanswered.
       */
      const remember = options["remember"] as string | boolean | undefined;
      if (remember !== undefined && remember !== false) {
        if (state !== "granted") throw new CliError("--remember goes with approve, not deny.");
        try {
          const ttlSeconds = remember === true ? REMEMBER_DEFAULT_TTL_SECONDS : parseDuration(remember);
          const uses = options["uses"] as string | undefined;
          const maxUses = uses === undefined ? REMEMBER_DEFAULT_USES : Number(uses);
          if (!Number.isInteger(maxUses) || maxUses <= 0) {
            throw new GrantCommandError(`--uses must be a whole number of calls, not ${JSON.stringify(uses)}.`);
          }
          // The row as it is now, in case --classify has just given the tool an effect.
          const grant = rememberOnApprove({ store, row: store.getAny(id) ?? existing, ttlSeconds, maxUses, actor: actor() });
          log("Remembered. Calls like this one now run without asking:");
          for (const line of describeGrant(grant)) log(line);
          log(`  Withdraw it at any time with: hmcp grant revoke ${grant.id}`);
          log("");
        } catch (err) {
          if (err instanceof GrantCommandError) throw new CliError(`${err.message}\nNothing was approved.`);
          throw err;
        }
      }

      const row = store.decideAny(id, state, actor(), (options["note"] as string) ?? "");
      if (!row) throw new CliError(`approval "${id}" could not be decided; it may have just expired.`);

      log(
        state === "granted"
          ? `Granted. The agent may now retry this call with identical arguments; the grant is single-use where ` +
              `policy says so, and it expires at ${new Date(row.expires_at).toISOString()}.`
          : `Refused. The agent cannot run this call.`
      );
    } finally {
      store.close();
    }
  });
}

/* --------------------------------------------------------------------- grants */

const grant = program
  .command("grant")
  .description("See and withdraw standing grants: pre-approvals that release calls without asking.");

grant
  .command("list")
  .description("Show the standing grants that are live.")
  .option("-p, --policy <file>", "policy file, to locate the approval store")
  .option("--store <file>", "approval store path")
  .option("--all", "include expired, used-up and revoked ones", false)
  .option("--json", "emit JSON", false)
  .action((options) => {
    run(() => {
      const store = openStore(options);
      try {
        const rows = listGrants(store, { all: options.all as boolean });
        if (options.json) {
          log(JSON.stringify(rows, null, 2));
          return;
        }
        if (rows.length === 0) {
          log(options.all ? "No standing grants have been recorded." : "No standing grants are live.");
          return;
        }
        log(`${rows.length} standing grant(s)${options.all ? "" : " live"}:`);
        for (const row of rows) {
          log("");
          for (const line of describeGrant(row)) log(line);
        }
      } finally {
        store.close();
      }
    });
  });

grant
  .command("revoke")
  .description("Withdraw one standing grant, so the calls it covered ask again.")
  .argument("<id>", "grant id, as shown by `hmcp grant list`")
  .option("-p, --policy <file>", "policy file, to locate the approval store")
  .option("--store <file>", "approval store path")
  .action((id: string, options) => {
    run(() => {
      const store = openStore(options);
      try {
        const revoked = revokeGrant({ store, id, actor: actor() });
        log(`Revoked ${revoked.id} (${revoked.tool_match}) after ${revoked.uses} use(s). Calls it covered ask again.`);
        if (revoked.warning) log(revoked.warning);
      } catch (err) {
        if (err instanceof GrantCommandError) throw new CliError(err.message);
        throw err;
      } finally {
        store.close();
      }
    });
  });

/* ---------------------------------------------------------------------- audit */

const audit = program.command("audit").description("Inspect the audit trail.");

audit
  .command("verify")
  .description("Check the hash chain for edited, removed or reordered records.")
  .option("-p, --policy <file>", "policy file, to locate the log")
  .option("-f, --file <file>", "audit log path")
  .option(
    "--expect-head <hash>",
    "a head hash recorded earlier, elsewhere: fails if it is no longer in this log"
  )
  .action((options) => {
    run(() => {
      const path = auditPath(options);
      const expectHead = options.expectHead as string | undefined;
      const result = verifyAuditLog(path, { ...(expectHead ? { expectHead } : {}) });
      if (result.ok) {
        log(`${path}: ${result.count} record(s), chain intact.`);
        if (result.head) log(`head: ${result.head}`);
        if (expectHead !== undefined) {
          log(
            `The head recorded earlier is still in this log, at record ${result.headPosition}, ` +
              `with ${result.count - (result.headPosition ?? 0) - 1} record(s) after it.`
          );
        } else {
          /*
           * Said every time, because the chain's one blind spot is the end of
           * the file and the only fix is a value kept somewhere else. Nobody
           * records a head they were never told to.
           */
          log("");
          log("A chain cannot detect the end of the log being cut off: what remains still verifies.");
          log("Keep this head somewhere the log's owner does not control, then check it with:");
          log(`  hmcp audit verify -f ${path} --expect-head ${result.head ?? "<hash>"}`);
        }
        return;
      }
      log(`${path}: ${result.count} record(s), ${result.problems.length} problem(s).`);
      log("");
      for (const problem of result.problems) log(`  line ${problem.line}: ${problem.message}`);
      log("");
      log("A chain break means the log was altered after it was written. Treat it as an incident.");
      process.exitCode = 1;
    });
  });

audit
  .command("tail")
  .description("Show the most recent decisions.")
  .option("-p, --policy <file>", "policy file, to locate the log")
  .option("-f, --file <file>", "audit log path")
  .option("-n, --limit <count>", "how many to show", "20")
  .option("--denied", "only show calls that were refused, held for approval, or failed", false)
  .option("--json", "emit JSON", false)
  .action((options) => {
    run(() => {
      const path = auditPath(options);
      const limit = Number(options.limit);
      // Bounded and newest-first, then reversed to keep this command's existing
      // oldest-first output. The previous read parsed the whole log and threw on
      // a single torn line, which could hide every record around it.
      const page = queryAuditLog(path, { limit, ...(options.denied ? { noteworthy: true } : {}) });
      const records = [...page.records].reverse();

      if (options.json) {
        log(JSON.stringify(records, null, 2));
        return;
      }
      if (records.length === 0) {
        log(`${path}: nothing recorded yet.`);
        return;
      }
      for (const r of records) for (const line of describeAuditRecord(r)) log(line);
    });
  });

/* ---------------------------------------------------------------------- policy */

program
  .command("policy")
  .description("Validate a policy file and print the effective settings, defaults included.")
  .argument("[file]", "policy file", "policy.yaml")
  .action((file: string) => {
    run(() => {
      const policy = loadPolicy(file);
      log(`${resolve(file)} is valid.`);
      log("");
      log(
        `enforcement:    ${policy.enforcement}` +
          (policy.enforcement === "observe" ? "  -- NOT ENFORCED: every call runs and is only recorded" : "")
      );
      log(`posture:        ${policy.defaults.mode} (unclassified tools: ${policy.defaults.on_unclassified})`);
      log(`rules:          ${policy.rules.length}`);
      for (const rule of policy.rules) {
        log(`  ${rule.id.padEnd(26)} ${rule.match.padEnd(22)} ${rule.decision}${rule.effect ? ` as ${rule.effect}` : ""}`);
        /*
         * The bounds, on their own line. Without them the listing says a rule
         * "allows" a tool, which for a bounded rule is only half of it: the
         * call runs while the arguments are inside the bounds, and outside
         * them it is refused or held. The effective settings are the whole
         * point of this command.
         */
        const paths = Object.keys(rule.args ?? {});
        if (paths.length > 0 || rule.unknown_args !== "allow") {
          const parts = [
            paths.length > 0 ? `bounds ${paths.join(", ")}` : "no bounds",
            `outside -> ${rule.on_violation}`,
            `unknown args -> ${rule.unknown_args}`
          ];
          log(`  ${" ".repeat(26)} ${parts.join("; ")}`);
        }
      }
      log(
        `tenant:         ${policy.tenant ? `${policy.tenant.field} from ${policy.tenant.source.kind}` : "not configured"}`
      );
      for (const line of describeAuthorizationServer(policy)) log(line);
      log(`egress allow:   ${policy.egress.allow.length > 0 ? policy.egress.allow.join(", ") : "(nothing)"}`);
      log(`egress methods: ${policy.egress.methods.join(", ")}`);
      log(`body cap:       ${policy.egress.max_body_bytes} bytes`);
      log(`private IPs:    ${policy.egress.block_private_ips ? "blocked" : "ALLOWED"}`);
      log(`approvals:      ${policy.approvals.mode}, ttl ${policy.approvals.ttl_seconds}s, single-use ${policy.approvals.single_use}`);
      log(`audit:          ${policy.audit.enabled ? expandPath(policy.audit.path) : "DISABLED"}${policy.audit.hash_chain ? " (hash-chained)" : ""}`);
      log(`tool budget:    ${policy.tool_budget}`);
      /*
       * This command's promise is the effective settings, defaults included.
       * A setting that decides what reaches the model, printed nowhere, is a
       * default nobody chose.
       */
      log(
        `tool changes:   ${policy.on_tool_change}` +
          (policy.on_tool_change === "warn" ? " (reported, and the tool is still served)" : " (withheld until accepted)")
      );
      log(
        `results:        injected text -> ${policy.results.on_injection}, secrets -> ${policy.results.on_secret}`
      );
    });
  });

/* ---------------------------------------------------------------------- shared */

function resolvePolicy(options: Record<string, unknown>): Policy {
  const path = options["policy"] as string | undefined;
  if (path) return loadPolicy(path);
  if (existsSync("policy.yaml")) return parsePolicy(parseYaml(readFileSync("policy.yaml", "utf8")), "policy.yaml");
  return defaultPolicy();
}

function openStore(options: Record<string, unknown>): ApprovalStore {
  const override = options["store"] as string | undefined;
  return storeAt(override ?? resolvePolicy(options).approvals.store_path, override !== undefined);
}

function auditPath(options: Record<string, unknown>): string {
  const override = options["file"] as string | undefined;
  return expandPath(override ?? resolvePolicy(options).audit.path);
}

function actor(): string {
  return process.env["HMCP_ACTOR"] ?? process.env["USER"] ?? "unknown";
}

class CliError extends Error {}

/*
 * Every line this command prints passes through here, and some of it is text a
 * server we do not control chose: a tool name, an upstream's own description,
 * an actor from a token. A control sequence in any of those rewrites the
 * terminal -- `ESC[2J ESC[1;1H` clears the screen and homes the cursor, so an
 * upstream could print a clean-looking report over the real one. JSON escapes
 * these on the way to disk, so the log file is safe to `cat`; it is parsing it
 * back and printing it that is not.
 *
 * Done at the one place everything funnels through rather than at each call
 * site, because a new line of output should not be able to reintroduce this by
 * forgetting. Nothing here prints colour, so there is no legitimate escape to
 * preserve.
 */
function log(message: string): void {
  process.stdout.write(`${escapeForDisplay(message)}\n`);
}

function run(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (
      err instanceof CliError ||
      err instanceof PolicyError ||
      err instanceof StoreNotFound ||
      err instanceof NotADatabase
    ) {
      process.stderr.write(`\nerror: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

await program.parseAsync(process.argv);
