import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, validateTotpCode } from "@/app/api/auth/dostuff";
import { verifyTotpStep, generateRecoveryCodes, hashRecoveryCode } from "@/lib/mfa";
import { decryptSecret } from "@/lib/mfa-crypto";
import { systemExecuteCounted, systemQueryOne } from "@/lib/db";
import { challengeSidOf } from "@/lib/mfa-attempts";

/**
 * POST /api/auth/mfa/verify-setup
 *
 * Verifies the first TOTP code during enrollment, enables MFA, returns recovery codes.
 * Body: { code: string }
 * Returns: { recoveryCodes: string[] }
 */
export async function POST(req: Request) {
  const session = await auth({ skipMfaGate: true });
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const email = session!.user!.email!.toLowerCase();

  let body: { code?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const codeCheck = validateTotpCode(body.code ?? "");
  if (!codeCheck.valid) {
    return NextResponse.json({ error: codeCheck.error }, { status: 400 });
  }

  // Bound to THIS session — see /api/auth/mfa/verify.
  const sid = challengeSidOf(session);
  if (!sid) {
    console.error(`[API CALL] MFA verify-setup: session for ${email} has no challenge id`);
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  try {
    const row = await systemQueryOne<{
      totp_secret_enc: string;
      totp_enabled: boolean;
    }>(
      `SELECT totp_secret_enc, totp_enabled FROM user_mfa WHERE user_email = $1 LIMIT 1`,
      [email]
    );

    if (!row) {
      return NextResponse.json(
        { error: "No MFA setup in progress. Start setup first." },
        { status: 400 }
      );
    }
    if (row.totp_enabled) {
      return NextResponse.json(
        { error: "MFA is already enabled." },
        { status: 409 }
      );
    }

    const secret = decryptSecret(row.totp_secret_enc);
    const step = verifyTotpStep(secret, body.code!);
    if (step === null) {
      return NextResponse.json({ error: "Invalid verification code" }, { status: 400 });
    }

    // Generate recovery codes
    const plainCodes = generateRecoveryCodes();
    const hashedCodes = plainCodes.map((c) => ({
      hash: hashRecoveryCode(c),
      used: false,
    }));

    // Enable MFA + record the consumed step + set the challenge marker so the
    // setup page's session update() grants mfaVerified for this session.
    // Conditional on still being pending, so two parallel confirms can't both
    // enable (and hand out two different sets of recovery codes).
    const enabled = await systemExecuteCounted(
      `UPDATE user_mfa
       SET totp_enabled = true, recovery_codes = $2::jsonb, enabled_at = now(),
           last_totp_step = $3, challenge_passed_at = now(), challenge_sid = $4::uuid,
           attempt_count = 0, attempts_reset_at = now(), updated_at = now()
       WHERE user_email = $1 AND totp_enabled = false
       RETURNING user_email`,
      [email, JSON.stringify(hashedCodes), step, sid]
    );
    if (enabled === 0) {
      return NextResponse.json({ error: "MFA is already enabled." }, { status: 409 });
    }

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(dbIdentifier, workspace, email, "mfa_enabled", "mfa", null, null,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    console.log(`[API CALL] ${new Date().toISOString()} MFA enabled for ${email}`);

    return NextResponse.json({ recoveryCodes: plainCodes });
  } catch (error) {
    console.error(`[API CALL] Error in MFA verify-setup: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
