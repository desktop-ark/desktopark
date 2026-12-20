import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { query } from "@/lib/db";
import { VDI_MAX_DISCOVERED_CLUSTERS } from "@/lib/vdi-broker-limits";

// ============================================================================
// GET /api/clusters/discovered — every failover cluster the agent found in the
// AD domain (Get-Cluster -Domain via the check-in), each flagged `managed` when
// a checked-in agent exists for it (a row in hyperv_clusters).
//
// Read-only onboarding aid: shows clusters that EXIST in the domain but have no
// agent yet, so an operator can see what's left to onboard. Distinct from
// GET /api/clusters, which returns only the MANAGED clusters (the pool picker).
// ============================================================================

interface Row {
  cluster_name: string;
  last_seen_at: string;
  managed: boolean;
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
    // Match discovered→managed on the RELIABLE key: hyperv_clusters.cluster_id is always
    // the cluster's name (agent self-reports (Get-Cluster).Name), whereas cluster_name may
    // be ''. Case-insensitive — AD cluster names are case-insensitive.
    const rows = await query<Row>(
      `SELECT d.cluster_name,
              d.last_seen_at,
              (m.cluster_id IS NOT NULL) AS managed
         FROM hyperv_domain_clusters d
         LEFT JOIN hyperv_clusters m
           ON m.workspace = d.workspace
          AND lower(m.cluster_id) = lower(d.cluster_name)
        WHERE d.workspace = $1
        ORDER BY d.cluster_name ASC
        LIMIT $2`,
      [workspace, VDI_MAX_DISCOVERED_CLUSTERS],
      dbIdentifier
    );
    const clusters = rows.map((r) => ({
      clusterName: r.cluster_name,
      lastSeenAt: r.last_seen_at,
      managed: r.managed,
    }));
    console.log(
      `[API CALL] GET /api/clusters/discovered returned ${clusters.length} for workspace=${workspace}`
    );
    return NextResponse.json(clusters);
  } catch (error) {
    console.error(`[API CALL] GET /api/clusters/discovered error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
