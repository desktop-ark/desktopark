/**
 * Raw API Response Logging — limits + feature flag.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * !!! DEV DEBUGGING TOOL — TURN OFF IN PRODUCTION !!!
 *
 * When enabled, EVERY upstream provider API response (AWS SDK,
 * Azure ARM SDK) is dumped verbatim to the `raw_api_logs` tenant DB table.
 * Responses may contain sensitive infra data — credentials, tokens, internal
 * IPs, user lists, etc. Only use while actively debugging field-mapping
 * issues, then flip `enabled` back to false.
 *
 * The table is never auto-pruned — manually `TRUNCATE raw_api_logs;` to reset.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const RAW_API_LOG = {
  /**
   * Master switch. Set to false to disable all raw response logging.
   *
   * OFF as of the limits audit (2026-07-26). It had been left ON, so every upstream
   * provider response — credentials, tokens, internal IPs, user lists — was written
   * verbatim into a tenant table that nothing prunes. Turn it on only while actively
   * debugging a field-mapping issue, then turn it straight back off.
   */
  enabled: false,

  /** Per-row hard cap on stringified response size. Rows larger than this are
   *  still inserted but with the body replaced by a preview + `truncated=true`.
   *  Keeps pathological 50MB responses from wrecking the DB. */
  maxResponseBytes: 5 * 1024 * 1024, // 5 MB

  /** When a response is over the cap, how many chars of the head to keep as
   *  a preview inside the truncated placeholder. */
  truncatedPreviewChars: 50_000,
} as const;
