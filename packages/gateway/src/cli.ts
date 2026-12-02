#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import { OAuthStore, PolicyError, TenantError } from "hmcp-core";
import { escapeForDisplay, toSarif, toText } from "hmcp-scanner";
import { loadGatewayConfig } from "./config.js";
import { Gateway } from "./gateway.js";
import { checkAuthorizationServerSetup, httpDeploymentOptions, serveHttp, type ServeHttpOptions } from "./serve-http.js";
import { authorizationServerOptions } from "./authz/options.js";
import { redirectUriMatcherFor } from "./authz/register.js";
import { gatewayAuditSink } from "./authz/audit.js";
import { RuleCommandError, runRuleCommand } from "./rule-cli.js";
import { ExposureCommandError, runExposureCommand } from "./exposure-cli.js";
import { ConnectionsCommandError, runConnectionsCommand } from "./connections-cli.js";
import { PinCommandError, runPinCommand } from "./pin-cli.js";
import { AdoptCommandError, runAdoptCommand, runRevertCommand } from "./adopt-cli.js";
import type { Scope } from "./client-config.js";
import type { Posture } from "hmcp-core";
import { VERSION } from "./version.js";
import { openGateway } from "./open.js";
import { runStatusCommand } from "./status-cli.js";
import { runSuggestCommand } from "./suggest-cli.js";
import { createInterface } from "node:readline/promises";
import { createNotifier, type ParkedNotice } from "./notify.js";
import { homedir } from "node:os";
import { runGuardHook } from "./guard.js";
import { GuardInstallError, installGuard, uninstallGuard, type GuardScope } from "./guard-install.js";

const program = new Command();

/** Commander's accumulator for a repeatable option. */
function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

program
  .name("hmcp-gateway")
  .description("Policy gateway between an agent and the MCP servers it uses.")
  .version(VERSION)
  /*
   * Options belong to the command they follow. Needed by `guard`, which is a
   * command with options of its own and subcommands with the same ones: without
   * it, `guard install --config x` hands --config to `guard`.
   */
  .enablePositionalOptions();

