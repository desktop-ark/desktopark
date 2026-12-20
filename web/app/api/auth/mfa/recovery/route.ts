import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, validateRecoveryCode } from "@/app/api/auth/dostuff";
import { verifyRecoveryCode } from "@/lib/mfa";
import { parseJsonbColumn } from "@/lib/db";
import { reserveMfaAttempt, acceptRecoveryCode, challengeSidOf } from "@/lib/mfa-attempts";

/**
 * POST /api/auth/mfa/recovery
 *
 * Use a recovery code instead of TOTP during login.
 * Marks the code as used. Rate-limited same as /verify.
 * Body: { code: string }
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

  const codeCheck = validateRecoveryCode(body.code ?? "");
  if (!codeCheck.valid) {
    return NextResponse.json({ error: codeCheck.error }, { status: 400 });
  }

  // Bound to THIS session — see /api/auth/mfa/verify.
  const sid = challengeSidOf(session);
  if (!sid) {
    console.error(`[API CALL] MFA recovery: session for ${email} has no challenge id`);
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  try {
    // Shares the attempt budget with /verify (spent before the code is checked).
    const attempt = await reserveMfaAttempt(email);
    if (attempt.kind === "not_enabled") {
      return NextResponse.json({ error: "MFA is not enabled" }, { status: 400 });
    }
    if (attempt.kind === "limited") {
      console.error(`[API CALL] MFA recovery rate limit exceeded for ${email}`);
      return NextResponse.json(
        { error: "Too many attempts. Please try again later." },
        { status: 429 }
      );
    }

    const parsed = parseJsonbColumn<{ hash: string; used: boolean }[]>(attempt.recoveryCodes, []);
    const codes = Array.isArray(parsed) ? parsed : [];
    const result = verifyRecoveryCode(body.code!, codes);
    // Burn conditionally: a parallel request spending the same code loses here.
    const remaining = result.valid ? await acceptRecoveryCode(email, result.index, sid) : null;

    if (remaining === null) {
      return NextResponse.json({ error: "Invalid recovery code" }, { status: 400 });
    }

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(dbIdentifier, workspace, email, "mfa_recovery_used", "mfa", null,
      { remainingCodes: remaining },
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    console.log(`[API CALL] ${new Date().toISOString()} MFA recovery code used for ${email} (${remaining} remaining)`);

    return NextResponse.json({ verified: true, remainingCodes: remaining });
  } catch (error) {
    console.error(`[API CALL] Error in MFA recovery: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
