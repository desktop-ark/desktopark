import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, validateTotpCode } from "@/app/api/auth/dostuff";
import { verifyTotpStep } from "@/lib/mfa";
import { decryptSecret } from "@/lib/mfa-crypto";
import { systemExecuteCounted, systemQueryOne } from "@/lib/db";
import { reserveMfaAttempt, acceptTotpStep } from "@/lib/mfa-attempts";

/**
 * POST /api/auth/mfa/disable
 *
 * Disables MFA for the current user. Requires a valid TOTP code for confirmation.
 * Body: { code: string }
 */
export async function POST(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const email = session!.user!.email!.toLowerCase();

  // MFA is per user, so if ANY workspace this user belongs to requires it, it
  // can't be switched off. Read live from the DB: the session's mfaRequired
  // claim can be up to 5 minutes stale (an admin may have just turned it on).
  try {
    const policy = await systemQueryOne<{ required: boolean }>(
      `SELECT COALESCE(bool_or(w.settings->'mfaRequired' = 'true'::jsonb), false) AS required
         FROM workspace_members wm
         JOIN workspaces w ON w.id = wm.workspace_id
        WHERE wm.user_email = $1 AND wm.status = 'active'`,
      [email]
    );
    console.log(`[API CALL] ${new Date().toISOString()} MFA disable: workspace policy rows=${policy ? 1 : 0}`);
    if (policy?.required === true || String(policy?.required) === "true") {
      return NextResponse.json(
        { error: "Your workspace requires two-factor authentication." },
        { status: 403 }
      );
    }
  } catch (error) {
    console.error(`[API CALL] MFA disable: policy check failed: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }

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

  try {
    // Same attempt budget + replay guard as login: without them this route was
    // an unlimited code oracle for anyone holding a session.
    const attempt = await reserveMfaAttempt(email);
    if (attempt.kind === "not_enabled") {
      return NextResponse.json({ error: "MFA is not enabled" }, { status: 400 });
    }
    if (attempt.kind === "limited") {
      console.error(`[API CALL] MFA disable rate limit exceeded for ${email}`);
      return NextResponse.json(
        { error: "Too many attempts. Please try again later." },
        { status: 429 }
      );
    }

    const secret = decryptSecret(attempt.secretEnc);
    const step = verifyTotpStep(secret, body.code!);
    const valid =
      step !== null && step > attempt.lastStep && (await acceptTotpStep(email, step, null));
    if (!valid) {
      return NextResponse.json({ error: "Invalid verification code" }, { status: 400 });
    }

    // Soft disable: the row stays (secret + recovery codes) for audit/recovery.
    // Every check keys off totp_enabled, and /setup overwrites the secret on
    // re-enrolment.
    const disabled = await systemExecuteCounted(
      `UPDATE user_mfa
          SET totp_enabled = false, challenge_passed_at = NULL, challenge_sid = NULL, updated_at = now()
        WHERE user_email = $1 AND totp_enabled = true
        RETURNING user_email`,
      [email]
    );
    console.log(`[API CALL] ${new Date().toISOString()} MFA disable rows=${disabled}`);

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(dbIdentifier, workspace, email, "mfa_disabled", "mfa", null, null,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    console.log(`[API CALL] ${new Date().toISOString()} MFA disabled for ${email}`);

    return NextResponse.json({ disabled: true });
  } catch (error) {
    console.error(`[API CALL] Error in MFA disable: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
