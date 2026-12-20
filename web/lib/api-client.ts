"use client";

// ============================================================================
// Centralized client-side GET fetcher with a per-endpoint circuit breaker.
//
// WHY THIS EXISTS: React Query is configured to never auto-refetch an errored
// query (see app/providers.tsx). But that guard lives in a long-lived singleton
// QueryClient — a stale tab, a render/remount loop, or a future regression can
// still machine-gun an endpoint. Every read lands on the same Postgres, so one
// failing endpoint must never be able to hammer it. This breaker is the hard,
// framework-independent backstop:
// once an endpoint errors, repeat calls fail fast WITHOUT touching the network
// until a cooldown elapses.
//
// The tunables live in one reviewable place — here.
// ============================================================================

export const API_CLIENT_LIMITS = {
  /**
   * After a GET to an endpoint errors, short-circuit all further calls to that
   * same endpoint for this long (ms). This is what caps a runaway loop to at
   * most one real network hit per window instead of dozens per second.
   */
  failureCooldownMs: 10_000,
};

type BreakerState = { openUntil: number; lastError: string };

// Module-scoped, per-endpoint state. Keyed by URL so a failure on /api/desktops
// never blocks an unrelated /api/pools call.
const breakers = new Map<string, BreakerState>();

// Share a single in-flight promise for identical concurrent GETs so a burst of
// observers/renders collapses to one network request.
const inflight = new Map<string, Promise<unknown>>();

/**
 * GET `url` and parse JSON. Throws a GENERIC `Error("API error (<status>)")` on
 * a non-2xx (no server detail leaks to the client). While an
 * endpoint's breaker is open, throws immediately without a network call.
 */
export async function apiGet<T>(url: string): Promise<T> {
  const breaker = breakers.get(url);
  if (breaker && Date.now() < breaker.openUntil) {
    // Circuit open — fail fast, do NOT touch the gateway.
    throw new Error(breaker.lastError);
  }

  const existing = inflight.get(url);
  if (existing) return existing as Promise<T>;

  const run = (async () => {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const message = `API error (${res.status})`;
        breakers.set(url, {
          openUntil: Date.now() + API_CLIENT_LIMITS.failureCooldownMs,
          lastError: message,
        });
        throw new Error(message);
      }
      // Recovered — clear any open breaker.
      breakers.delete(url);
      return (await res.json()) as T;
    } catch (err) {
      // Network/parse failure also trips the breaker (only if not already set
      // above, to preserve the HTTP status message).
      if (!breakers.has(url)) {
        breakers.set(url, {
          openUntil: Date.now() + API_CLIENT_LIMITS.failureCooldownMs,
          lastError: err instanceof Error ? err.message : "API error",
        });
      }
      throw err;
    } finally {
      inflight.delete(url);
    }
  })();

  inflight.set(url, run);
  return run;
}
