import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  validateUuid,
  sanitizeInput,
  requireWorkspace,
} from "@/app/api/auth/dostuff";
import { disconnectSession } from "@/lib/sessions/session-store";

/**
 * POST /api/tunnel/disconnect
 *
 * Releases a tunnel session slot by session id alone — no desktop id in the
 * path. Used by Quick Connect, whose synthetic `direct-xxxx` desktop id does
 * not satisfy validateDesktopId, and as the generic release primitive for any
 * client that holds a sessionId.
 *
 * Crucially this is what frees the per-user concurrency slot when a connect
 * FAILS (e.g. wrong password): the session row is written at token-mint time,
 * before the RDP handshake, so a failed handshake must release it explicitly
 * or it lingers as `active` until the inactivity timeout.
 *
 * Body: { sessionId: string }
 * Returns: { success: true }
 */
export async function POST(req: Request) {
  // allowDeviceToken: the release half of the appliance pair. It must be open to
  // the same caller as /connect — a device that can take a session slot but not
  // give it back would leak concurrency on every failed handshake.
  const session = await auth({ allowDeviceToken: true });
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();

  try {
    const body = (await req.json().catch(() => ({}))) as { sessionId?: unknown };
    const sessionId = sanitizeInput(String(body.sessionId ?? ""));

    const idCheck = validateUuid(sessionId);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid session ID" }, { status: 400 });
    }

    // disconnectSession is workspace-scoped, so a caller can only release a
    // session belonging to their own workspace.
    await disconnectSession(dbIdentifier, workspace, sessionId);

    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "rdp_tunnel_disconnect",
      "session",
      sessionId,
      { via: "tunnel/disconnect" },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} tunnel/disconnect: session ${sessionId.slice(0, 8)} released by ${userEmail}`
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} tunnel/disconnect error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
