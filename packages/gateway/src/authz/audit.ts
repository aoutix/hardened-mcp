import { randomUUID } from "node:crypto";
import { normalizeTenantKey, type AuditEntry, type AuditLog, type OAuthConnection } from "hmcp-core";
import { oauthActor } from "./verify.js";

/**
 * The authorization server's records in the gateway's audit log: tokens
 * issued, refreshed and revoked, apps registered, and the two refusals that
 * end a connection (a spent code or refresh token presented again).
 *
 * Written the way the admin surface writes its records: one `AuditLog` per
 * act from `Gateway.adminAudit`, attributed to who acted, in its own session.
 * No secret ever goes in. A record names the app by `client_id`, the
 * connection by its id, and says what happened and why; never a token, a
 * code, a verifier or a client secret. Nothing an app wrote about itself (its
 * name, its URLs) goes in either: those are the caller's words, not facts.
 *
 * Routine refusals (a bad request, a wrong secret, a rate limit) are not
 * recorded: anyone can send those, and letting anyone append to a
 * hash-chained log would make the log an amplifier. They go to the gateway's
 * log line by line instead, as before.
 */

export type OAuthAuditEvent =
  | { readonly kind: "token_issued" | "token_refreshed"; readonly connection: OAuthConnection }
  | {
      readonly kind: "token_revoked";
      readonly revoked: "connection" | "access_token";
      readonly connection: OAuthConnection;
    }
  | { readonly kind: "client_registered"; readonly clientId: string; readonly method: string }
  | { readonly kind: "code_reused" | "refresh_reused"; readonly clientId: string }
  /** A person typed a good connect code on the sign-in page: a connection now exists. */
  | { readonly kind: "signin_allowed"; readonly connection: OAuthConnection }
  /**
   * A person chose Deny, or a sign-in page was locked after too many wrong
   * connect codes. No person is known either way: no code worked.
   */
  | { readonly kind: "signin_denied" | "signin_locked"; readonly clientId: string };

export type OAuthAuditSink = (event: OAuthAuditEvent) => void;

/** The rule ids these records carry. They are in the hash chain, so they do not change. */
export const OAUTH_AUDIT_RULES = {
  token_issued: "oauth.token.issued",
  token_refreshed: "oauth.token.refreshed",
  token_revoked: "oauth.token.revoked",
  client_registered: "oauth.client.registered",
  code_reused: "oauth.code.reused",
  refresh_reused: "oauth.refresh.reused",
  signin_allowed: "oauth.signin.allowed",
  signin_denied: "oauth.signin.denied",
  signin_locked: "oauth.signin.locked"
} as const;

const MAX_ACTOR = 128;

/** `oauth-client:<id>`, flattened and capped: the app itself, when no person is involved. */
function clientActor(clientId: string): string {
  // eslint-disable-next-line no-control-regex
  const full = `oauth-client:${clientId.replace(/[\u0000-\u001f\u007f]+/g, " ")}`;
  return full.length > MAX_ACTOR ? `${full.slice(0, MAX_ACTOR - 1)}…` : full;
}

function tenantOf(connection: OAuthConnection): string | null {
  try {
    return normalizeTenantKey(connection.tenant);
  } catch {
    return null;
  }
}

/** The record for one event, and who it is attributed to. */
export function oauthAuditEntry(event: OAuthAuditEvent): { actor: string; entry: AuditEntry } {
  const rule_id = OAUTH_AUDIT_RULES[event.kind];
  switch (event.kind) {
    case "token_issued":
    case "token_refreshed":
    case "token_revoked": {
      const c = event.connection;
      const what =
        event.kind === "token_issued"
          ? "issued tokens"
          : event.kind === "token_refreshed"
            ? "refreshed tokens"
            : "revoked" in event && event.revoked === "connection"
              ? "revoked the connection, at the app's request"
              : "revoked one access token, at the app's request";
      return {
        actor: oauthActor(c.actor, c.label, c.id),
        entry: {
          tool: event.kind === "token_revoked" ? "oauth/revoke" : "oauth/token",
          decision: "allow",
          outcome: "completed",
          rule_id,
          tenant: tenantOf(c),
          reason: `${what} for connection ${c.id} (app ${c.client_id})`,
          via: { connection: c.id, client_id: c.client_id }
        }
      };
    }
    case "client_registered":
      return {
        actor: clientActor(event.clientId),
        entry: {
          tool: "oauth/register",
          decision: "allow",
          outcome: "completed",
          rule_id,
          tenant: null,
          reason: `registered app ${event.clientId} (${event.method})`
        }
      };
    case "signin_allowed": {
      const c = event.connection;
      return {
        actor: oauthActor(c.actor, c.label, c.id),
        entry: {
          tool: "oauth/authorize",
          decision: "allow",
          outcome: "completed",
          rule_id,
          tenant: tenantOf(c),
          reason: `connected app ${c.client_id} with a connect code, as connection ${c.id}`,
          via: { connection: c.id, client_id: c.client_id }
        }
      };
    }
    case "signin_denied":
    case "signin_locked":
      return {
        actor: clientActor(event.clientId),
        entry: {
          tool: "oauth/authorize",
          decision: "deny",
          outcome: "denied",
          rule_id,
          tenant: null,
          reason:
            event.kind === "signin_denied"
              ? `a person chose Deny on the sign-in page for app ${event.clientId}`
              : `the sign-in page for app ${event.clientId} was locked after too many wrong connect codes`
        }
      };
    case "code_reused":
    case "refresh_reused":
      return {
        actor: clientActor(event.clientId),
        entry: {
          tool: "oauth/token",
          decision: "deny",
          outcome: "denied",
          rule_id,
          tenant: null,
          reason:
            `a spent ${event.kind === "code_reused" ? "authorization code" : "refresh token"} was presented again ` +
            `by app ${event.clientId}; the connection it belongs to has been revoked`
        }
      };
  }
}

/** A sink writing to the gateway's audit log. */
export function gatewayAuditSink(gateway: { adminAudit(actor: string, session: string): AuditLog }): OAuthAuditSink {
  return (event) => {
    const { actor, entry } = oauthAuditEntry(event);
    gateway.adminAudit(actor, `oauth:${randomUUID()}`).append(entry);
  };
}
