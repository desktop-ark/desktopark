// ============================================================================
// Desktop token limits — centralized configurable limits for native client auth
// ============================================================================

export const DESKTOP_TOKEN_LIMITS = {
  /** How long a freshly minted USER desktop token is valid (days) */
  EXPIRY_DAYS: 30,
  /** Maximum number of active (non-expired, non-revoked) tokens per user */
  MAX_ACTIVE_PER_USER: 10,
  /** Plaintext token byte length (will be hex-encoded → 2x chars) */
  TOKEN_BYTES: 32,
  /** Max length of optional device label */
  DEVICE_LABEL_MAX_LENGTH: 255,

  // --- Appliance (IGEL / thin-client) device tokens --------------------------
  /**
   * Ceiling on live device TOKENS per workspace — not on devices. One token is
   * shared by a whole fleet (it is pushed as a single UMS profile value), so a
   * workspace normally has a handful: one per fleet, plus one spare during a
   * rotation. Device tokens never expire, so nothing prunes them; this is the
   * only bound on the table and exists to stop a scripted mint loop.
   */
  MAX_ACTIVE_DEVICE_TOKENS_PER_WORKSPACE: 50,
  /** Min length of the MANDATORY token label (device tokens are named, not anonymous) */
  DEVICE_LABEL_MIN_LENGTH: 2,
  /**
   * Require a fresh TOTP code to mint or revoke a device token, on top of the
   * admin session.
   *
   * ON: a self-hosted instance may sign in with local username/password (no
   * IdP MFA at all), and even with Entra this re-proves possession AT THE
   * MOMENT of the action. Sign-in MFA doesn't — an already authenticated
   * session (borrowed laptop, stolen cookie) could otherwise mint a
   * never-expiring fleet credential without touching a second factor. Admins
   * minting or revoking device tokens therefore need TOTP enrolled.
   *
   * One flag, both sides: the server enforcement and the UI code field read it.
   */
  // `as boolean` (not a literal) so flipping this to true is the ONLY edit needed —
  // otherwise the `as const` below pins it to the literal `false` and every guard
  // reading it narrows to dead code.
  REQUIRE_MFA_STEP_UP: true as boolean,

  // --- Native (mobile) auth codes — PKCE handoff, see lib/desktop-auth-codes.ts -
  /**
   * Lifetime of a one-time auth code. Deliberately tiny: the code travels through
   * an OS URL-scheme handoff we do not control, and the app exchanges it the
   * instant it receives it. Seconds, not minutes — anything longer is just a
   * wider window for a code that leaked in transit.
   */
  AUTH_CODE_TTL_SECONDS: 60,
  /** Plaintext auth-code byte length (hex-encoded → 2x chars). Same strength as a token. */
  AUTH_CODE_BYTES: 32,
  /**
   * Bound on live (unconsumed, unexpired) codes per user. A code is worthless
   * without the verifier, so this is not a credential cap — it stops a scripted
   * loop from filling the table. Hitting it is a loud 429, never a silent revoke.
   */
  MAX_LIVE_AUTH_CODES_PER_USER: 5,
  /** Min/max length of the PKCE code_verifier, per RFC 7636 §4.1. */
  PKCE_VERIFIER_MIN_LENGTH: 43,
  PKCE_VERIFIER_MAX_LENGTH: 128,
} as const;
