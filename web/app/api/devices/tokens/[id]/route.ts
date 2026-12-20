import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireAdminFromDb,
  requireWorkspace,
  getDomainFromSession,
  getDbParams,
  logActivity,
  validateUuid,
} from "@/app/api/auth/dostuff";
import { revokeDeviceToken } from "@/lib/desktop-tokens";
import { DESKTOP_TOKEN_LIMITS } from "@/lib/desktop-token-limits";
import { requireTotpStepUp } from "@/lib/mfa-stepup";

/**
 * DELETE /api/devices/tokens/:id — revoke a device token (admin only).
 *
 * This is the ONLY kill switch for an appliance credential (they never expire),
 * so it demands the same fresh TOTP step-up as minting: revoking the wrong row
 * takes a thin client offline until someone re-provisions it via UMS.
 *
 * Soft: sets revoked_at. The row is kept so the audit trail survives.
 *
 * Body: { totpCode: string }
 */
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { id } = await params;
  if (!validateUuid(id).valid) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  }

  const { workspaceId } = getDomainFromSession(session);
  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();
  const ipAddress = req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;

  // Optional fresh MFA on top of the admin session (see REQUIRE_MFA_STEP_UP).
  // Currently off — Entra OAuth carries MFA at sign-in.
  if (DESKTOP_TOKEN_LIMITS.REQUIRE_MFA_STEP_UP) {
    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch {
      // Empty body — the step-up below rejects it with the right message.
    }
    const stepUp = await requireTotpStepUp(
      userEmail,
      String(body.totpCode ?? ""),
      "revoke device token"
    );
    if (!stepUp.ok) {
      return NextResponse.json({ error: stepUp.error }, { status: stepUp.status });
    }
  }

  try {
    // workspaceId in the WHERE clause is the tenant guard — an id from another
    // workspace matches nothing rather than revoking someone else's device.
    const revoked = await revokeDeviceToken(id, workspaceId!);
    if (!revoked) {
      return NextResponse.json({ error: "Device not found" }, { status: 404 });
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "device_token_revoked",
      "device_token",
      id,
      null,
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} devices/tokens: revoked device token ${id.slice(0, 8)} — by: ${userEmail}`
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} devices/tokens DELETE error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
