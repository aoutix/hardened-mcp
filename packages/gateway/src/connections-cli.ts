import { randomUUID } from "node:crypto";
import { AuditLog, NO_TENANT, OAuthStore, type OAuthConnection } from "hmcp-core";
import { parsePublicUrl } from "./serve-http.js";
import { readGatewayFiles } from "./open.js";
import { MCP_PATH } from "./authz/metadata.js";

/**
 * Connect codes and connections, from a terminal: the operator's side of the
 * gateway's own sign-in.
 *
 *   hmcp-gateway connections code --label "Asha's laptop" [--actor asha@acme.test]
 *   hmcp-gateway connections list [--revoked] [--json]
 *   hmcp-gateway connections revoke <id>
 *   hmcp-gateway connections revoke --all
 *
 * A connect code is what a person types on the sign-in page when they add
 * this gateway to claude.ai or ChatGPT. It is made for one person, works
 * once, and stops working ten minutes after it is made. The connection that
 * sign-in starts is recorded under that person: every call it makes is in
 * the audit log as `oauth:<person>`.
 *
 * Works on the store the policy's `authorization_server.store_path` names,
 * read the way `serve` reads it, so it can run beside a serving gateway (the
 * store is built for several processes at once). What it does is recorded in
 * the gateway's audit log too: who made a code for whom, and who revoked
 * what. Never the code itself.
 *
 * Factored out of `cli.ts` so the tests can call it, as `exposure` is.
 */

export interface ConnectionsCommandOptions {
  readonly config: string;
  readonly action: "code" | "list" | "revoke";
  /** `code`: what this connection is called, such as "Asha's laptop". */
  readonly label?: string | undefined;
  /** `code`: the person it is for, as the audit log names them. Defaults to the label. */
  readonly actor?: string | undefined;
  /** `revoke`: the connection to end. */
  readonly id?: string | undefined;
  /** `revoke`: end every connection, and every sign-in under way. */
  readonly all?: boolean | undefined;
  /** `list`: include revoked connections. */
  readonly includeRevoked?: boolean | undefined;
  readonly json?: boolean | undefined;
  /** `code`: the gateway's public URL (`--public-url`, or `HMCP_PUBLIC_URL`), to say what to paste. */
  readonly publicUrl?: string | undefined;
  /** Injected by the CLI; the tests capture it. */
  readonly write?: (line: string) => void;
}

export class ConnectionsCommandError extends Error {}

export interface ConnectionsCommandResult {
  /** `code`: the code, shown once. */
  readonly code?: { readonly code: string; readonly expires_at: number; readonly label: string; readonly actor: string; readonly url?: string };
  /** `list`: the connections shown. */
  readonly connections?: OAuthConnection[];
  /** `revoke`: how many connections were ended. */
  readonly revoked?: number;
}

/** The longest label and person kept. The person matches the audit log's actor cap. */
const MAX_LABEL = 100;
const MAX_ACTOR = 120;

/** A human at a terminal with the store file: the OS user really is who. */
function operator(): string {
  return process.env["HMCP_ACTOR"] ?? process.env["USER"] ?? "operator";
}