program
  .command("serve", { isDefault: true })
  .description("Run the gateway over stdio, or over HTTP with --http.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--http [port]", "serve over Streamable HTTP on this port instead of stdio")
  .option("--host <address>", "interface to bind when serving over HTTP", "127.0.0.1")
  .option(
    "--allow-host <name>",
    "a Host header this gateway will answer to; repeatable",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[]
  )
  .option(
    "--allow-origin <origin>",
    "a web origin allowed to connect over HTTP, e.g. http://localhost:6274; repeatable",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[]
  )
  .option("--public-url <url>", "the https address clients reach this gateway at over HTTP (or HMCP_PUBLIC_URL)")
  .option("--trust-proxy", "believe a reverse proxy's X-Forwarded-* headers when serving over HTTP", false)
  .action(async (options) => {
    await run(async () => {
      const { gateway, config, policy, base } = openGateway(options.config as string, {
        notify: notifierFor(options.config as string, options.http !== undefined)
      });
      // Before anything else can scroll it away.
      for (const line of gateway.notices()) warn(line);

      let serving: Awaited<ReturnType<typeof serveHttp>> | undefined;
      let signInStore: OAuthStore | undefined;
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        if (serving) await serving.close();
        signInStore?.close();
        await gateway.close();
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);

      if (options.http !== undefined) {
        /*
         * One process, many clients. Everything the gateway enforces is the
         * same -- these are the handlers the stdio path installs -- but the
         * posture around it is not: stdio is reachable only by whoever
         * spawned it, while this is a socket. It binds to loopback unless
         * told otherwise, and answers only to the host names it was given.
         */
        const port = options.http === true ? 7878 : Number(options.http);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new Error(`--http needs a port number, not ${JSON.stringify(options.http)}`);
        }
        /*
         * Degraded unless the config asks for strict: a server that will not
         * connect is reported and retried, and the rest are served.
         */
        if (config.startup === "strict") await gateway.connectUpstreams();
        else await gateway.connectUpstreamsDegraded(warn);
        gateway.announceServing();
        gateway.watchPolicy(warn);
        gateway.watchConfig(warn);
        const allowHosts = options.allowHost as string[];
        const allowOrigins = options.allowOrigin as string[];
        /*
         * From the environment and never from a flag: a flag is visible in
         * the process list and ends up in shell history.
         */
        const token = process.env["HMCP_GATEWAY_TOKEN"];
        const deployment = httpDeploymentOptions(
          { publicUrl: options.publicUrl as string | undefined, trustProxy: options.trustProxy as boolean },
          process.env
        );
        const httpOptions: ServeHttpOptions = {
          port,
          host: options.host as string,
          ...(allowHosts.length > 0 ? { allowedHosts: allowHosts } : {}),
          ...(allowOrigins.length > 0 ? { allowedOrigins: allowOrigins } : {}),
          ...(token ? { bearerToken: token } : {}),
          ...deployment
        };
        const authorizationServer = policy.authorization_server;
        let signIn: Pick<ServeHttpOptions, "routes" | "authenticate"> = {};
        if (authorizationServer?.enabled === true) {
          // Every startup refusal first, so a start that will be refused creates no sign-in store.
          checkAuthorizationServerSetup(gateway, httpOptions);
          signInStore = OAuthStore.fromConfig(authorizationServer, {
            cwd: base,
            redirectUriMatcher: redirectUriMatcherFor(authorizationServer)
          });
          signIn = authorizationServerOptions(authorizationServer, httpOptions.publicUrl!, signInStore, {
            resourceName: config.name,
            log: warn,
            trustProxy: deployment.trustProxy,
            audit: gatewayAuditSink(gateway)
          });
        }
        serving = await serveHttp(gateway, { ...httpOptions, ...signIn });
        warn(`[hmcp-gateway] listening on http://${options.host}:${serving.port}/mcp`);
        if (authorizationServer?.enabled === true) {
          warn(
            `[hmcp-gateway] callers sign in through this gateway's own sign-in page; add ` +
              `${deployment.publicUrl!.replace(/\/$/, "")}/mcp to claude.ai or ChatGPT as a custom connector, and ` +
              `make each person a code with: hmcp-gateway connections code --label "<name>"`
          );
        } else if (policy.tenant?.source.kind === "jwt-verified") {
          warn(`[hmcp-gateway] callers are authenticated by a verified token (tenant.source)`);
        } else if (token) {
          warn(`[hmcp-gateway] callers must present HMCP_GATEWAY_TOKEN as a bearer token`);
        } else {
          warn(
            `[hmcp-gateway] no authentication: any process on this machine can call the tools this policy ` +
              `allows. Set HMCP_GATEWAY_TOKEN to require a bearer token.`
          );
        }
        if (options.host !== "127.0.0.1" && allowHosts.length === 0 && !deployment.publicUrl) {
          warn(
            `[hmcp-gateway] bound to ${options.host} but no --allow-host was given, so only ` +
              `requests addressed to localhost will be answered. Pass --allow-host <name> for the ` +
              `name clients will actually use.`
          );
        }
      } else {
        /*
         * Like every other HTTP-only setting (--host, HMCP_GATEWAY_TOKEN, an
         * admin block), not a reason to refuse: the same policy file often
         * serves a hosted gateway and a local stdio one. Said, because over
         * stdio there is nowhere to serve a sign-in page from.
         */
        if (policy.authorization_server?.enabled === true) {
          warn(
            `[hmcp-gateway] authorization_server is on in the policy, but this gateway is serving over stdio, ` +
              `where there is no sign-in to offer, so it is ignored.`
          );
        }
        // The flags only: HMCP_PUBLIC_URL may be exported for a hosted gateway on the same machine.
        const httpOnly = [
          options.publicUrl !== undefined ? "--public-url" : undefined,
          options.trustProxy === true ? "--trust-proxy" : undefined
        ].filter((name): name is string => name !== undefined);
        if (httpOnly.length > 0) {
          warn(`[hmcp-gateway] ignored over stdio, which serves no HTTP: ${httpOnly.join(", ")}`);
        }
        await gateway.start();
        /*
         * Over stdio the app is the only client, and when it goes -- quit, or
         * killed outright -- its end of the pipe closes. The SDK's transport
         * doesn't notice, so the toolbox and every server under it went on
         * running with no one to serve (UT5). Its parent changing (to init)
         * says the same thing on a platform where the pipe lingers.
         */
        const parent = process.ppid;
        process.stdin.once("end", () => void shutdown());
        process.stdin.once("close", () => void shutdown());
        const orphanCheck = setInterval(() => {
          if (process.ppid !== parent) void shutdown();
        }, 2_000);
        orphanCheck.unref();
      }

      // stdio carries the protocol, so the startup summary goes to stderr.
      const inventory = gateway.inventory();
      const visible = inventory.filter((t) => !t.hidden);
      const states = gateway.upstreamStates();
      const working = states.filter((u) => u.state === "connected").length;
      warn(
        `[hmcp-gateway] ${visible.length} of ${inventory.length} upstream tools exposed ` +
          `across ${working} of ${config.upstreams.length} server(s); posture ${policy.defaults.mode}` +
          (gateway.enforcement === "observe" ? " (OBSERVE MODE: not enforced)" : "")
      );
      const unclassified = visible.filter((t) => t.effect === undefined);
      if (unclassified.length > 0) {
        const fate = policy.defaults.on_unclassified === "deny" ? "refused" : "held for approval";
        warn(
          `[hmcp-gateway] ${unclassified.length} tool(s) are unclassified and ` +
            // In observe mode they run like everything else; say what would happen instead.
            `${gateway.enforcement === "observe" ? `would be ${fate} under enforcement` : `will be ${fate}`}: ` +
            unclassified.map((t) => t.localName).join(", ")
        );
      }
      for (const entry of inventory) {
        if (!entry.injection) continue;
        warn(
          `[hmcp-gateway] ${entry.localName}: injection in the upstream's advertised text ` +
            `(${entry.injection.patternIds.join(", ")}) - ${entry.injection.action}`
        );
      }
    });
  });

