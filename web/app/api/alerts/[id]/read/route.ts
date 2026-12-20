import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, validateUuid, requireWorkspace } from "@/app/api/auth/dostuff";
import { executeCounted } from "@/lib/db";

/**
 * POST /api/alerts/[id]/read — mark a single alert as read for current user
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

  const { id } = await params;
  const idCheck = validateUuid(id);
  if (!idCheck.valid) {
    return NextResponse.json({ error: "Invalid alert ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid?.toLowerCase();

  if (!userEmail) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Append email to read_by if not already present (workspace-scoped)
    const affected = await executeCounted(
      `UPDATE alerts
       SET read_by = read_by || $3::jsonb
       WHERE id = $1
         AND workspace = $2
         AND NOT (read_by @> $3::jsonb)
       RETURNING id`,
      [id, workspace, JSON.stringify([userEmail])],
      dbIdentifier
    );

    console.log(`[API CALL] POST /api/alerts/${id}/read updated ${affected} row(s)`);

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "alert_marked_read",
      "alert",
      id
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] Error marking alert read: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
