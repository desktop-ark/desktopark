// ============================================================================
// Pool-user TOTP MFA — the authenticator step for POOL leasing from shared
// appliances (IGEL thin clients).
//
// IDENTITY: (workspace, os_username) in the TENANT db — the same identity pool
// entitlement is keyed on (vdi_pool_members). NOT user_mfa: that table is keyed
// on the OAuth email, and on an appliance the email is the whole fleet.
//
// Self-enrollment on first lease (TOFU — decided 2026-08-04): an unenrolled but
// ENTITLED username gets an otpauth QR back from the lease route; the first
// valid code confirms the secret and grants the lease. A fleet-token holder can
// squat an entitled username's enrollment, but still cannot pass the AD
// password at the Windows sign-in — recovery is an admin reset (soft-delete the
// row, the user re-enrolls).
//
// Server-side only — NEVER import from client components.
// ============================================================================

import { query, queryOne, executeCounted } from "@/lib/db";
import {
  generateTotpSecret,
  buildOtpauthUri,
  verifyTotpStep,
  generateQrDataUrl,
} from "@/lib/mfa";
import { encryptSecret, decryptSecret } from "@/lib/mfa-crypto";
import { MFA_LIMITS } from "@/lib/mfa-limits";

export interface PoolMfaCtx {
  dbIdentifier: string;
  workspace: string;
}

export interface PoolMfaRow {
  id: string;
  totp_secret_enc: string;
  totp_enabled: boolean;
  attempt_count: number;
  attempts_reset_at: string;
  last_totp_step: string | number;
}

export type PoolTotpVerdict = "ok" | "invalid" | "locked";