program
  .command("tools")
  .description("List what the gateway would expose, and how it classified each tool.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--json", "emit JSON", false)
  .action(async (options) => {
    await run(async () => {
      const { gateway, config, policy } = openGateway(options.config as string);
      try {
        // Inspection needs the connect-and-classify phases only, not a stdio
        // session, so the inventory is built and then torn down.
        await gateway.connectUpstreams();
        const inventory = gateway.inventory();
        const off = gateway.switchedOffTools();

        if (options.json) {
          log(
            JSON.stringify(
              inventory.map((t) => ({
                name: t.localName,
                server: t.upstream.spec.name,
                upstreamName: t.tool.name,
                effect: t.effect ?? null,
                effectSource: t.effectSource,
                hidden: t.hidden,
                switchedOff: off.has(t.localName),
                injection: t.injection
              })),
              null,
              2
            )
          );
          return;
        }

        log(`${inventory.length} upstream tool(s):`);
        log("");
        for (const entry of inventory) {
          const effect = entry.effect ?? "unclassified";
          const flags = [
            off.has(entry.localName) ? "switched off" : null,
            entry.hidden ? "hidden" : null,
            entry.injection ? `injection:${entry.injection.action}` : null
          ].filter(Boolean);
          log(
            `  ${entry.localName.padEnd(40)} ${effect.padEnd(13)} (${entry.effectSource})` +
              (flags.length > 0 ? `  [${flags.join(", ")}]` : "")
          );
        }
      } finally {
        await gateway.close();
      }
    });
  });

program
  .command("status")
  .description("Whether this gateway is running, which mode it is in, and what is waiting.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--json", "emit JSON", false)
  .action(async (options) => {
    await run(async () => {
      await runStatusCommand({ config: options.config as string, json: options.json as boolean, write: log });
    });
  });

program
  .command("suggest")
  .description("What enforcing would have done to the calls observed so far, and rules that fit them.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--since <timestamp>", "only calls at or after this ISO 8601 time")
  .option("--json", "emit JSON", false)
  .action(async (options) => {
    await run(async () => {
      await runSuggestCommand({
        config: options.config as string,
        ...(options.since ? { since: options.since as string } : {}),
        json: options.json as boolean,
        write: log
      });
    });
  });

const pin = program
  .command("pin")
  .description("What each upstream advertised when it was last looked at, and accepting a change to it.");