/** Control characters and runs of whitespace flattened to one space, trimmed. */
function flat(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

function when(ms: number | null): string {
  return ms === null ? "never" : new Date(ms).toISOString();
}

export function runConnectionsCommand(options: ConnectionsCommandOptions): ConnectionsCommandResult {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const { config, policy, base } = readGatewayFiles(options.config);
  const block = policy.authorization_server;
  if (!block) {
    throw new ConnectionsCommandError(
      `this policy has no authorization_server block, so this gateway has no sign-in to make codes for. ` +
        `Add "authorization_server: {}" to the policy to turn it on.`
    );
  }
  if (options.action === "code" && block.enabled !== true) {
    throw new ConnectionsCommandError(
      `authorization_server.enabled is false in this policy, so nobody could use a connect code. Turn it on first.`
    );
  }

  // Checked before the store is opened, so a mistake creates no file.
  let label = "";
  let actor = "";
  let url: string | undefined;
  if (options.action === "code") {
    label = flat(options.label ?? "");
    if (label === "") throw new ConnectionsCommandError(`give the connection a name with --label, such as --label "Asha's laptop"`);
    if (label.length > MAX_LABEL) throw new ConnectionsCommandError(`--label is longer than ${MAX_LABEL} characters`);
    actor = flat(options.actor ?? "") || label;
    if (actor.length > MAX_ACTOR) throw new ConnectionsCommandError(`--actor is longer than ${MAX_ACTOR} characters`);
    if (options.publicUrl) url = `${parsePublicUrl(options.publicUrl).origin}${MCP_PATH}`;
  }
  if (options.action === "revoke" && !options.all && !options.id) {
    throw new ConnectionsCommandError(`name the connection to revoke (see "hmcp-gateway connections list"), or pass --all`);
  }
  if (options.action === "revoke" && options.all && options.id) {
    throw new ConnectionsCommandError(`give a connection id or --all, not both`);
  }

  const audit = new AuditLog({
    config: policy.audit,
    session: `cli:${randomUUID()}`,
    component: `gateway:${config.name}`,
    actor: operator(),
    cwd: base
  });
  const store = OAuthStore.fromConfig(block, { cwd: base });
  try {
    if (options.action === "code") {
      const issued = store.issueConnectCode({ label, tenant: NO_TENANT, actor });
      audit.append({
        tool: "oauth/connect-code",
        decision: "allow",
        outcome: "completed",
        rule_id: "oauth.connect_code.issued",
        tenant: null,
        reason: `made a connect code for ${JSON.stringify(label)} (person: ${actor}), usable until ${when(issued.expires_at)}`
      });
      const result = { code: issued.code, expires_at: issued.expires_at, label, actor, ...(url ? { url } : {}) };
      if (options.json) {
        write(JSON.stringify(result, null, 2));
        return { code: result };
      }
      const minutes = Math.round((issued.expires_at - Date.now()) / 60_000);
      write(`Connect code for ${JSON.stringify(label)}, recorded as ${actor}:`);
      write("");
      write(`    ${issued.code}`);
      write("");
      write(`It works once, and stops working at ${when(issued.expires_at)} (in about ${minutes} minutes).`);
      write(`This is the only time it is shown; only a fingerprint of it is kept.`);
      write("");
      write(`In claude.ai or ChatGPT, add a custom connector with this URL:`);
      write("");
      write(`    ${url ?? `<this gateway's public URL>${MCP_PATH}`}`);
      if (!url) write(`(pass --public-url, or set HMCP_PUBLIC_URL, to have it filled in)`);
      write("");
      write(`When the app opens this gateway's sign-in page, type the code there and choose Allow.`);
      return { code: result };
    }

    if (options.action === "list") {
      const connections = store.listConnections({ includeRevoked: options.includeRevoked === true });
      if (options.json) {
        write(JSON.stringify(connections, null, 2));
        return { connections };
      }
      if (connections.length === 0) {
        write(options.includeRevoked ? "No connections." : "No live connections.");
        return { connections };
      }
      for (const c of connections) {
        const name = store.getClient(c.client_id)?.metadata["client_name"];
        write(`${c.id}  ${JSON.stringify(c.label)}  person: ${c.actor}`);
        write(
          `    app ${c.client_id}${typeof name === "string" ? ` (calls itself ${JSON.stringify(flat(name))})` : ""}`
        );
        write(
          `    connected ${when(c.created_at)}, last used ${when(c.last_used_at)}, ` +
            (c.revoked_at !== null
              ? `revoked ${when(c.revoked_at)} (${c.revoked_reason ?? "no reason"})`
              : `must sign in again by ${when(c.absolute_expires_at)}`)
        );
      }
      return { connections };
    }

    // revoke
    if (options.all) {
      const count = store.revokeAll("revoked from the command line");
      audit.append({
        tool: "oauth/connections",
        decision: "allow",
        outcome: "completed",
        rule_id: "oauth.connection.revoked_all",
        tenant: null,
        reason: `revoked every connection (${count} live) and every sign-in under way, from the command line`
      });
      write(`Revoked ${count} connection${count === 1 ? "" : "s"}. Unused connect codes and open sign-in pages no longer work either.`);
      return { revoked: count };
    }
    const id = options.id!;
    const target = store.listConnections({ includeRevoked: true }).find((c) => c.id === id);
    if (!target) throw new ConnectionsCommandError(`there is no connection ${JSON.stringify(id)}; see "hmcp-gateway connections list"`);
    if (!store.revokeConnection(id, "revoked from the command line")) {
      write(`Connection ${id} was already revoked; nothing changed.`);
      return { revoked: 0 };
    }
    audit.append({
      tool: "oauth/connections",
      decision: "allow",
      outcome: "completed",
      rule_id: "oauth.connection.revoked",
      tenant: null,
      reason: `revoked connection ${id} (${JSON.stringify(target.label)}, person: ${target.actor}) from the command line`,
      via: { connection: target.id, client_id: target.client_id }
    });
    write(`Revoked connection ${id} (${JSON.stringify(target.label)}). Its tokens stop working on their next use.`);
    return { revoked: 1 };
  } finally {
    store.close();
  }
}
