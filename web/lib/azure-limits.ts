/**
 * Azure AVD-specific limits — single source of truth.
 *
 * All limits live as configurable variables in one file so they
 * can be reviewed and tuned without grepping the whole codebase.
 *
 * IMPORTANT — these are SANITY CEILINGS, not page sizes. Inventory lists are
 * ground truth: we never silently truncate them. If a real environment exceeds
 * a ceiling the provider THROWS (and logs) rather than returning a short list
 * that looks complete. Raise the ceiling; don't let it trim reality.
 */

export const AZURE_LIMITS = {
  /**
   * Sanity ceiling on host pools per resource group. Exceeding it throws.
   * A large enterprise RG rarely passes ~100 pools; 1000 is far above any real
   * environment while still bounding a runaway/looping response.
   */
  MAX_HOST_POOLS: 1000,

  /**
   * Sanity ceiling on session hosts returned for a single host pool.
   * AVD's own supported max is ~10k hosts per pool; this sits above any pool we
   * would realistically manage. Exceeding it throws.
   */
  MAX_SESSION_HOSTS_PER_POOL: 10_000,

  /** Sanity ceiling on user sessions collected across all pools. Exceeding it throws. */
  MAX_USER_SESSIONS: 20_000,

  /** Sanity ceiling on Compute Gallery images collected across all galleries. */
  MAX_GALLERY_IMAGES: 2000,

  /** Sanity ceiling on published RemoteApp applications collected across app groups. */
  MAX_APPS: 5000,

  /**
   * Page ceiling when following ARM nextLink pagination during connect-flow
   * discovery (subscriptions, resource groups). ARM pages these at ~1000 items,
   * so 20 pages is far beyond any real tenant while still bounding a redirect
   * loop or a malformed nextLink. Exceeding it throws.
   */
  MAX_DISCOVERY_PAGES: 20,

  /**
   * Max concurrent ARM requests when fanning out per host pool / per gallery.
   * ARM throttles per-subscription (roughly 12k reads/hr), so this bounds burst
   * rate as well as socket use. Keep it modest — the fan-out is the hot path.
   */
  ARM_FANOUT_CONCURRENCY: 8,

  // -------------------------------------------------------------------------
  // Host pool creation defaults
  // -------------------------------------------------------------------------

  /** Default max concurrent sessions per session host for a new Pooled host pool. */
  DEFAULT_POOLED_MAX_SESSION_LIMIT: 10,

  /** A Personal host pool is 1:1 by definition — one session per host. */
  PERSONAL_MAX_SESSION_LIMIT: 1,

  /**
   * Lifetime of the host-pool registration token minted at create time.
   * Azure permits 1 hour – 30 days. Session hosts must register inside this
   * window; shorter is safer because the token is a join secret for the pool.
   */
  REGISTRATION_TOKEN_TTL_HOURS: 24,
} as const;

/** Host pool types we allow to be created through our API. */
export const ALLOWED_HOST_POOL_TYPES = ["Pooled", "Personal"] as const;
export type AllowedHostPoolType = (typeof ALLOWED_HOST_POOL_TYPES)[number];

/**
 * Personal host pools require an assignment type; Azure rejects the create
 * otherwise. "Automatic" assigns the first user to connect — the AVD default
 * and the behaviour our broker's personal-desktop model already assumes.
 */
export const DEFAULT_PERSONAL_ASSIGNMENT_TYPE = "Automatic" as const;