pin
  .command("list")
  .description("Show any tool that advertises something different from what was pinned.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--json", "emit JSON", false)
  .action(async (options: Record<string, unknown>) => {
    await run(async () => {
      await runPinCommand({
        config: options["config"] as string,
        action: "list",
        ...(options["json"] !== undefined ? { json: options["json"] as boolean } : {}),
        write: log
      });
    });
  });

pin
  .command("accept")
  .argument("[tool]", "the tool whose current contract becomes the pin")
  .description("Record what a tool advertises now as what this gateway expects.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--all", "accept every tool's current contract", false)
  .option("--by <name>", "who reviewed it, for the record")
  .action(async (tool: string | undefined, options: Record<string, unknown>) => {
    await run(async () => {
      await runPinCommand({
        config: options["config"] as string,
        action: "accept",
        ...(tool !== undefined ? { tool } : {}),
        ...(options["all"] !== undefined ? { all: options["all"] as boolean } : {}),
        ...(options["by"] !== undefined ? { by: options["by"] as string } : {}),
        write: log
      });
    });
  });

const exposure = program
  .command("exposure")
  .description("Switch one of this gateway's tools off, or hand it back to policy.");

/*
 * Commander passes `(options, command)` for a command with no argument and
 * `(arg, options, command)` for one with. Telling them apart by position is
 * how `list` came to read the Command object as its options; the argument's
 * type is the thing that actually distinguishes them.
 */
function exposureAction(action: "list" | "off" | "on") {
  return async (first: unknown, second?: unknown) => {
    const tool = typeof first === "string" ? first : undefined;
    const options = ((tool === undefined ? first : second) ?? {}) as Record<string, unknown>;
    await run(async () => {
      await runExposureCommand({
        config: options["config"] as string,
        action,
        ...(tool !== undefined ? { tool } : {}),
        ...(options["tenant"] !== undefined ? { tenant: options["tenant"] as string } : {}),
        ...(options["reason"] !== undefined ? { reason: options["reason"] as string } : {}),
        ...(options["force"] !== undefined ? { force: options["force"] as boolean } : {}),
        ...(options["json"] !== undefined ? { json: options["json"] as boolean } : {}),
        write: log
      });
    });
  };
}

exposure
  .command("list")
  .description("Show which tools are switched off.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--tenant <id>", "whose switches to show")
  .option("--json", "emit JSON", false)
  .action(exposureAction("list"));

exposure
  .command("off <tool>")
  .description("Withdraw a tool from the model and refuse every call to it.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--tenant <id>", "whose switch to flip")
  .option("--reason <text>", "recorded in the audit log")
  .option("--force", "do not connect upstreams to check the tool name", false)
  .action(exposureAction("off"));

exposure
  .command("on <tool>")
  .description("Clear the override and let policy decide again.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--tenant <id>", "whose switch to flip")
  .option("--force", "do not connect upstreams to check the tool name", false)
  .action(exposureAction("on"));

/*
 * The operator's side of the gateway's own sign-in: connect codes for people
 * adding this gateway to claude.ai or ChatGPT, and the connections they made.
 */
const connections = program
  .command("connections")
  .description("Make connect codes for the gateway's own sign-in, and list or revoke the connections made with them.");

connections
  .command("code")
  .description("Make a one-time code a person types when they add this gateway to claude.ai or ChatGPT.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .requiredOption("--label <name>", "what to call this connection, such as \"Asha's laptop\"")
  .option("--actor <person>", "who it is for, as the audit log will name them (default: the label)")
  .option("--public-url <url>", "the gateway's https address, to print the URL to paste (or HMCP_PUBLIC_URL)")
  .option("--json", "emit JSON", false)
  .action(async (options: Record<string, unknown>) => {
    await run(async () => {
      runConnectionsCommand({
        config: options["config"] as string,
        action: "code",
        label: options["label"] as string,
        actor: options["actor"] as string | undefined,
        publicUrl: httpDeploymentOptions({ publicUrl: options["publicUrl"] as string | undefined }, process.env).publicUrl,
        json: options["json"] as boolean,
        write: log
      });
    });
  });

