import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireAdminFromDb,
  requireWorkspace,
  getDomainFromSession,
  getDbParams,
  logActivity,
} from "@/app/api/auth/dostuff";
import { sanitizeInput, validateTextField } from "@/lib/validation";
import {
  createDeviceToken,
  listDeviceTokens,
  DeviceTokenLimitError,
} from "@/lib/desktop-tokens";
import { DESKTOP_TOKEN_LIMITS } from "@/lib/desktop-token-limits";
import { requireTotpStepUp } from "@/lib/mfa-stepup";

/**
 * Device (appliance) tokens — the credential an IGEL thin client presents to
 * mint a relay session. Admin-only, workspace-scoped, and every write demands a
 * fresh TOTP step-up on top of the session.
 *
 * ONE token serves a whole FLEET. It is deployed as a single value in a UMS
 * profile, so per-device tokens would mean thousands of unique config pushes for
 * no security gain — a lost thin client is disabled at the IGEL fleet layer,
 * which kills every app on it, not just this one.
 *
 * These tokens NEVER expire by design: an expiry clock would mean re-pushing
 * config on a deadline, and one missed deadline takes the whole fleet offline.
 * Revocation here (plus UMS) is the kill switch. Rotating is a single UMS
 * profile edit: mint the replacement, push it, revoke the old one.
 */

/**
 * GET /api/devices/tokens
 * Live device tokens for the active workspace. Never returns token material.
 */
export async function GET(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { workspaceId } = getDomainFromSession(session);
  const ts = new Date().toISOString();

  try {
    const tokens = await listDeviceTokens(workspaceId!);
    return NextResponse.json({
      tokens,
      max: DESKTOP_TOKEN_LIMITS.MAX_ACTIVE_DEVICE_TOKENS_PER_WORKSPACE,
    });
  } catch (error) {
    console.error(`[API CALL] ${ts} devices/tokens GET error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/devices/tokens
 * Mint a device token. The plaintext is returned ONCE and never stored.
 *
 * Body: { deviceLabel: string, totpCode: string }
 */
export async function POST(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { workspaceId } = getDomainFromSession(session);
  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();
  const ipAddress = req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Label is MANDATORY here (it is optional for user tokens). A non-expiring
  // credential you cannot identify is a credential you will never dare revoke.
  const deviceLabel = sanitizeInput(String(body.deviceLabel ?? ""));
  const labelCheck = validateTextField(
    deviceLabel,
    "Token name",
    DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MAX_LENGTH
  );
  if (!labelCheck.valid) {
    return NextResponse.json({ error: labelCheck.error }, { status: 400 });
  }
  if (deviceLabel.trim().length < DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MIN_LENGTH) {
    return NextResponse.json(
      {
        error: `Token name must be at least ${DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MIN_LENGTH} characters`,
      },
      { status: 400 }
    );
  }

  // Optional fresh MFA on top of the admin session (see REQUIRE_MFA_STEP_UP).
  // Currently off — Entra OAuth carries MFA at sign-in.
  if (DESKTOP_TOKEN_LIMITS.REQUIRE_MFA_STEP_UP) {
    const stepUp = await requireTotpStepUp(
      userEmail,
      String(body.totpCode ?? ""),
      "mint device token"
    );
    if (!stepUp.ok) {
      return NextResponse.json({ error: stepUp.error }, { status: stepUp.status });
    }
  }

  try {
    const minted = await createDeviceToken({
      workspaceId: workspaceId!,
      workspaceSlug: workspace,
      dbIdentifier,
      deviceLabel,
      createdBy: userEmail,
    });

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "device_token_minted",
      "device_token",
      null,
      { deviceLabel, neverExpires: true },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} devices/tokens: minted device token "${deviceLabel}" — by: ${userEmail}`
    );

    // expiresAt is null — the client renders "Never".
    return NextResponse.json(minted);
  } catch (error) {
    if (error instanceof DeviceTokenLimitError) {
      console.error(
        `[API CALL] ${ts} devices/tokens: workspace ${workspace} at device-token cap (${error.current})`
      );
      return NextResponse.json(
        { error: "This workspace has reached its device token limit. Revoke an unused one first." },
        { status: 429 }
      );
    }
    console.error(`[API CALL] ${ts} devices/tokens POST error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
