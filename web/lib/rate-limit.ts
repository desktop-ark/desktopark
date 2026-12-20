// ============================================================================
// Rate-limit enforcement — the runtime half of lib/rate-limits.ts.
//
// Postgres-backed (system DB, table rate_limit_buckets), so every install —
// including an on-prem, LAN-only one with no cloud services — enforces the same
// limits. Serverless instances share nothing in memory, so the count has to
// live in a store they all reach; the database they already need is that store.
//
// ALGORITHM: sliding window, approximated from two fixed windows: the count in
// the current window plus the previous window's count weighted by how much of
// it still overlaps. ONE row
// per (rule, identifier), rolled forward in place by a single atomic upsert —
// one round trip per check, the row lock serializes concurrent hits so none are
// lost, and no row is ever deleted (the table holds one small row per caller).
//
// SHAPE OF THE CONTRACT: callers get a verdict, not a thrown error. Whether a
// store outage denies or allows is the RULE's decision (onBackendError), made
// per surface in rate-limits.ts — this module only carries it out and logs it.
//
// Server-side only — NEVER import from client components.
// ============================================================================

import { NextResponse } from "next/server";
import { systemQueryOne } from "@/lib/db";
import { RATE_LIMITS, RATE_LIMIT_IDENTIFIER_MAX_LENGTH, type RateLimitKey } from "@/lib/rate-limits";

export interface RateLimitVerdict {
  allowed: boolean;
  /** Seconds until the window frees up. Sent as Retry-After on a 429. */
  retryAfterSeconds: number;
  /** True when the verdict came from the onBackendError policy, not a real count. */
  degraded: boolean;
}

/**
 * Best-effort client IP for an unauthenticated surface.
 *
 * Takes the FIRST hop of x-forwarded-for — the reverse proxy in front of the app
 * must overwrite that header with the real client IP (docs/self-hosting.md), or
 * callers can choose their own bucket. Returns null when there is nothing
 * usable; callers must decide what an unidentifiable caller means for them
 * rather than silently sharing one bucket.
 */
export function clientIp(req: Request): string | null {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || null;
}

/**
 * Count one hit for (rule, identifier) and decide.
 *
 * `identifier` must be a stable, caller-controlled string — an IP for public
 * surfaces, a workspace-scoped principal for authenticated ones. NEVER pass a
 * raw token: it would end up stored as a bucket key, i.e. a credential at rest.
 * Denied hits count too, so a caller hammering a closed window stays closed.
 */
export async function checkRateLimit(
  key: RateLimitKey,
  identifier: string
): Promise<RateLimitVerdict> {
  const rule = RATE_LIMITS[key];
  const bucket = `${key}:${identifier}`.slice(0, RATE_LIMIT_IDENTIFIER_MAX_LENGTH);
  try {
    // Window start comes from the DB clock so every instance agrees on it. In
    // DO UPDATE every SET expression reads the OLD row, so prev_hits takes the
    // old window's count before hits is reset for the new one.
    const row = await systemQueryOne<{ hits: number; prev_hits: number; elapsed: number }>(
      `WITH w AS (
         SELECT to_timestamp(floor(extract(epoch FROM now()) / $2::int) * $2::int) AS ws
       )
       INSERT INTO rate_limit_buckets AS b (bucket, window_start, hits, prev_hits, updated_at)
       SELECT $1, w.ws, 1, 0, now() FROM w
       ON CONFLICT (bucket) DO UPDATE SET
         prev_hits = CASE
                       WHEN b.window_start = EXCLUDED.window_start THEN b.prev_hits
                       WHEN b.window_start = EXCLUDED.window_start - make_interval(secs => $2::int) THEN b.hits
                       ELSE 0
                     END,
         hits = CASE WHEN b.window_start = EXCLUDED.window_start THEN b.hits + 1 ELSE 1 END,
         window_start = EXCLUDED.window_start,
         updated_at = now()
       RETURNING hits, prev_hits, extract(epoch FROM (now() - window_start))::float8 AS elapsed`,
      [bucket, rule.windowSeconds]
    );
    console.log(`[API CALL] ${new Date().toISOString()} [RATE LIMIT] ${key} bucket upsert rows=${row ? 1 : 0}`);
    if (!row) throw new Error("rate-limit upsert returned no row");

    const elapsed = Math.min(Math.max(Number(row.elapsed), 0), rule.windowSeconds);
    const overlap = 1 - elapsed / rule.windowSeconds;
    const estimate = Number(row.prev_hits) * overlap + Number(row.hits);
    const allowed = estimate <= rule.limit;
    const retryAfterSeconds = Math.max(1, Math.ceil(rule.windowSeconds - elapsed));

    if (!allowed) {
      console.warn(
        `[RATE LIMIT] ${new Date().toISOString()} ${key} BLOCKED id=${identifier} (${rule.limit}/${rule.windowSeconds}s, est=${estimate.toFixed(1)}, retry in ${retryAfterSeconds}s)`
      );
    }
    return { allowed, retryAfterSeconds, degraded: false };
  } catch (err) {
    // Store unreachable. The rule already decided what this means for its
    // surface; we just say so loudly, every time.
    const allowed = rule.onBackendError === "allow";
    console.error(
      `[RATE LIMIT] ${new Date().toISOString()} ${key} BACKEND ERROR — applying onBackendError='${rule.onBackendError}' (request ${allowed ? "ALLOWED" : "DENIED"}): ${String(err)}`
    );
    return { allowed, retryAfterSeconds: rule.windowSeconds, degraded: true };
  }
}

