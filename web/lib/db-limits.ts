// ============================================================================
// Database limits — centralized configurable limits for the Postgres layer
// (lib/db.ts). Sized for serverless: many short-lived instances, each holding
// a few connections, so keep per-instance pools small.
// ============================================================================

export const DB_LIMITS = {
  /** Max connections per database pool, per server instance */
  POOL_MAX_CONNECTIONS: 5,
  /** Max connections for the NextAuth adapter pool (system DB) */
  AUTH_POOL_MAX_CONNECTIONS: 3,
  /** Close a connection after it sits idle this long */
  POOL_IDLE_TIMEOUT_MS: 10_000,
  /** Give up acquiring a connection after this long */
  CONNECT_TIMEOUT_MS: 10_000,
  /** Server-side statement_timeout for every query */
  STATEMENT_TIMEOUT_MS: 30_000,
  /** Max distinct databases with a live pool per instance (LRU-evicted past this) */
  MAX_DATABASE_POOLS: 16,
  /** Chars of SQL echoed into [API CALL] logs */
  LOG_SQL_PREVIEW_CHARS: 120,
} as const;
