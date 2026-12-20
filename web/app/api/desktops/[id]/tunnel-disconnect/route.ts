import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  validateUuid,
  sanitizeInput,
  requireWorkspace,
  validateDesktopId,
} from "@/app/api/auth/dostuff";
import { disconnectSession } from "@/lib/sessions/session-store";

/**
 * POST /api/desktops/:id/tunnel-disconnect
 *
 * Marks a tunnel session as disconnected. Applies to both raw (Tauri) and
 * guac (browser) sessions — the underlying table is shared.
 *
 * Body: { sessionId: string }
 * Returns: { success: true }
 *
 * Called from:
 *  - Browser: explicit Disconnect button + beforeunload beacon
 *  - Tauri:   on RDP process exit
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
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
    const { id: desktopId } = await params;
    const desktopIdCheck = validateDesktopId(desktopId);
    if (!desktopIdCheck.valid) {
      return NextResponse.json({ error: "Invalid desktop ID" }, { status: 400 });
    }

    const body = (await req.json().catch(() => ({}))) as { sessionId?: unknown };
    const sessionId = sanitizeInput(String(body.sessionId ?? ""));

    const idCheck = validateUuid(sessionId);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid session ID" }, { status: 400 });
    }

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
      { desktopId },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} tunnel-disconnect: session ${sessionId.slice(0, 8)} disconnected by ${userEmail}`
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} tunnel-disconnect error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