/** Fetch the active MFA row for a normalized pool username, or null. */
export async function getPoolMfa(
  ctx: PoolMfaCtx,
  osUsername: string
): Promise<PoolMfaRow | null> {
  return queryOne<PoolMfaRow>(
    `SELECT id, totp_secret_enc, totp_enabled, attempt_count, attempts_reset_at, last_totp_step
       FROM vdi_pool_user_mfa
      WHERE workspace = $1 AND os_username = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [ctx.workspace, osUsername],
    ctx.dbIdentifier
  );
}

/**
 * Issue (or re-display) an enrollment for an ENTITLED username. Idempotent: a
 * pending row keeps its secret so an already-scanned QR stays valid; only a
 * user with no row at all gets a fresh secret. Caller passes the row it already
 * fetched — no re-read. Never call this for an enabled row.
 */
export async function issuePoolEnrollment(
  ctx: PoolMfaCtx,
  osUsername: string,
  pending: PoolMfaRow | null,
  issuedVia: string
): Promise<{ otpauthUri: string; qrDataUrl: string }> {
  let secret: string;
  if (pending) {
    secret = decryptSecret(pending.totp_secret_enc);
  } else {
    secret = generateTotpSecret(osUsername).secret;
    const inserted = await executeCounted(
      `INSERT INTO vdi_pool_user_mfa (workspace, os_username, totp_secret_enc, enrolled_via)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace, os_username) WHERE deleted_at IS NULL DO NOTHING
       RETURNING id`,
      [ctx.workspace, osUsername, encryptSecret(secret), issuedVia],
      ctx.dbIdentifier
    );
    if (inserted === 0) {
      // Two appliances enrolling the same user at once — use the stored secret
      // so both screens show the SAME QR.
      const row = await getPoolMfa(ctx, osUsername);
      if (!row) throw new Error("pool MFA enrollment insert/read race lost both ways");
      secret = decryptSecret(row.totp_secret_enc);
    }
  }
  const otpauthUri = buildOtpauthUri(osUsername, secret);
  return { otpauthUri, qrDataUrl: await generateQrDataUrl(otpauthUri) };
}

/**
 * Verify a TOTP code against a fetched row (pending or enabled).
 *
 * The attempt is SPENT FIRST, in one UPDATE ... RETURNING that takes the row
 * lock, and only then is the code checked. Checking the count on the row the
 * caller fetched earlier let parallel requests all see the same count and all
 * get a guess in. On success the consumed time-step is recorded atomically
 * (last_totp_step must strictly advance, so a concurrently replayed code
 * loses), the row is enabled if it was pending, and challenge_passed_at is
 * stamped for the mint routes.
 */
export async function verifyPoolTotp(
  ctx: PoolMfaCtx,
  row: PoolMfaRow,
  code: string
): Promise<PoolTotpVerdict> {
  const spent = await queryOne<{ attempt_count: number }>(
    `UPDATE vdi_pool_user_mfa
        SET attempt_count = CASE WHEN now() - attempts_reset_at > ($2::bigint * interval '1 millisecond')
                                 THEN 1 ELSE attempt_count + 1 END,
            attempts_reset_at = CASE WHEN now() - attempts_reset_at > ($2::bigint * interval '1 millisecond')
                                     THEN now() ELSE attempts_reset_at END,
            updated_at = now()
      WHERE id = $1 AND deleted_at IS NULL
      RETURNING attempt_count`,
    [row.id, MFA_LIMITS.ATTEMPT_WINDOW_MS],
    ctx.dbIdentifier
  );
  if (!spent) return "invalid"; // row reset/removed since the caller fetched it
  if (Number(spent.attempt_count) > MFA_LIMITS.MAX_VERIFY_ATTEMPTS_PER_HOUR) {
    return "locked";
  }

  const step = verifyTotpStep(decryptSecret(row.totp_secret_enc), code);
  if (step === null) return "invalid";

  const advanced = await executeCounted(
    `UPDATE vdi_pool_user_mfa
        SET last_totp_step = $2, totp_enabled = TRUE, challenge_passed_at = now(),
            attempt_count = 0, attempts_reset_at = now(), updated_at = now()
      WHERE id = $1 AND last_totp_step < $2 AND deleted_at IS NULL
      RETURNING id`,
    [row.id, step],
    ctx.dbIdentifier
  );
  // 0 = valid code whose step was already consumed (a replay). The attempt was
  // already counted above, same as a wrong code.
  return advanced > 0 ? "ok" : "invalid";
}

// ============================================================================
// Admin surface — powers the Access tab's Authenticator column.
//
// There is deliberately NO admin "enroll" here: enrollment is TOFU (the user
// scans the QR the lease hands them), so an admin cannot hold the secret on
// their behalf. Admin recovery is reset (soft delete → re-enroll) and unlock.
// ============================================================================

export interface PoolMfaStatusRow {
  osUsername: string;
  /** enrolled = confirmed by a valid code; pending = secret issued, never confirmed. */
  status: "enrolled" | "pending";
  /** True while the hourly failed-attempt lockout is still in effect. */
  locked: boolean;
  failedAttempts: number;
  enrolledAt: string;
  /** Last time this user passed a TOTP challenge; null if never. */
  lastVerifiedAt: string | null;
  enrolledVia: string | null;
}

/**
 * Every active pool-MFA enrollment in the workspace, WITHOUT the secret — this
 * feeds an admin screen, so `totp_secret_enc` must never leave the server.
 * Lockout is derived in SQL from the same window verifyPoolTotp() enforces, so
 * the badge can't disagree with the gate. One query, bounded by `limit`.
 */
export async function listPoolMfaStatus(
  ctx: PoolMfaCtx,
  limit: number
): Promise<PoolMfaStatusRow[]> {
  const rows = await query<{
    os_username: string;
    totp_enabled: boolean;
    locked: boolean;
    attempt_count: number;
    created_at: string;
    challenge_passed_at: string | null;
    enrolled_via: string | null;
  }>(
    `SELECT os_username, totp_enabled, attempt_count, created_at,
            challenge_passed_at, enrolled_via,
            (attempt_count >= $2
             AND now() - attempts_reset_at <= ($3::bigint * interval '1 millisecond')) AS locked
       FROM vdi_pool_user_mfa
      WHERE workspace = $1 AND deleted_at IS NULL
      ORDER BY os_username ASC
      LIMIT $4`,
    [
      ctx.workspace,
      MFA_LIMITS.MAX_VERIFY_ATTEMPTS_PER_HOUR,
      MFA_LIMITS.ATTEMPT_WINDOW_MS,
      limit,
    ],
    ctx.dbIdentifier
  );
  return rows.map((r) => ({
    osUsername: r.os_username,
    status: r.totp_enabled ? "enrolled" : "pending",
    locked: r.locked,
    failedAttempts: r.attempt_count,
    enrolledAt: r.created_at,
    lastVerifiedAt: r.challenge_passed_at,
    enrolledVia: r.enrolled_via,
  }));
}

/**
 * Admin MFA reset: soft-delete the enrollment so the user re-enrolls (new
 * secret) on their next lease. The partial unique index is filtered on
 * deleted_at IS NULL, so this frees the username cleanly.
 * Returns the number of rows reset (0 = nothing was enrolled).
 */
export async function resetPoolMfa(
  ctx: PoolMfaCtx,
  osUsername: string
): Promise<number> {
  return executeCounted(
    `UPDATE vdi_pool_user_mfa
        SET deleted_at = now(), updated_at = now()
      WHERE workspace = $1 AND os_username = $2 AND deleted_at IS NULL
      RETURNING id`,
    [ctx.workspace, osUsername],
    ctx.dbIdentifier
  );
}

/**
 * Clear a failed-attempt lockout WITHOUT destroying the enrollment — the light
 * recovery for someone who fat-fingered their code, so their authenticator
 * keeps working. Does not touch last_totp_step (the replay guard must hold).
 * Returns the number of rows unlocked.
 */
export async function unlockPoolMfa(
  ctx: PoolMfaCtx,
  osUsername: string
): Promise<number> {
  return executeCounted(
    `UPDATE vdi_pool_user_mfa
        SET attempt_count = 0, attempts_reset_at = now(), updated_at = now()
      WHERE workspace = $1 AND os_username = $2 AND deleted_at IS NULL
      RETURNING id`,
    [ctx.workspace, osUsername],
    ctx.dbIdentifier
  );
}

/**
 * True when this username passed the TOTP challenge within `windowMs`. The
 * token-mint route requires this for device-token callers so the fleet token
 * cannot skip the lease's MFA and mint directly.
 */
export async function hasFreshPoolChallenge(
  ctx: PoolMfaCtx,
  osUsername: string,
  windowMs: number
): Promise<boolean> {
  const cutoff = new Date(Date.now() - windowMs).toISOString();
  const row = await queryOne<{ ok: number }>(
    `SELECT 1 AS ok
       FROM vdi_pool_user_mfa
      WHERE workspace = $1 AND os_username = $2 AND totp_enabled = TRUE
        AND deleted_at IS NULL AND challenge_passed_at >= $3::timestamptz
      LIMIT 1`,
    [ctx.workspace, osUsername, cutoff],
    ctx.dbIdentifier
  );
  return !!row;
}