connections
  .command("list")
  .description("Show the live connections: who, which app, and when each was last used.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--revoked", "include revoked connections", false)
  .option("--json", "emit JSON", false)
  .action(async (options: Record<string, unknown>) => {
    await run(async () => {
      runConnectionsCommand({
        config: options["config"] as string,
        action: "list",
        includeRevoked: options["revoked"] as boolean,
        json: options["json"] as boolean,
        write: log
      });
    });
  });

connections
  .command("revoke")
  .argument("[id]", "the connection to end, from `connections list`")
  .description("End a connection now: its tokens stop working on their next use. --all ends every one.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--all", "end every connection, unused connect code and open sign-in page", false)
  .action(async (id: string | undefined, options: Record<string, unknown>) => {
    await run(async () => {
      runConnectionsCommand({
        config: options["config"] as string,
        action: "revoke",
        id,
        all: options["all"] as boolean,
        write: log
      });
    });
  });

/*
 * The terminal half of the console's per-tool rule dialog.
 *
 * `[tool]` is optional so the bare command lists what is unclassified and what
 * has been set — the question someone has before they have a tool name.
 *
 * `classify` stays as an alias, and not out of politeness: the refusal handed
 * to the *model* for an unclassified tool names it, so an agent reports that
 * string to a human who then types it.
 */
function ruleAction(forcedClear = false) {
  return async (tool: string | undefined, options: Record<string, unknown>) => {
    await run(async () => {
      await runRuleCommand({
        config: options["config"] as string,
        ...(tool !== undefined ? { tool } : {}),
        ...(options["effect"] !== undefined ? { effect: options["effect"] as string } : {}),
        ...(options["decision"] !== undefined ? { decision: options["decision"] as string } : {}),
        ...(options["reason"] !== undefined ? { reason: options["reason"] as string } : {}),
        ...(options["bound"] !== undefined ? { bound: options["bound"] as string[] } : {}),
        ...(options["onViolation"] !== undefined ? { onViolation: options["onViolation"] as string } : {}),
        ...(options["unknownArgs"] !== undefined ? { unknownArgs: options["unknownArgs"] as string } : {}),
        ...(options["keepBounds"] !== undefined ? { keepBounds: options["keepBounds"] as boolean } : {}),
        ...(options["dropBounds"] !== undefined ? { dropBounds: options["dropBounds"] as boolean } : {}),
        ...(options["overrideDeny"] !== undefined ? { overrideDeny: options["overrideDeny"] as string } : {}),
        ...(forcedClear || options["clear"] ? { clear: true } : {}),
        ...(options["list"] !== undefined ? { list: options["list"] as boolean } : {}),
        ...(options["dryRun"] !== undefined ? { dryRun: options["dryRun"] as boolean } : {}),
        ...(options["yesReally"] !== undefined ? { yesReally: options["yesReally"] as boolean } : {}),
        ...(options["json"] !== undefined ? { json: options["json"] as boolean } : {}),
        write: log
      });
    });
  };
}

function withRuleOptions(command: ReturnType<typeof program.command>) {
  return command
    .option("-c, --config <file>", "gateway config", "gateway.yaml")
    .option("--effect <kind>", "read | write | destructive")
    .option("--decision <kind>", "allow | approve | deny")
    .option("--reason <text>", "recorded in the rule, the log, and told to the model on a refusal")
    .option("--bound <path.key=value>", "argument bound, repeatable", collect, [])
    .option("--on-violation <kind>", "what a call outside the bounds gets: deny | approve")
    .option(
      "--unknown-args <kind>",
      "an argument no bound claims: allow | deny | approve. With --bound and no --unknown-args it follows " +
        "--on-violation (deny by default), so a required argument no --bound mentions refuses every call"
    )
    .option("--keep-bounds", "carry the bounds the governing rule sets", false)
    .option("--drop-bounds", "write a rule with no bounds, even where bounds exist today", false)
    .option("--override-deny <rule-id>", "name the rule whose decision this reverses")
    .option("--clear", "remove the rule set from here and hand the tool back to policy", false)
    .option("--list", "show what is unclassified and what has been set", false)
    .option("--dry-run", "print the rule and the outcome, write nothing", false)
    .option("--yes-really", "required to let a destructive tool run with nobody asked", false)
    .option("--json", "emit JSON", false);
}

