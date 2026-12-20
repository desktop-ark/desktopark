import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity } from "@/app/api/auth/dostuff";
import { generateTotpSecret, generateQrDataUrl } from "@/lib/mfa";
import { encryptSecret } from "@/lib/mfa-crypto";
import { systemExecute, systemQueryOne } from "@/lib/db";

/**
 * POST /api/auth/mfa/setup
 *
 * Generates a new TOTP secret + QR code for enrollment.
 * Stores the encrypted secret in user_mfa (totp_enabled=false until verified).
 * Returns { qrDataUrl, manualKey }.
 */
export async function POST(req: Request) {
  const session = await auth({ skipMfaGate: true });
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const email = session!.user!.email!.toLowerCase();

  try {
    // Check if already enrolled
    const existing = await systemQueryOne<{ totp_enabled: boolean }>(
      `SELECT totp_enabled FROM user_mfa WHERE user_email = $1 LIMIT 1`,
      [email]
    );
    if (existing?.totp_enabled) {
      return NextResponse.json(
        { error: "MFA is already enabled. Disable it first to re-enroll." },
        { status: 409 }
      );
    }

    const { secret, otpauthUri } = generateTotpSecret(email);
    const secretEnc = encryptSecret(secret);
    const qrDataUrl = await generateQrDataUrl(otpauthUri);

    // Upsert pending enrollment (totp_enabled stays false until verify-setup)
    await systemExecute(
      `INSERT INTO user_mfa (user_email, totp_secret_enc)
       VALUES ($1, $2)
       ON CONFLICT (user_email)
       DO UPDATE SET totp_secret_enc = $2, totp_enabled = false,
                     recovery_codes = '[]'::jsonb, last_totp_step = 0,
                     challenge_passed_at = NULL, challenge_sid = NULL, updated_at = now()`,
      [email, secretEnc]
    );

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(dbIdentifier, workspace, email, "mfa_setup_started", "mfa", null, null,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    console.log(`[API CALL] ${new Date().toISOString()} MFA setup initiated for ${email}`);

    return NextResponse.json({
      qrDataUrl,
      manualKey: secret,
    });
  } catch (error) {
    console.error(`[API CALL] Error in MFA setup: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
