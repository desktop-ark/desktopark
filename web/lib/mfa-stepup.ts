// ============================================================================
// MFA step-up — re-prove TOTP possession for a single high-value action.
//
// Distinct from /api/auth/mfa/verify, which is the LOGIN challenge: that route
// also stamps `challenge_passed_at`, the single-use marker the NextAuth JWT
// callback consumes to grant `mfaVerified` on the session. A step-up must NOT
// stamp it — proving MFA to issue a device token should never also satisfy a
// pending sign-in challenge for that account.
//
// Shares the anti-replay counter (`last_totp_step`) and the attempt rate limit
// with login on purpose: one budget per account, so a step-up form can't be
// used to brute-force codes around the login limiter.
//
// Server-side only — NEVER import from a client component.
// ============================================================================

import { verifyTotpStep } from "@/lib/mfa";
import { decryptSecret } from "@/lib/mfa-crypto";
import { reserveMfaAttempt, acceptTotpStep } from "@/lib/mfa-attempts";
import { validateTotpCode } from "@/lib/validation";

export interface StepUpResult {
  ok: boolean;
  /** HTTP status the caller should return when ok is false. */
  status: number;
  /**
   * Client-safe message. Deliberately vague about WHICH check failed, except
   * for "not enrolled" — that one is actionable and reveals nothing, since the
   * caller is already an authenticated admin asking about their own account.
   */
  error: string;
}

const OK: StepUpResult = { ok: true, status: 200, error: "" };

/**
 * Require a fresh TOTP code from `email` before allowing a sensitive action.
 *
 * No bypass: an admin with MFA not enrolled gets a hard error telling them to
 * enrol, rather than the action silently proceeding unprotected.
 */
export async function requireTotpStepUp(
  email: string,
  code: string,
  action: string
): Promise<StepUpResult> {
  const normalized = email.toLowerCase();

  const codeCheck = validateTotpCode(code ?? "");
  if (!codeCheck.valid) {
    return { ok: false, status: 400, error: codeCheck.error ?? "Invalid code" };
  }

  // Spend the attempt BEFORE checking the code (see lib/mfa-attempts.ts).
  const attempt = await reserveMfaAttempt(normalized);

  if (attempt.kind === "not_enabled") {
    console.error(
      `[API CALL] MFA step-up refused for ${normalized} (${action}): MFA not enabled on this account`
    );
    return {
      ok: false,
      status: 403,
      error: "Turn on two-factor authentication for your account before doing this.",
    };
  }

  if (attempt.kind === "limited") {
    console.error(`[API CALL] MFA step-up rate limit hit for ${normalized} (${action})`);
    return { ok: false, status: 429, error: "Too many attempts. Please try again later." };
  }

  const secret = decryptSecret(attempt.secretEnc);
  const step = verifyTotpStep(secret, code);
  // Valid AND newer than the last accepted step — blocks replaying a code that
  // is still inside its ±window. Burning the step is conditional too, so a
  // parallel replay loses. challengeSid null: the login marker is untouched
  // (see header).
  const valid =
    step !== null && step > attempt.lastStep && (await acceptTotpStep(normalized, step, null));

  if (!valid) {
    console.error(`[API CALL] MFA step-up FAILED for ${normalized} (${action})`);
    return { ok: false, status: 400, error: "Invalid verification code" };
  }

  console.log(
    `[API CALL] ${new Date().toISOString()} MFA step-up PASSED for ${normalized} (${action})`
  );
  return OK;
}
