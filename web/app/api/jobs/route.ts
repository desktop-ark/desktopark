import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { query } from "@/lib/db";
import { VDI_MAX_JOBS_LIST } from "@/lib/vdi-broker-limits";

// ============================================================================
// GET /api/jobs — the Activity/Jobs view: recent provisioning + command jobs
// (create/delete/power/reconcile) for the workspace. Read-only, workspace-scoped,
// capped (VDI_MAX_JOBS_LIST). This is the clean separation from the desktop list:
// desktops = observed state, jobs = what's happening. Joins the desktop/VM name
// (works even for a soft-deleted desktop) for readability.
// ============================================================================

interface JobRow {
  id: string;
  jobType: string;
  state: string;
  clusterId: string | null;
  attempts: number;
  maxAttempts: number;
  priority: number;
  lastError: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  target: string | null;
}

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
    const jobs = await query<JobRow>(
      `SELECT j.id,
              j.job_type     AS "jobType",
              j.state,
              j.cluster_id   AS "clusterId",
              j.attempts,
              j.max_attempts AS "maxAttempts",
              j.priority,
              j.last_error   AS "lastError",
              j.created_at   AS "createdAt",
              j.started_at   AS "startedAt",
              j.finished_at  AS "finishedAt",
              COALESCE(d.vm_name, j.payload->>'vmName') AS target
         FROM vdi_provisioning_jobs j
         LEFT JOIN vdi_desktops d ON d.id = j.desktop_id AND d.workspace = j.workspace
        WHERE j.workspace = $1::text
          AND j.job_type <> 'refresh_state'  -- internal fast-refresh jobs never flood the Activity tab
        ORDER BY j.created_at DESC
        LIMIT $2`,
      [workspace, VDI_MAX_JOBS_LIST],
      dbIdentifier
    );
    return NextResponse.json({ jobs });
  } catch (error) {
    console.error(`[API CALL] GET /api/jobs error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
