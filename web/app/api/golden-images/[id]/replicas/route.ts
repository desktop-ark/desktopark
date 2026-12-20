import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
  sanitizeInput,
} from "@/app/api/auth/dostuff";
import { validateReplicaInput, validateUuid } from "@/lib/validation";
import { VDI_MAX_GOLDEN_REPLICAS } from "@/lib/vdi-broker-limits";
import {
  listGoldenReplicas,
  registerGoldenReplica,
  replicateGoldenReplica,
  softDeleteGoldenReplica,
} from "@/lib/providers/hyperv/goldenImages";

// ============================================================================
// Per-cluster golden replicas — GET (list) / POST (register) / DELETE (remove).
//
// CSV storage is cluster-local, so a golden VHDX must be replicated onto each
// cluster's shared storage; this endpoint maps the image to its per-cluster path.
// The clone spec (claimNextJob) resolves the path by the pool's cluster_id. Admin
// only, workspace-scoped, soft-delete only. Runs zero PowerShell — it records where
// the (already-copied) disk lives; copying the bytes is an ops step outside this app.
//
//   GET    /api/golden-images/:id/replicas  -> list replicas for the image
//   POST   /api/golden-images/:id/replicas  -> register/re-point a cluster's replica
//   DELETE /api/golden-images/:id/replicas  -> soft-delete a replica ({ replicaId })
// ============================================================================

export async function GET(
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
  if (!validateUuid(id).valid) {
    return NextResponse.json({ error: "Invalid image ID" }, { status: 400 });
  }
  const { dbIdentifier, workspace } = getDbParams(session);

  try {
    const replicas = await listGoldenReplicas(
      { dbIdentifier, workspace },
      id,
      VDI_MAX_GOLDEN_REPLICAS
    );
    console.log(
      `[API CALL] GET /api/golden-images/${id}/replicas returned ${replicas.length} for workspace=${workspace}`
    );
    return NextResponse.json(replicas);
  } catch (error) {
    console.error(`[API CALL] GET /api/golden-images/${id}/replicas error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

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

  // Registering a replica writes a path the agent later clones from — admin only.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  if (!validateUuid(id).valid) {
    return NextResponse.json({ error: "Invalid image ID" }, { status: 400 });
  }
  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    let body: {
      clusterId?: unknown;
      baseVhdxPath?: unknown;
      status?: unknown;
      notes?: unknown;
      sourcePath?: unknown;
    };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const valid = validateReplicaInput(body);
    if (!valid.valid) {
      return NextResponse.json({ error: valid.error }, { status: 400 });
    }

    // Windows paths are NOT sanitizeInput'd (it would mangle them); the validators above
    // already rejected metacharacters and they go into parameterized queries. clusterId
    // passed the strict cluster_id regex.
    const clusterId = String(body.clusterId).trim();
    const targetPath = String(body.baseVhdxPath).trim();
    const notes = typeof body.notes === "string" ? sanitizeInput(body.notes) : "";
    const hasSource = typeof body.sourcePath === "string" && body.sourcePath.trim().length > 0;

    // Source present ⇒ AUTOMATE the copy (status 'replicating' → agent robocopies →
    // 'ready'). Absent ⇒ register an ALREADY-copied path as 'ready' (or the given status).
    const replica = hasSource
      ? await replicateGoldenReplica(
          ctx,
          { goldenImageId: id, clusterId, targetPath, sourcePath: String(body.sourcePath).trim(), notes },
          userid
        )
      : await registerGoldenReplica(
          ctx,
          {
            goldenImageId: id,
            clusterId,
            baseVhdxPath: targetPath,
            status: typeof body.status === "string" && body.status ? body.status : undefined,
            notes,
          },
          userid
        );

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      hasSource ? "vdi_golden_replica_replicating" : "vdi_golden_replica_registered",
      "vdi_golden_image",
      id,
      { clusterId: replica.clusterId, status: replica.status }
    );

    return NextResponse.json(replica, { status: 201 });
  } catch (error) {
    // The lib throws user-actionable messages for the two setup mistakes (unknown image /
    // unregistered cluster); surface those as 400 so the operator can fix them. Anything
    // else is a generic 500 (never leak internals to the client).
    const msg = error instanceof Error ? error.message : "";
    console.error(`[API CALL] POST /api/golden-images/${id}/replicas error: ${String(error)}`);
    if (/not found|not registered/i.test(msg)) {
      return NextResponse.json({ error: msg }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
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

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  if (!validateUuid(id).valid) {
    return NextResponse.json({ error: "Invalid image ID" }, { status: 400 });
  }
  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    let body: { replicaId?: unknown };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const replicaId = String(body.replicaId ?? "");
    if (!validateUuid(replicaId).valid) {
      return NextResponse.json({ error: "Invalid replica ID" }, { status: 400 });
    }

    const removed = await softDeleteGoldenReplica({ dbIdentifier, workspace }, replicaId);
    if (!removed) {
      return NextResponse.json({ error: "Replica not found" }, { status: 404 });
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_golden_replica_removed",
      "vdi_golden_image",
      id,
      { replicaId }
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error(`[API CALL] DELETE /api/golden-images/${id}/replicas error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
