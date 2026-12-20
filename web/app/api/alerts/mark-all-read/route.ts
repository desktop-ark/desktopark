import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, requireWorkspace } from "@/app/api/auth/dostuff";
import { executeCounted } from "@/lib/db";
import { ALERT_LIMITS } from "@/lib/alert-limits";

/**
 * POST /api/alerts/mark-all-read — mark all unread alerts as read for current user
 */
export async function POST(req: Request) {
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
    // Append email to read_by on all unread alerts for this workspace (limit to prevent runaway)
    // RETURNING: this count goes back to the CLIENT as `updated`, and a bare
    // UPDATE always reports 0 through the gateway.
    const affected = await executeCounted(
      `UPDATE alerts
       SET read_by = read_by || $2::jsonb
       WHERE workspace = $1
         AND NOT (read_by @> $2::jsonb)
         AND id IN (
           SELECT id FROM alerts
           WHERE workspace = $1
             AND NOT (read_by @> $2::jsonb)
           ORDER BY created_at DESC
           LIMIT $3
         )
       RETURNING id`,
      [workspace, JSON.stringify([userEmail]), ALERT_LIMITS.MAX_ALERTS_PER_WORKSPACE],
      dbIdentifier
    );

    console.log(`[API CALL] POST /api/alerts/mark-all-read updated ${affected} row(s) for ${userEmail}`);

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "alerts_marked_all_read",
      "alert",
      null,
      { updated: affected }
    );

    return NextResponse.json({ success: true, updated: affected });
  } catch (error) {
    console.error(`[API CALL] Error marking all alerts read: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
