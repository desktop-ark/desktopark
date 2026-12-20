// ============================================================================
// Session limits — centralized configurable limits for sessions feature
// ============================================================================

export const SESSION_LIMITS = {
  /** Max sessions returned per API request */
  MAX_SESSIONS_PER_REQUEST: 500,
  /** Max length for session filter text input */
  MAX_SESSION_FILTER_LENGTH: 255,
  /** Auto-refresh interval for sessions page (30s) */
  SESSION_REFRESH_INTERVAL_MS: 30_000,
} as const;
