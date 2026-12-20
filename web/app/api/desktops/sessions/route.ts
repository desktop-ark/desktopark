import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { logApiResponse } from "@/lib/safe-data";
import { SESSION_LIMITS } from "@/lib/session-limits";

/**
 * GET /api/desktops/sessions — list sessions across all desktops
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);
  try {
    const provider = await getProvider(dbIdentifier, workspace);
    let sessions = await provider.listSessions();

    // Enforce session count cap
    if (sessions.length > SESSION_LIMITS.MAX_SESSIONS_PER_REQUEST) {
      console.warn(
        `[API CALL] Sessions truncated from ${sessions.length} to ${SESSION_LIMITS.MAX_SESSIONS_PER_REQUEST}`
      );
      sessions = sessions.slice(0, SESSION_LIMITS.MAX_SESSIONS_PER_REQUEST);
    }

    logApiResponse("GET sessions", sessions);
    return NextResponse.json(sessions);
  } catch (error) {
    console.error(`[API CALL] Error fetching sessions: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
