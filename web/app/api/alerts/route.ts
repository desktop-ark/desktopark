import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, sanitizeInput, requireWorkspace } from "@/app/api/auth/dostuff";
import { query } from "@/lib/db";
import { ALERT_LIMITS } from "@/lib/alert-limits";
import { logApiResponse } from "@/lib/safe-data";

/**
 * GET /api/alerts — list alerts (paginated, filterable)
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
    const url = new URL(req.url);
    const severity = url.searchParams.get("severity");
    const desktopId = url.searchParams.get("desktop_id");
    const resolved = url.searchParams.get("resolved");

    const conditions: string[] = ["workspace = $1"];
    const params: unknown[] = [workspace];
    let paramIdx = 2;

    if (severity && ["critical", "warning", "info"].includes(severity)) {
      conditions.push(`severity = $${paramIdx}`);
      params.push(severity);
      paramIdx++;
    }

    if (desktopId) {
      conditions.push(`desktop_id = $${paramIdx}`);
      params.push(sanitizeInput(desktopId));
      paramIdx++;
    }

    if (resolved === "true") {
      conditions.push("resolved_at IS NOT NULL");
    } else if (resolved === "false") {
      conditions.push("resolved_at IS NULL");
    }

    const where = conditions.join(" AND ");
    const sql = `SELECT * FROM alerts WHERE ${where} ORDER BY created_at DESC LIMIT $${paramIdx}`;
    params.push(ALERT_LIMITS.MAX_ALERTS_PER_PAGE);

    const rows = await query<Record<string, unknown>>(sql, params, dbIdentifier);
    logApiResponse("GET /api/alerts", rows, `workspace=${workspace}`);
    return NextResponse.json(rows);
  } catch (error) {
    console.error(`[API CALL] Error fetching alerts: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
