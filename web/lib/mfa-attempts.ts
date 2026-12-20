// ============================================================================
// MFA attempt budget + code acceptance — shared by login verify, recovery,
// step-up and disable, so every place that checks a code spends from ONE
// per-account budget and none of them can be raced.
//
// Spend FIRST, check SECOND. The old pattern (read attempt_count, verify the
// code, then increment) let N parallel requests all read the same count and
// all get a guess in. Here one UPDATE ... RETURNING takes the row lock, bumps
// the counter and hands back the secret in the same statement, so concurrent
// guesses queue on the lock and each one is counted.
//
// Server-side only — NEVER import from a client component.
// ============================================================================

import { systemQueryOne } from "@/lib/db";
import { MFA_LIMITS } from "@/lib/mfa-limits";

export type MfaAttempt =
  | { kind: "not_enabled" }
  | { kind: "limited" }
  | {
      kind: "ok";
      secretEnc: string;
      lastStep: number;
      recoveryCodes: unknown;
    };

/**
 * Spend one attempt from `email`'s budget and return what's needed to check
 * the code. `limited` means the budget is gone for this window: the caller
 * must refuse WITHOUT checking the code.
 */
export async function reserveMfaAttempt(email: string): Promise<MfaAttempt> {
  const row = await systemQueryOne<{
    totp_secret_enc: string;
    last_totp_step: string;
    recovery_codes: unknown;
    attempt_count: number;
  }>(
    `UPDATE user_mfa
        SET attempt_count = CASE WHEN attempts_reset_at < now() - ($2::bigint * interval '1 millisecond')
                                 THEN 1 ELSE attempt_count + 1 END,
            attempts_reset_at = CASE WHEN attempts_reset_at < now() - ($2::bigint * interval '1 millisecond')
                                     THEN now() ELSE attempts_reset_at END,
            updated_at = now()
      WHERE user_email = $1 AND totp_enabled = TRUE
      RETURNING totp_secret_enc, last_totp_step, recovery_codes, attempt_count`,
    [email, MFA_LIMITS.ATTEMPT_WINDOW_MS]
  );
  console.log(`[API CALL] ${new Date().toISOString()} [MFA] attempt reserved rows=${row ? 1 : 0}`);

  if (!row) return { kind: "not_enabled" };
  if (Number(row.attempt_count) > MFA_LIMITS.MAX_VERIFY_ATTEMPTS_PER_HOUR) {
    return { kind: "limited" };
  }
  return {
    kind: "ok",
    secretEnc: row.totp_secret_enc,
    lastStep: Number(row.last_totp_step ?? 0),
    recoveryCodes: row.recovery_codes,
  };
}

/**
 * Accept a verified TOTP step: burn it, refill the budget and, when
 * `challengeSid` is given, stamp the login challenge marker for THAT session.
 *
 * Conditional on the step still being newer than the last accepted one, so two
 * requests racing with the same code can't both win. Returns false when this
 * request lost that race — treat it exactly like an invalid code.
 */
export async function acceptTotpStep(
  email: string,
  step: number,
  challengeSid: string | null
): Promise<boolean> {
  const row = await systemQueryOne<{ user_email: string }>(
    `UPDATE user_mfa
        SET attempt_count = 0, attempts_reset_at = now(), last_totp_step = $2,
            challenge_passed_at = CASE WHEN $3::uuid IS NULL THEN challenge_passed_at ELSE now() END,
            challenge_sid       = CASE WHEN $3::uuid IS NULL THEN challenge_sid ELSE $3::uuid END,
            updated_at = now()
      WHERE user_email = $1 AND last_totp_step < $2
      RETURNING user_email`,
    [email, step, challengeSid]
  );
  console.log(`[API CALL] ${new Date().toISOString()} [MFA] step accepted rows=${row ? 1 : 0}`);
  return row !== null;
}

/**
 * Burn recovery code `index` and stamp the login challenge for `challengeSid`.
 * Conditional on that code still being unused, so the same code can't be spent
 * twice by parallel requests. Returns the number of codes left, or null when
 * this request lost the race.
 */
export async function acceptRecoveryCode(
  email: string,
  index: number,
  challengeSid: string
): Promise<number | null> {
  const row = await systemQueryOne<{ remaining: string }>(
    `UPDATE user_mfa
        SET recovery_codes = jsonb_set(recovery_codes, ARRAY[($2::int)::text, 'used'], 'true'::jsonb),
            attempt_count = 0, attempts_reset_at = now(),
            challenge_passed_at = now(), challenge_sid = $3::uuid, updated_at = now()
      WHERE user_email = $1 AND (recovery_codes -> $2::int ->> 'used') = 'false'
      RETURNING (SELECT count(*) FROM jsonb_array_elements(recovery_codes) c
                  WHERE c ->> 'used' = 'false')::text AS remaining`,
    [email, index, challengeSid]
  );
  console.log(`[API CALL] ${new Date().toISOString()} [MFA] recovery code accepted rows=${row ? 1 : 0}`);
  return row ? Number(row.remaining) : null;
}

/** The per-session id the login challenge marker is bound to, or null. */
export function challengeSidOf(session: unknown): string | null {
  const sid = (session as { mfaSid?: unknown } | null)?.mfaSid;
  return typeof sid === "string" && sid.length > 0 ? sid : null;
}
