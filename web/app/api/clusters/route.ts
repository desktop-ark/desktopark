import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { query } from "@/lib/db";
import { VDI_STORAGE_FLOOR_MAX_GB, VDI_MEMORY_FLOOR_MAX_MB } from "@/lib/vdi-broker-limits";

// ============================================================================
// GET /api/clusters — the clusters an agent has reported for this workspace.
//
// Populated by the agent check-in (hyperv_clusters registry). Powers the
// pool→cluster picker so a pool can be pinned to the cluster that provisions it.
// One workspace can have many clusters, each with its own agent + wake queue.
// ============================================================================

/** Max clusters returned (a workspace won't realistically have more). */
const MAX_CLUSTERS = 200;

interface ClusterRow {
  cluster_id: string;
  cluster_name: string;
  node_count: number;
  last_seen_at: string;
  storage_free_floor_gb: number;
  memory_free_floor_mb: number;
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
    // Heartbeat = the freshest proof-of-life we have. hyperv_clusters.last_seen_at is
    // bumped on EVERY check-in; hyperv_cluster_state.updated_at only on snapshot ticks.
    // Either one being recent means the agent is reporting — so take GREATEST of the two.
    // This keeps the offline banner honest even if the per-tick heartbeat write lags,
    // since a recent snapshot alone already proves the agent is alive. (GREATEST ignores
    // NULLs, so a cluster with no snapshot yet still uses its last_seen_at.)
    const rows = await query<ClusterRow>(
      `SELECT c.cluster_id, c.cluster_name, c.node_count,
              c.storage_free_floor_gb, c.memory_free_floor_mb,
              GREATEST(c.last_seen_at, s.updated_at) AS last_seen_at
         FROM hyperv_clusters c
         LEFT JOIN hyperv_cluster_state s
           ON s.workspace = c.workspace AND s.cluster_id = c.cluster_id
        WHERE c.workspace = $1::text
        ORDER BY GREATEST(c.last_seen_at, s.updated_at) DESC
        LIMIT $2::int`,
      [workspace, MAX_CLUSTERS],
      dbIdentifier
    );
    const clusters = rows.map((r) => ({
      clusterId: r.cluster_id,
      clusterName: r.cluster_name || r.cluster_id,
      nodeCount: r.node_count,
      lastSeenAt: r.last_seen_at,
      // Coerce: the DB gateway can hand INTs back as strings; the client compares these to
      // NumberField's numeric output (dirty-check) and feeds them to a number input.
      storageFloorGb: Number(r.storage_free_floor_gb),
      memoryFloorMb: Number(r.memory_free_floor_mb),
    }));
    console.log(`[API CALL] GET /api/clusters returned ${clusters.length} for workspace=${workspace}`);
    return NextResponse.json(clusters);
  } catch (error) {
    console.error(`[API CALL] GET /api/clusters error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

// Validate a floor value: a non-negative integer within a sane ceiling. Returns the coerced int
// or null when invalid. 0 is allowed (memory floor 0 = off; storage floor 0 = disable the gate).
function validFloor(v: unknown, max: number): number | null {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > max) return null;
  return n;
}

// ============================================================================
// PATCH /api/clusters — set a cluster's per-cluster provisioning guardrails
// (storage + memory floors). Admin-only, workspace-scoped. Enforced on the SERVER
// side (reconciler + manual add) regardless of what the client sends here; this
// only stores the configured value. Body: { clusterId, storageFloorGb?, memoryFloorMb? }.
// ============================================================================
export async function PATCH(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // ADMIN ONLY — checked against workspace_members in real time, not the JWT's cached
  // orgRole (a demoted user's stale token must not still pass). These floors are a SAFETY
  // gate: storage_free_floor_gb = 0 disables the free-space check outright, which is what
  // stands between a pool and filling its CSV until every VM on the volume goes
  // PausedCritical. A member-level caller must never be able to lower it.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);

  let body: { clusterId?: unknown; storageFloorGb?: unknown; memoryFloorMb?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const clusterId = typeof body.clusterId === "string" ? body.clusterId.trim() : "";
  if (!clusterId) {
    return NextResponse.json({ error: "clusterId is required" }, { status: 400 });
  }

  // Only the fields that were provided are updated (COALESCE keeps the rest as-is).
  let storageFloorGb: number | null = null;
  if (body.storageFloorGb !== undefined && body.storageFloorGb !== null) {
    storageFloorGb = validFloor(body.storageFloorGb, VDI_STORAGE_FLOOR_MAX_GB);
    if (storageFloorGb === null) {
      return NextResponse.json({ error: "Invalid storage floor" }, { status: 400 });
    }
  }
  let memoryFloorMb: number | null = null;
  if (body.memoryFloorMb !== undefined && body.memoryFloorMb !== null) {
    memoryFloorMb = validFloor(body.memoryFloorMb, VDI_MEMORY_FLOOR_MAX_MB);
    if (memoryFloorMb === null) {
      return NextResponse.json({ error: "Invalid memory floor" }, { status: 400 });
    }
  }
  if (storageFloorGb === null && memoryFloorMb === null) {
    return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
  }

  try {
    // COALESCE($n, existing) → only overwrite the fields the caller actually sent. Scoped to the
    // caller's workspace so one tenant can never touch another's cluster config.
    const updated = await query(
      `UPDATE hyperv_clusters
          SET storage_free_floor_gb = COALESCE($3::int, storage_free_floor_gb),
              memory_free_floor_mb  = COALESCE($4::int, memory_free_floor_mb)
        WHERE workspace = $1::text AND cluster_id = $2::text
        RETURNING cluster_id`,
      [workspace, clusterId, storageFloorGb, memoryFloorMb],
      dbIdentifier
    );
    if (updated.length === 0) {
      return NextResponse.json({ error: "Cluster not found" }, { status: 404 });
    }
    console.log(
      `[API CALL] PATCH /api/clusters workspace=${workspace} cluster=${clusterId} storageFloorGb=${storageFloorGb ?? "-"} memoryFloorMb=${memoryFloorMb ?? "-"} (1 row)`
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error(`[API CALL] PATCH /api/clusters error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