/**
 * Standard 429. Generic message — a client never learns which limiter it hit or
 * how much budget is left, only that it should back off.
 */
export function rateLimitResponse(verdict: RateLimitVerdict): NextResponse {
  return NextResponse.json(
    { error: "Too many requests. Please try again shortly." },
    { status: 429, headers: { "Retry-After": String(verdict.retryAfterSeconds) } }
  );
}

/**
 * Guard for an AUTHENTICATED surface: rate limit by workspace-scoped principal
 * and return a ready 429, or null to proceed.
 *
 * A person is bucketed by their email. A device (appliance) token is often ONE
 * token shared by a whole IGEL fleet, so it's bucketed per token AND per box
 * (client IP) — otherwise a lobby signing in at shift start would share one
 * bucket and lock itself out. A device request with no client IP falls into the
 * token-wide bucket: the STRICTER one, so a missing header never buys headroom.
 */
export async function guardPrincipal(
  key: RateLimitKey,
  req: Request,
  caller: { workspace: string; principal: string; isDevice: boolean }
): Promise<NextResponse | null> {
  let identifier = `${caller.workspace}:${caller.principal.toLowerCase()}`;
  if (caller.isDevice) {
    const ip = clientIp(req);
    if (ip) {
      identifier += `:${ip}`;
    } else {
      console.error(
        `[RATE LIMIT] ${new Date().toISOString()} ${key} — device ${caller.principal} sent no client IP; using its token-wide bucket (check the reverse proxy sets X-Forwarded-For)`
      );
    }
  }
  const verdict = await checkRateLimit(key, identifier);
  return verdict.allowed ? null : rateLimitResponse(verdict);
}

/**
 * Guard for a PUBLIC surface: rate limit by client IP and return a ready 429, or
 * null to proceed.
 *
 * A caller with no resolvable IP is DENIED on a deny-policy rule — on a public
 * endpoint, "I can't tell who you are" must not be the cheapest way to bypass the
 * limiter. On an allow-policy rule it proceeds, matching that rule's intent.
 */
export async function guardPublicRoute(
  key: RateLimitKey,
  req: Request
): Promise<NextResponse | null> {
  const ip = clientIp(req);
  if (!ip) {
    const rule = RATE_LIMITS[key];
    console.error(
      `[RATE LIMIT] ${new Date().toISOString()} ${key} — no client IP on request; onBackendError='${rule.onBackendError}'`
    );
    if (rule.onBackendError === "deny") {
      return rateLimitResponse({
        allowed: false,
        retryAfterSeconds: rule.windowSeconds,
        degraded: true,
      });
    }
    return null;
  }
  const verdict = await checkRateLimit(key, ip);
  return verdict.allowed ? null : rateLimitResponse(verdict);
}
