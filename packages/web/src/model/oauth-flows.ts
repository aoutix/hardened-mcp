import type { OAuthClientRegistration } from "hmcp-core";
import { newState, type Discovered } from "hmcp-gateway";

/**
 * Sign-ins in progress, held in this console process's memory only.
 *
 * A flow carries the PKCE verifier, which together with the code is enough to
 * get a token, so it is never written to disk and never sent to the browser.
 * The browser holds only the `state`: 32 random bytes that name the flow.
 *
 * Single use: the first `/complete` for a state takes the verifier out and
 * nothing can complete it again. A flow that is not finished within ten
 * minutes is expired, then forgotten.
 */

export const FLOW_TTL_MS = 10 * 60 * 1000;
/** How long a finished or expired flow can still be asked about. */
const KEEP_AFTER_MS = 10 * 60 * 1000;

export type FlowStatus = "waiting" | "completing" | "done" | "failed" | "expired";

export interface OAuthFlow {
  readonly state: string;
  readonly secretName: string;
  readonly label?: string;
  codeVerifier: string;
  readonly redirectUri: string;
  readonly discovered: Discovered;
  readonly client: OAuthClientRegistration;
  readonly serverUrl: string;
  /** Plain name of the provider, for messages: "Notion". */
  readonly provider: string;
  status: FlowStatus;
  problem?: string;
  readonly expiresAt: number;
}

export type FlowInit = Omit<OAuthFlow, "state" | "status" | "expiresAt" | "problem">;

export type TakeResult =
  | { ok: true; flow: OAuthFlow }
  | { ok: false; why: "unknown" | "expired" | "used"; flow?: OAuthFlow };

export class OAuthFlows {
  private readonly flows = new Map<string, OAuthFlow>();
  constructor(private readonly opts: { ttlMs?: number; now?: () => number } = {}) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  create(init: FlowInit): OAuthFlow {
    this.sweep();
    const flow: OAuthFlow = { ...init, state: newState(), status: "waiting", expiresAt: this.now() + (this.opts.ttlMs ?? FLOW_TTL_MS) };
    this.flows.set(flow.state, flow);
    return flow;
  }

  /** For status polling. A waiting flow past its time reads as expired. */
  get(state: string): OAuthFlow | undefined {
    this.sweep();
    return this.flows.get(state);
  }

  /**
   * Claims a waiting flow for completion. After this the flow cannot be
   * claimed again, whatever the outcome.
   */
  take(state: string): TakeResult {
    this.sweep();
    const flow = this.flows.get(state);
    if (!flow) return { ok: false, why: "unknown" };
    if (flow.status === "expired") return { ok: false, why: "expired", flow };
    if (flow.status !== "waiting") return { ok: false, why: "used", flow };
    if (this.now() > flow.expiresAt) {
      flow.codeVerifier = "";
      flow.status = "expired";
      return { ok: false, why: "expired", flow };
    }
    flow.status = "completing";
    return { ok: true, flow };
  }

  finish(flow: OAuthFlow, problem?: string): void {
    flow.codeVerifier = "";
    flow.status = problem ? "failed" : "done";
    if (problem) flow.problem = problem;
  }

  /** Drops flows long past their expiry; an expired flow loses its verifier at once. */
  sweep(): void {
    const now = this.now();
    for (const [state, flow] of this.flows) {
      if (now > flow.expiresAt) {
        flow.codeVerifier = "";
        if (flow.status === "waiting") flow.status = "expired";
      }
      if (now > flow.expiresAt + KEEP_AFTER_MS) this.flows.delete(state);
    }
  }

  get size(): number {
    return this.flows.size;
  }
}