withRuleOptions(
  program.command("rule [tool]").description("Set what a tool may do, or hand it back to policy.")
).action(ruleAction());

withRuleOptions(
  program
    .command("classify [tool]")
    .description("Say what an unclassified tool does. An alias for `rule`.")
).action(ruleAction());

program
  .command("adopt")
  .description("Put this gateway in front of the MCP servers a client already has configured.")
  .option("--apply", "write the files and edit the client config; without it, only report", false)
  .option("--revert", "restore the servers this command replaced", false)
  .option(
    "--scope <scope>",
    "project | local | user (Claude Code), claude-desktop, cursor-project | cursor-user, " +
      "vscode-project | vscode-user, copilot-cli, antigravity | antigravity-project, devin | devin-project, " +
      "junie | junie-project, roo-project, codex | codex-project (Codex and the ChatGPT desktop app), windsurf; " +
      "detected when there is only one"
  )
  .option("--name <pair>", "rename an upstream: <original>=<name>; repeatable", collect, [] as string[])
  .option("--gateway-name <name>", "the gateway's name, which names it in the audit log", "claude-code")
  .option("--entry-name <name>", "what to call the gateway in the client's config", "hmcp")
  .option("--posture <mode>", "read-only | approve-writes | locked", "approve-writes")
  .option("--mode <mode>", "observe | enforce; asked for when applying at a terminal, otherwise observe")
  .option("--on-unclassified <kind>", "what a tool nothing classified gets: approve (default) | deny")
  .option("--no-packs", "do not write the ready-made classification for a server adopt recognises")
  .option("--client-allow", "allow the gateway's tools in the client's own settings, so you are not asked twice")
  .option("--no-client-allow", "leave the client's own permission settings alone, without asking")
  .option("--copy-env", "resolve ${VAR} now and write literal values into gateway.yaml", false)
  .option("--allow-local-http", "adopt HTTP upstreams on loopback, relaxing the SSRF guard", false)
  .option("--strict-egress", "pin seeded egress entries to the upstream's port", false)
  .option("--local", "point the client at this build on disk instead of a published version")
  .option("--pin <version>", "the published version to pin in the client's config")
  .option("--relative-config", "write a relative -c path, for a config meant to be shared", false)
  .option("--out-dir <dir>", "where to write gateway.yaml and policy.yaml")
  .option("--no-register", "do not add this gateway to the console's registry")
  .option("--id <id>", "the registry id to use")
  .option("--registry <file>", "the console's server registry")
  .option("--purge", "with --revert, also delete the generated files", false)
  .action(async (options) => {
    await run(async () => {
      const shared = {
        scope: options.scope as Scope | undefined,
        registry: options.registry as string | undefined,
        write: log
      };
      if (options.revert) {
        await runRevertCommand({ ...shared, purge: options.purge as boolean });
        return;
      }
      const mode = options.mode as string | undefined;
      if (mode !== undefined && mode !== "observe" && mode !== "enforce") {
        throw new Error(`--mode must be observe or enforce, not ${JSON.stringify(mode)}`);
      }
      const onUnclassified = options.onUnclassified as string | undefined;
      if (onUnclassified !== undefined && onUnclassified !== "approve" && onUnclassified !== "deny") {
        throw new Error(`--on-unclassified must be approve or deny, not ${JSON.stringify(onUnclassified)}`);
      }
      await runAdoptCommand({
        ...shared,
        ...(mode ? { mode } : {}),
        ...(onUnclassified ? { onUnclassified } : {}),
        ...(options.clientAllow !== undefined ? { clientAllow: options.clientAllow as boolean } : {}),
        // Only when a person is at both ends of the terminal. Piped or
        // scripted, there is nobody to answer, and the default is used.
        ...(process.stdin.isTTY && process.stdout.isTTY ? { ask: askOnTerminal } : {}),
        apply: options.apply as boolean,
        name: options.gatewayName as string,
        entryName: options.entryName as string,
        posture: options.posture as Posture,
        // Commander gives `packs: false` for --no-packs.
        ...(options.packs === false ? { noPacks: true } : {}),
        copyEnv: options.copyEnv as boolean,
        allowLocalHttp: options.allowLocalHttp as boolean,
        strictEgress: options.strictEgress as boolean,
        names: options.name as string[],
        local: options.local as boolean | undefined,
        pinVersion: options.pin as string | undefined,
        relativeConfig: options.relativeConfig as boolean,
        outDir: options.outDir as string | undefined,
        register: options.register as boolean,
        id: options.id as string | undefined
      });
    });
  });

