import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey } from "@/app/api/auth/dostuff";
import { systemQueryOne, parseJsonbColumn } from "@/lib/db";

/**
 * GET /api/auth/mfa/status
 *
 * Returns MFA enrollment status for the current user.
 * Returns { enrolled, remainingCodes }.
 */
export async function GET(req: Request) {
  const session = await auth({ skipMfaGate: true });
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const email = session!.user!.email!.toLowerCase();

  try {
    const row = await systemQueryOne<{
      totp_enabled: boolean;
      recovery_codes: { hash: string; used: boolean }[];
    }>(
      `SELECT totp_enabled, recovery_codes FROM user_mfa WHERE user_email = $1 LIMIT 1`,
      [email]
    );

    if (!row || !row.totp_enabled) {
      return NextResponse.json({ enrolled: false, remainingCodes: 0 });
    }

    const parsed = parseJsonbColumn<{ hash: string; used: boolean }[]>(row.recovery_codes, []);
    const codes = Array.isArray(parsed) ? parsed : [];
    const remaining = codes.filter((c) => !c.used).length;

    return NextResponse.json({ enrolled: true, remainingCodes: remaining });
  } catch (error) {
    console.error(`[API CALL] Error in MFA status: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
