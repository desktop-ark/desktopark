import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, validateTotpCode } from "@/app/api/auth/dostuff";
import { verifyTotpStep } from "@/lib/mfa";
import { decryptSecret } from "@/lib/mfa-crypto";
import { reserveMfaAttempt, acceptTotpStep, challengeSidOf } from "@/lib/mfa-attempts";
import { logAuthAttempt } from "@/lib/auth-attempts";

/**
 * POST /api/auth/mfa/verify
 *
 * Verify a TOTP code during login (after OAuth, before granting mfaVerified).
 * Rate-limited: MAX_VERIFY_ATTEMPTS_PER_HOUR.
 * Body: { code: string }
 */
export async function POST(req: Request) {
  const session = await auth({ skipMfaGate: true });
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const email = session!.user!.email!.toLowerCase();
  const ipAddress = req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
  const userAgent = req.headers.get("user-agent") ?? null;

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

  // The marker is bound to THIS session, so a code typed in one browser can't
  // be picked up by another session of the same account.
  const sid = challengeSidOf(session);
  if (!sid) {
    console.error(`[API CALL] MFA verify: session for ${email} has no challenge id`);
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  try {
    const attempt = await reserveMfaAttempt(email);
    if (attempt.kind === "not_enabled") {
      return NextResponse.json({ error: "MFA is not enabled" }, { status: 400 });
    }
    if (attempt.kind === "limited") {
      console.error(`[API CALL] MFA rate limit exceeded for ${email}`);
      await logAuthAttempt({ email, outcome: "fail", failureStage: "locked", ipAddress, userAgent });
      return NextResponse.json(
        { error: "Too many attempts. Please try again later." },
        { status: 429 }
      );
    }

    const secret = decryptSecret(attempt.secretEnc);
    const step = verifyTotpStep(secret, body.code!);
    // Valid, newer than the last accepted step (blocks replay within the
    // ±window), and still newer when we write it (blocks a parallel replay).
    const valid =
      step !== null && step > attempt.lastStep && (await acceptTotpStep(email, step, sid));

    if (!valid) {
      await logAuthAttempt({ email, outcome: "fail", failureStage: "mfa", ipAddress, userAgent });
      return NextResponse.json({ error: "Invalid verification code" }, { status: 400 });
    }

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(dbIdentifier, workspace, email, "mfa_verified", "mfa", null, null,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    console.log(`[API CALL] ${new Date().toISOString()} MFA verified for ${email}`);

    return NextResponse.json({ verified: true });
  } catch (error) {
    console.error(`[API CALL] Error in MFA verify: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
