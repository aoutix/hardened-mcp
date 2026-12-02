import type { AuthorizationServerConfig } from "hmcp-core";

/**
 * Per-caller rate limits for the authorization server's endpoints.
 *
 * The sign-in store caps what can pile up on disk (unused registered apps,
 * open sign-ins), but a cap is shared by everyone: one caller who reaches it
 * locks out the rest. These limits are per caller, so one address hammering
 * the token or registration endpoint is slowed down alone.
 *
 * In memory, per process. Several gateway processes behind one balancer each
 * keep their own counts, so the effective limit is that many times higher;
 * that is acceptable for a limit whose job is to stop floods, not to meter.
 *
 * A token bucket per key: it holds up to `limit` tokens, refills at `limit`
 * per `windowMs`, and each request takes one. An empty bucket is a 429 with
 * `Retry-After` set to when the next token arrives.
 *
 * The limits come from the policy, `authorization_server.rate_limits`.
 *
 * Memory is bounded: at most `maxKeys` buckets are kept. When a new key would
 * pass that, buckets that have refilled completely (indistinguishable from a
 * new one) are dropped first, then the least recently used. An evicted bucket
 * starts full again, which favours the caller it belonged to, never another.
 */

export interface RateLimit {
  /** Requests allowed per window, and the most allowed at once. */
  readonly limit: number;
  readonly windowMs: number;
}

/** The policy's `authorization_server.rate_limits`, as the policy schema fills it. */
export type PolicyRateLimits = AuthorizationServerConfig["rate_limits"];

/** The most buckets one limiter keeps. */
export const DEFAULT_MAX_KEYS = 10_000;

interface Bucket {
  tokens: number;
  at: number;
}

export type RateDecision = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly perMs: number;

  constructor(
    private readonly rule: RateLimit,
    private readonly now: () => number = Date.now,
    private readonly maxKeys: number = DEFAULT_MAX_KEYS
  ) {
    if (!(rule.limit > 0) || !(rule.windowMs > 0)) throw new Error("a rate limit needs a positive limit and window");
    this.perMs = rule.limit / rule.windowMs;
  }

  /** Takes one request's token for `key`, or says how long until there is one. */
  take(key: string): RateDecision {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (bucket) {
      // Most recently used goes to the end, so eviction takes from the front.
      this.buckets.delete(key);
      bucket.tokens = Math.min(this.rule.limit, bucket.tokens + (now - bucket.at) * this.perMs);
      bucket.at = now;
    } else {
      this.makeRoom(now);
      bucket = { tokens: this.rule.limit, at: now };
    }
    this.buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true };
    }
    // Rounded to whole ms first, so floating-point dust cannot add a second.
    const waitMs = Math.round((1 - bucket.tokens) / this.perMs);
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
  }

  /** How many buckets are held. For tests. */
  get size(): number {
    return this.buckets.size;
  }

  private makeRoom(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.at) * this.perMs >= this.rule.limit) this.buckets.delete(key);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value as string;
      this.buckets.delete(oldest);
    }
  }
}

/** One limiter for each of the policy's limits. */
export interface OAuthRateLimiters {
  readonly tokenPerClient: RateLimiter;
  readonly tokenPerIp: RateLimiter;
  readonly registerPerIp: RateLimiter;
  readonly revokePerIp: RateLimiter;
  /** GET /oauth/authorize: the sign-in page. */
  readonly authorizePerIp: RateLimiter;
  /** POST /oauth/authorize/decision: the page's form. */
  readonly decisionPerIp: RateLimiter;
}

export function oauthRateLimiters(
  limits: PolicyRateLimits,
  now: () => number = Date.now,
  maxKeys: number = DEFAULT_MAX_KEYS
): OAuthRateLimiters {
  const rule = (r: { limit: number; window_seconds: number }): RateLimit => ({
    limit: r.limit,
    windowMs: r.window_seconds * 1000
  });
  return {
    tokenPerClient: new RateLimiter(rule(limits.token_per_client), now, maxKeys),
    tokenPerIp: new RateLimiter(rule(limits.token_per_ip), now, maxKeys),
    registerPerIp: new RateLimiter(rule(limits.register_per_ip), now, maxKeys),
    revokePerIp: new RateLimiter(rule(limits.revoke_per_ip), now, maxKeys),
    authorizePerIp: new RateLimiter(rule(limits.authorize_per_ip), now, maxKeys),
    decisionPerIp: new RateLimiter(rule(limits.decision_per_ip), now, maxKeys)
  };
}
