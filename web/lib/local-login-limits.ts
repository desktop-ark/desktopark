// ============================================================================
// Local username/password login limits — tune HERE, never inline.
//
// Local login is for INTERNAL ADMIN use on a private network. Never expose an
// instance with AUTH_LOCAL_LOGIN_ENABLED=true to the public internet.
//
// The scrypt values are mirrored in scripts/local-account.mjs (it can't import
// TypeScript). Change both together, or existing hashes stop verifying.
// ============================================================================

export const LOCAL_LOGIN_LIMITS = {
  /** Usernames: lowercase letters, digits, dot, dash, underscore. */
  usernameMinLength: 3,
  usernameMaxLength: 64,
  /** Longest password we will even hash on login — stops scrypt-DoS payloads. */
  passwordMaxLength: 256,
  /** Enforced when an account is created or reset (scripts/local-account.mjs). */
  passwordMinLength: 14,

  // ── brute-force throttle ───────────────────────────────────────────────────
  // Counted in Postgres (auth_attempts), so on-prem installs need no cloud
  // service. Failed attempts only; a successful sign-in doesn't count.
  /** Max failed attempts from one IP per window (flood guard). */
  maxFailedAttemptsPerIp: 10,
  ipWindowSeconds: 300,
  /** Max failed attempts against one username, from any IP, per window (lockout). */
  maxFailedAttemptsPerAccount: 5,
  accountWindowSeconds: 900,

  // ── scrypt cost (Node crypto) ──────────────────────────────────────────────
  scryptN: 16384,
  scryptR: 8,
  scryptP: 1,
  scryptKeyLength: 64,
  scryptSaltBytes: 16,
} as const;
