import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { queryOne } from "@/lib/db";

/**
 * GET /api/alerts/unread-count — lightweight count for bell badge
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid?.toLowerCase();

  if (!userEmail) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Count alerts where this user's email is NOT in read_by
    const row = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM alerts
       WHERE workspace = $1
         AND NOT (read_by @> $2::jsonb)`,
      [workspace, JSON.stringify([userEmail])],
      dbIdentifier
    );

    const count = parseInt(row?.count ?? "0", 10);
    console.log(`[API CALL] GET /api/alerts/unread-count = ${count} for ${userEmail}`);
    return NextResponse.json({ count });
  } catch (error) {
    console.error(`[API CALL] Error fetching unread count: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
