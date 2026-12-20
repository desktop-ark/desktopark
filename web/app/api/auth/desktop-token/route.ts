import { NextResponse } from "next/server";
// Use the ORIGINAL NextAuth auth() — minting a desktop token requires
// a real web session, not another bearer token (prevents infinite token chains).
import { auth } from "@/auth";
import {
  getDbParams,
  requireWorkspace,
  logActivity,
  sanitizeInput,
} from "@/app/api/auth/dostuff";
import {
  createDesktopToken,
  extractBearerToken,
  revokeDesktopToken,
} from "@/lib/desktop-tokens";
import { DESKTOP_TOKEN_LIMITS } from "@/lib/desktop-token-limits";

/**
 * POST /api/auth/desktop-token
 *
 * Mints a new long-lived bearer token for the authenticated user's desktop client.
 * The plaintext token is returned ONCE — only sha256 hash is stored.
 *
 * Body (optional): { deviceLabel?: string }
 * Returns: { token, expiresAt }
 */
export async function POST(req: Request) {
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // Desktop tokens can only be minted from MFA-verified web sessions. `!== true`
  // so a session missing the claim fails closed.
  if ((session as any).mfaVerified !== true) {
    return NextResponse.json({ error: "MFA verification required" }, { status: 403 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const sess = session as unknown as { workspaceId: string };

  try {
    let deviceLabel: string | null = null;
    try {
      const body = await req.json();
      const raw = sanitizeInput(body?.deviceLabel ?? "");
      if (raw && raw.length > DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MAX_LENGTH) {
        return NextResponse.json(
          {
            error: `Device label must be at most ${DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MAX_LENGTH} characters`,
          },
          { status: 400 }
        );
      }
      deviceLabel = raw || null;
    } catch {
      // No body / invalid JSON is fine — deviceLabel is optional
    }

    const minted = await createDesktopToken({
      userEmail,
      workspaceId: sess.workspaceId,
      workspaceSlug: workspace,
      dbIdentifier,
      deviceLabel,
      mfaPassed: (session as any).mfaPassed === true,
    });

    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "desktop_token_minted",
      "desktop_token",
      null,
      { deviceLabel, expiresAt: minted.expiresAt },
      ipAddress
    );

    console.log(
      `[API CALL] ${new Date().toISOString()} Desktop token minted for ${userEmail}`
    );

    return NextResponse.json(minted);
  } catch (error) {
    console.error(`[API CALL] Error minting desktop token: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * DELETE /api/auth/desktop-token
 *
 * Revokes the bearer token in the Authorization header.
 * Used by the desktop client on logout.
 */
export async function DELETE(req: Request) {
  const token = extractBearerToken(req);
  if (!token) {
    return NextResponse.json({ error: "Missing bearer token" }, { status: 400 });
  }

  try {
    const revoked = await revokeDesktopToken(token);
    if (!revoked) {
      // Don't reveal whether the token was valid — return success either way
      console.log(`[API CALL] Desktop token revoke: no matching active token`);
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] Error revoking desktop token: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