/*
 * The Claude Code guard. Bare `guard` is the hook itself: Claude Code runs it
 * before (and, with --event post, after) every tool call, with the call on
 * stdin. `install` and `uninstall` add and remove that hook.
 */
const guard = program
  .command("guard")
  .description("Check one Claude Code tool call against policy (run by a Claude Code hook, reading it on stdin).")
  .option("-c, --config <file>", "the toolbox's gateway.yaml, or a policy.yaml")
  .option("--event <pre|post>", "before the call (pre, the default) or after it (post)", "pre")
  .option("--wait <seconds>", "how long a held call waits for a person")
  .option("--entry-name <name>", "what the toolbox is called in Claude Code; repeatable", collect, [] as string[])
  .option("--scope <scope>", "which settings file installed this hook (user | project), so a refusal can say how to remove it")
  .option("--project-dir <dir>", "the project, for --scope project")
  // So `guard install --config x` gives --config to install, not to the hook command it shares a name with.
  .enablePositionalOptions()
  .action(async (options) => {
    // Never through `run`: whatever goes wrong here has to come out as a refusal Claude Code reads.
    let input = "";
    try {
      for await (const chunk of process.stdin) input += chunk;
    } catch {
      /* an unreadable stdin is not JSON, and runGuardHook refuses it as such */
    }
    const result = await runGuardHook({
      config: options.config as string | undefined,
      event: options.event as string | undefined,
      waitSeconds: options.wait as string | undefined,
      entryNames: options.entryName as string[],
      scope: options.scope as string | undefined,
      projectDir: options.projectDir as string | undefined,
      home: homedir(),
      input
    });
    if (result.stderr) process.stderr.write(escapeForDisplay(result.stderr));
    if (result.stdout) process.stdout.write(result.stdout);
    process.exitCode = result.exitCode;
  });

function guardScopeOf(options: Record<string, unknown>): { scope: GuardScope; projectDir?: string } {
  const scope = options["scope"] as string;
  if (scope !== "user" && scope !== "project") throw new GuardInstallError(`--scope must be user or project, not ${JSON.stringify(scope)}`);
  return scope === "project"
    ? { scope, projectDir: resolve((options["projectDir"] as string | undefined) ?? process.cwd()) }
    : { scope };
}

guard
  .command("install")
  .description("Add the guard's hooks to Claude Code's settings, so every tool it uses is checked first.")
  .requiredOption("-c, --config <file>", "the toolbox's gateway.yaml, or a policy.yaml")
  .option("--scope <scope>", "user (all projects) | project (.claude/settings.local.json in --project-dir)", "user")
  .option("--project-dir <dir>", "the project folder, for --scope project (default: here)")
  .option("--wait <seconds>", "how long a held call waits for a person (default: the policy's, or 120)")
  .option("--entry-name <name>", "what the toolbox is called in Claude Code", "hmcp")
  .option("--local", "run this build on disk instead of a published version (default from a checkout)")
  .option("--no-local", "run the published version, even from a checkout")
  .option("--dry-run", "show what would be written, write nothing", false)
  .action(async (options: Record<string, unknown>) => {
    await run(async () => {
      const result = installGuard({
        ...guardScopeOf(options),
        home: homedir(),
        configPath: resolve(options["config"] as string),
        ...(options["wait"] !== undefined ? { waitSeconds: Number(options["wait"]) } : {}),
        entryName: options["entryName"] as string,
        ...(options["local"] !== undefined ? { local: options["local"] as boolean } : {}),
        dryRun: options["dryRun"] as boolean
      });
      if (result.dryRun) {
        log(`Would write ${result.settingsPath}:`);
        log(JSON.stringify(result.settings, null, 2));
        return;
      }
      log(
        result.changed
          ? `Added the guard's hooks to ${result.settingsPath}.`
          : `The guard's hooks are already in ${result.settingsPath}; nothing changed.`
      );
      log(`Every tool Claude Code uses -- connectors, plugins, the terminal and file edits -- is now checked by`);
      log(`the policy in ${result.configPath} first. A call that needs your OK waits up to ${result.waitSeconds}s`);
      log(`for you in the hardened-mcp console, under "Waiting for you".`);
      if (result.observing) log(`That policy only observes: calls are recorded, and nothing is blocked or held.`);
      if (result.gitignoreWarning) log(`Note: ${result.gitignoreWarning}`);
      log(`Restart Claude Code to pick this up. \`hmcp-gateway guard uninstall\` takes it out again.`);
    });
  });

