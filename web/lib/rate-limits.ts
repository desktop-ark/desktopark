// ============================================================================
// Rate-limit configuration — centralized in one place.
//
// One entry per protected surface. Nothing here executes; the enforcement lives
// in lib/rate-limit.ts. Tune the numbers HERE, never inline at a call site.
//
// Counted in Postgres (rate_limit_buckets in the system DB) — no cloud service
// needed, so on-prem installs enforce exactly what hosted ones do.
//
// `onBackendError` is the deliberate availability-vs-security trade for each
// surface, made explicitly rather than defaulted:
//   "deny"  — if the count can't be written we refuse the request. Correct where
//             the route is an abuse/enumeration target and a brief outage is
//             preferable to an unmetered window.
//   "allow" — if the count can't be written we serve the request and log loudly.
//             Correct where blocking would take the FLEET down (the on-prem
//             agent, an in-progress desktop session) for a limiter that is
//             flood protection, not an authz control.
//
// Windows are seconds. Limits are per (surface, identifier) pair — the
// identifier is the workspace-scoped principal or the client IP, never a token.
// ============================================================================

export interface RateLimitRule {
  /** Max requests allowed inside `windowSeconds` for one identifier. */
  limit: number;
  /** Sliding-window length, in seconds. */
  windowSeconds: number;
  /** What to do when the rate-limit store itself errors. See note above. */
  onBackendError: "deny" | "allow";
  /** Human note — why this number. Shown in no response, documentation only. */
  note: string;
}

export const RATE_LIMITS = {
  /**
   * GET /api/pools/mine — takes an arbitrary Windows username and returns that
   * account's entitled pools. The tightest limit we have: a device token sitting
   * in a lobby can otherwise walk the whole username space.
   */
  poolsMine: {
    limit: 20,
    windowSeconds: 60,
    onBackendError: "deny",
    note: "Enumeration oracle — a real launcher fetches once per sign-in, twice on a retry.",
  },

  /** GET /api/relays — read-only switcher metadata, refetched on workspace switch. */
  relaysList: {
    limit: 60,
    windowSeconds: 60,
    onBackendError: "allow",
    note: "Low-value read; blocking it would break the relay dropdown for no security gain.",
  },

  /**
   * POST /api/pools/[id]/lease — spends real capacity and carries the pool TOTP
   * challenge. The TOTP counter itself is DB-backed (MFA_LIMITS), so this is the
   * outer flood guard in front of it.
   */
  poolLease: {
    limit: 12,
    windowSeconds: 60,
    onBackendError: "deny",
    note: "Capacity-spending write in front of the TOTP gate.",
  },

  /** DELETE /api/pools/[id]/lease — release. Cheap, but it can kick a session. */
  poolRelease: {
    limit: 30,
    windowSeconds: 60,
    onBackendError: "deny",
    note: "Release targets someone else's holder record; keep it bounded.",
  },

  /**
   * POST /api/tunnel/connect and POST /api/desktops/[id]/rdp-info — every call
   * mints a signed, short-lived relay token. Bounded per principal so a leaked
   * appliance token cannot farm tokens.
   */
  tunnelMint: {
    limit: 30,
    windowSeconds: 60,
    onBackendError: "deny",
    note: "Each hit mints a credential; a desktop session needs only a handful.",
  },

  /**
   * POST /api/internal/vdi/* — the shared-secret machine surface.
   *
   * DECLARED BUT NOT WIRED (see lib/internal-auth.ts). Every expensive path on
   * those routes sits behind the timing-safe secret compare, so an unauthenticated
   * caller is already turned away having cost us one string comparison — and the
   * serverless invocation is billed whether or not a limiter ran. Enforcing it
   * would buy nothing and put a DB write in front of every check-in from the
   * agent fleet, the one caller that needs to be fast.
   *
   * Wire it the day these routes do real work BEFORE the compare.
   */
  internalAgent: {
    limit: 600,
    windowSeconds: 60,
    onBackendError: "allow",
    note: "Not enforced — the secret compare already fronts all real work. See internal-auth.ts.",
  },

  /**
   * POST /api/auth/desktop-token/exchange — the ONLY route of ours that is
   * unauthenticated by design: the native app has no session and no token yet, so
   * the (code, verifier) pair it presents IS the credential.
   *
   * A real sign-in spends exactly one code, so this ceiling is far above honest
   * use. It is not what stops guessing — codes are 32 random bytes, single-use and
   * 60-second-lived — it stops the endpoint being used as a free DB-query
   * amplifier, and caps how fast a stolen batch of codes can be tried.
   *
   * FAIL OPEN, deliberately. The limiter is flood protection here, not the authz
   * control: what actually stops an attacker is the code+verifier pair, and that
   * holds whether or not the limiter can count. Denying instead would mean a limiter
   * outage silently breaks mobile sign-in for everyone — trading a real, total
   * outage for a theoretical one. Malformed input is rejected by shape validation
   * BEFORE any query runs, so an unmetered window costs a DB read only for
   * well-formed-but-wrong codes.
   */
  nativeTokenExchange: {
    limit: 10,
    windowSeconds: 600,
    onBackendError: "allow",
    note: "Unauthenticated by design (code+verifier IS the credential). One code per real sign-in.",
  },

  /**
   * Azure onboarding discovery — "can our platform identity reach this
   * subscription?" and "what resource groups are in it?".
   *
   * These run as OUR platform identity rather than the caller's, so an unbounded
   * endpoint is an oracle: a signed-in user could probe subscription IDs to learn
   * which are delegated to us, i.e. enumerate our customers. A real connect flow
   * is a handful of calls, so a tight ceiling costs honest users nothing.
   *
   * DENY on backend error: this is a probe surface, and "the limiter is down"
   * must not be the cheapest way to run one.
   */
  azureDiscovery: {
    limit: 20,
    windowSeconds: 60,
    onBackendError: "deny",
    note: "Runs as our platform identity - enumeration oracle for delegated customer subscriptions.",
  },

  // Local username/password sign-in is NOT here: its throttle counts failed
  // attempts in auth_attempts (per IP and per username), which this generic
  // per-hit limiter can't express. Limits live in lib/local-login-limits.ts.
} as const;

export type RateLimitKey = keyof typeof RATE_LIMITS;

/**
 * Max length of a stored bucket key ("<rule>:<identifier>"). Matches
 * rate_limit_buckets.bucket; longer identifiers are truncated, never rejected.
 */
export const RATE_LIMIT_IDENTIFIER_MAX_LENGTH = 500;
