import { createContext, useCallback, useContext } from "react";
import type { ServerSummary, TenantInfo } from "../api";
import type { Nav } from "../router";
import { serverName } from "../lib/server-name";

/**
 * What every page needs from the shell: which gateway and customer are on
 * screen, and a way to refresh the gateway list after a change that alters it
 * (a mode switch, a new gateway, a process start).
 */
export interface PageContextValue {
  /** The gateway on screen, or null when none is registered or usable. */
  server: ServerSummary | null;
  /** Shorthand for `server?.id ?? null`. */
  serverId: string | null;
  /** Every registered gateway, including broken entries (`ok: false`). */
  servers: ServerSummary[];
  /** The customer the console is scoped to (chosen, or the gateway's assumed one); null when none. */
  tenant: string | null;
  /** The gateway's customer setup, or null while loading / without a gateway. */
  tenantInfo: TenantInfo | null;
  /** Re-fetch the gateway list (and the counts in the sidebar). */
  reload: () => void;
  /** Pending approvals for the current gateway and customer (sidebar badge), null if unknown. */
  pendingCount: number | null;
  /** High-severity safety-check findings (sidebar badge), null if unknown. */
  highFindings: number | null;
  /** The current address: path and query. */
  nav: Nav;
}

export const PageCtx = createContext<PageContextValue | null>(null);

/** The page context; use on any page. */
export function usePage(): PageContextValue {
  const ctx = useContext(PageCtx);
  if (!ctx) throw new Error("usePage must be used inside the console shell");
  return ctx;
}

/**
 * The page context for a page that is about one gateway. The shell renders
 * such pages only when a gateway is selected, so `server` is never null here.
 */
export function useGateway(): PageContextValue & { server: ServerSummary; serverId: string } {
  const ctx = usePage();
  if (!ctx.server || !ctx.serverId) throw new Error("useGateway used on a page without a gateway");
  return ctx as PageContextValue & { server: ServerSummary; serverId: string };
}

/**
 * A server's name as a person reads it ("GitHub" for `github`), for the
 * toolbox on screen or the one named by `gatewayId`. Works outside the shell
 * too, where it can only make the id readable.
 */
export function useServerName(): (id: string, gatewayId?: string) => string {
  const ctx = useContext(PageCtx);
  const server = ctx?.server ?? null;
  const servers = ctx?.servers;
  return useCallback(
    (id: string, gatewayId?: string) => {
      const gw = gatewayId === undefined ? server : servers?.find((s) => s.id === gatewayId);
      return serverName(id, gw?.displayNames);
    },
    [server, servers]
  );
}

/**
 * The name of the toolbox on screen ("Main") for its own id, and null for any
 * other: a log shared by several toolboxes may hold a record about another
 * one, and an id alone doesn't say it is still that toolbox. Works outside
 * the shell too, where it knows none.
 */
export function useToolboxName(): (id: string) => string | null {
  const server = useContext(PageCtx)?.server ?? null;
  return useCallback((id: string) => (server && server.id === id ? server.label : null), [server]);
}