guard
  .command("uninstall")
  .description("Take the guard's hooks out of Claude Code's settings, and nothing else.")
  .option("--scope <scope>", "user | project", "user")
  .option("--project-dir <dir>", "the project folder, for --scope project (default: here)")
  .option("--dry-run", "say what would be removed, write nothing", false)
  .action(async (options: Record<string, unknown>) => {
    await run(async () => {
      const result = uninstallGuard({ ...guardScopeOf(options), home: homedir(), dryRun: options["dryRun"] as boolean });
      if (result.removed === 0) {
        log(`No guard hooks installed from here were found in ${result.settingsPath}; nothing changed.`);
        return;
      }
      log(`${result.dryRun ? "Would remove" : "Removed"} the guard's ${result.removed} hook entr${result.removed === 1 ? "y" : "ies"} from ${result.settingsPath}.`);
      if (!result.dryRun) log(`Restart Claude Code to pick this up.`);
    });
  });

program
  .command("scan")
  .description("Scan every upstream server's advertised tool surface.")
  .option("-c, --config <file>", "gateway config", "gateway.yaml")
  .option("--sarif <file>", "also write SARIF")
  .option("--allow-high", "exit 0 even when a high-severity finding is reported", false)
  .action(async (options) => {
    await run(async () => {
      const { gateway, config, policy } = openGateway(options.config as string);
      try {
        await gateway.connectUpstreams();
        const result = gateway.scanUpstreams();
        process.stdout.write(toText(result, "upstream MCP servers"));
        if (options.sarif) {
          writeFileSync(resolve(options.sarif as string), toSarif(result, "upstream MCP servers"), "utf8");
          log(`SARIF written to ${options.sarif}`);
        }
        if (!result.ok && !options.allowHigh) process.exitCode = 1;
      } finally {
        await gateway.close();
      }
    });
  });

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
/**
 * The desktop notifier for a serving gateway, or undefined for none.
 *
 * `HMCP_NOTIFY` decides if it is set, then the config's `notify`, then the
 * transport: over stdio the gateway is on someone's own machine, and over
 * HTTP it usually is not.
 */
function notifierFor(configPath: string, overHttp: boolean): ((notice: ParkedNotice) => void) | undefined {
  const env = process.env["HMCP_NOTIFY"];
  let enabled: boolean | undefined = env === undefined ? undefined : !["0", "false", "off", "no", ""].includes(env.toLowerCase());
  if (enabled === undefined) {
    try {
      enabled = loadGatewayConfig(configPath).config.notify;
    } catch {
      /* the real load, a line later, reports a config that does not parse */
    }
  }
  return (enabled ?? !overHttp) ? createNotifier() : undefined;
}

/** Asks one question on the terminal and returns the line typed. */
async function askOnTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function log(message: string): void {
  process.stdout.write(`${escapeForDisplay(message)}\n`);
}

function warn(message: string): void {
  process.stderr.write(`${escapeForDisplay(message)}\n`);
}

async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (
      err instanceof ExposureCommandError ||
      err instanceof AdoptCommandError ||
      err instanceof RuleCommandError ||
      err instanceof PinCommandError ||
      err instanceof ConnectionsCommandError ||
      err instanceof GuardInstallError
    ) {
      warn(`error: ${err.message}`);
      process.exit(1);
    }
    if (err instanceof PolicyError || err instanceof TenantError || (err as Error)?.name === "EgressDenied") {
      warn(`\nerror: ${(err as Error).message}`);
      process.exit(1);
    }
    warn(`\nerror: ${(err as Error)?.message ?? String(err)}`);
    process.exit(1);
  }
}

await program.parseAsync(process.argv);
