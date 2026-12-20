// ============================================================================
// Machine key limits — per-workspace credentials for on-prem agents and relays
// (see lib/machine-keys.ts). Centralized so they can be reviewed in one place.
// ============================================================================

export const MACHINE_KEY_LIMITS = {
  /** Random bytes in a key's secret part (base64url-encoded → ~43 chars). */
  SECRET_BYTES: 32,
  /**
   * Ceiling on live (non-revoked) keys per workspace, agent + relay combined.
   * Keys never expire, so nothing prunes them; this bounds the table against a
   * scripted mint loop. Normal use is one per cluster + one per relay, plus a
   * spare during a rotation. Hitting it is a loud 429, never a silent revoke.
   */
  MAX_ACTIVE_PER_WORKSPACE: 50,
  /** Label (admin-visible name) length bounds. */
  LABEL_MIN_LENGTH: 2,
  LABEL_MAX_LENGTH: 255,
  /**
   * last_used_at is only rewritten when older than this. Agents check in every few
   * seconds; stamping every request would be a write per heartbeat for a column
   * that only answers "is this key still in use?".
   */
  LAST_USED_WRITE_INTERVAL_SECONDS: 300,
  /** Max rows returned by the admin list (bounded by MAX_ACTIVE_PER_WORKSPACE anyway). */
  LIST_MAX_ROWS: 100,
} as const;
