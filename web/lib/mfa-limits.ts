// ============================================================================
// MFA configurable limits — centralized in one place
// ============================================================================

export const MFA_LIMITS = {
  /** Number of recovery codes generated on enrollment */
  RECOVERY_CODE_COUNT: 10,
  /** TOTP time-step window tolerance (±1 = previous + next 30s interval) */
  TOTP_WINDOW: 1,
  /** Max failed TOTP/recovery attempts before lockout (resets hourly) */
  MAX_VERIFY_ATTEMPTS_PER_HOUR: 10,
  /** Rate-limit window in milliseconds (1 hour) */
  ATTEMPT_WINDOW_MS: 60 * 60 * 1000,
  /** How long a server-side challenge marker stays valid for the JWT to consume (ms) */
  CHALLENGE_TTL_MS: 2 * 60 * 1000,
  /**
   * Pool-user MFA (appliance/IGEL leasing): how long a passed TOTP challenge
   * authorizes follow-up token mints (rdp-info). The client mints immediately
   * after leasing, so this only needs to cover that gap plus quick retries.
   */
  POOL_MFA_MINT_WINDOW_MS: 5 * 60 * 1000,
  /**
   * Max pool-MFA enrollment rows returned to the admin Access tab in one query.
   * Bounds the status lookup the same way VDI_MAX_ACCESS_ROWS bounds entitlements.
   */
  POOL_MFA_MAX_LIST_ROWS: 5000,
} as const;
