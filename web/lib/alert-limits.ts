/**
 * Alert system limits — configurable in one place.
 * All limits as configurable variables in a single file.
 */

export const ALERT_LIMITS = {
  /** Max alerts returned per page (pagination) */
  MAX_ALERTS_PER_PAGE: 100,
  /** Max total alerts stored per workspace (prune oldest beyond this) */
  MAX_ALERTS_PER_WORKSPACE: 5000,
  /** Max alert rules a workspace can create */
  MAX_ALERT_RULES_PER_WORKSPACE: 50,
  /** Max desktop IDs in a rule's desktop_filter */
  MAX_DESKTOP_FILTER_SIZE: 100,
  /** Max trigger statuses in a single rule */
  MAX_TRIGGER_STATUSES: 10,
  /** Default dedup cooldown (minutes) — worker uses this if rule has no override */
  ALERT_DEDUP_COOLDOWN_MINUTES: 15,
  /** How often the bell polls for unread count (ms) */
  UNREAD_POLL_INTERVAL_MS: 180_000,
  /** Max alerts shown in the bell dropdown */
  BELL_DROPDOWN_MAX_ITEMS: 10,
  /** Max length of alert title */
  MAX_ALERT_TITLE_LENGTH: 500,
  /** Max length of alert message body */
  MAX_ALERT_MESSAGE_LENGTH: 2000,
  /** Max length of rule name */
  MAX_RULE_NAME_LENGTH: 255,
} as const;
