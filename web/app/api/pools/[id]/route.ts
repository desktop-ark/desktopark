import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  sanitizeInput,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import {
  validateUuid,
  validatePoolUpdate,
  VDI_POOL_LIMITS,
  type PoolInputFields,
} from "@/lib/validation";
import {
  getPool,
  updatePool,
  softDeletePool,
  countAssignedDesktops,
} from "@/lib/providers/hyperv/pools";
import { sendWake } from "@/lib/servicebus";

// ============================================================================
// VDI pool management (Layer 1) — single pool read / update / soft-delete.
//
//   GET    /api/pools/:id  -> fetch one pool
//   PUT    /api/pools/:id  -> update mutable policy (NOT model/image)
//   DELETE /api/pools/:id  -> soft-delete (blocked while desktops are leased)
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

  const { dbIdentifier, workspace } = getDbParams(session);

  try {
    const { id } = await params;
    if (!validateUuid(id).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }
    const pool = await getPool({ dbIdentifier, workspace }, id);
    if (!pool) {
      return NextResponse.json({ error: "Pool not found" }, { status: 404 });
    }
    return NextResponse.json(pool);
  } catch (error) {
    console.error(`[API CALL] GET /api/pools/[id] error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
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
  // Admin-only write: re-checked here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    const { id } = await params;
    if (!validateUuid(id).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }

    let body: PoolInputFields;
    try {
      body = (await req.json()) as PoolInputFields;
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const valid = validatePoolUpdate(body);
    if (!valid.valid) {
      return NextResponse.json({ error: valid.error }, { status: 400 });
    }

    // target_size is optional here: the edit dialog omits it (COALESCE preserves the
    // existing value), the scale dialog sends it. Clamp to [0, targetSizeMax] — the
    // pool's only size bound now that max_size is retired.
    const rawTarget = (body as Record<string, unknown>).targetSize;
    let targetSize: number | null = null;
    if (rawTarget !== undefined && rawTarget !== null) {
      const n = Number(rawTarget);
      targetSize = Number.isFinite(n)
        ? Math.max(0, Math.min(Math.floor(n), VDI_POOL_LIMITS.targetSizeMax))
        : null;
    }

    const updated = await updatePool(ctx, id, {
      name: sanitizeInput(String(body.name)),
      description: typeof body.description === "string" ? sanitizeInput(body.description) : "",
      minReady: Number(body.minReady),
      targetSize,
      cpu: Number(body.cpu),
      memoryMb: Number(body.memoryMb),
      enabled: body.enabled !== false,
      // Admin-supplied, and it ends up in an RDP logon (DOMAIN\user) and inside the tunnel
      // token — so it is sanitized and length-capped like every other free-text field, never
      // passed through raw. Empty string is meaningful here: "workgroup", stored as NULL.
      signInDomain:
        typeof body.signInDomain === "string"
          ? sanitizeInput(body.signInDomain).slice(0, VDI_POOL_LIMITS.signInDomainMaxLength)
          : "",
      // Already allowlist-validated by validatePoolUpdate above; null = absent, which
      // keeps the stored policy (COALESCE in updatePool) instead of resetting it.
      connectMode: typeof body.connectMode === "string" ? body.connectMode : null,
    });
    if (!updated) {
      return NextResponse.json({ error: "Pool not found" }, { status: 404 });
    }

    // A scale-target change has no job to enqueue (the reconciler picks it up), so
    // ring the pool's CLUSTER wake doorbell to force a near-immediate reconcile
    // instead of waiting for the agent's next reconcile tick. Best-effort.
    if (targetSize !== null) {
      await sendWake(updated.clusterId, "scale");
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_pool_updated",
      "vdi_pool",
      id,
      { name: updated.name, enabled: updated.enabled }
    );

    return NextResponse.json(updated);
  } catch (error) {
    console.error(`[API CALL] PUT /api/pools/[id] error: ${String(error)}`);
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
  // Admin-only write: re-checked here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    const { id } = await params;
    if (!validateUuid(id).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }

    // Don't yank a pool with live sessions — the desktops would orphan. The
    // admin must drain (or the reconciler recycle) those first.
    const assigned = await countAssignedDesktops(ctx, id);
    if (assigned > 0) {
      return NextResponse.json(
        { error: "Pool has active sessions" },
        { status: 409 }
      );
    }

    const deleted = await softDeletePool(ctx, id);
    if (!deleted) {
      return NextResponse.json({ error: "Pool not found" }, { status: 404 });
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_pool_deleted",
      "vdi_pool",
      id,
      null
    );

    return NextResponse.json({ deleted: true });
  } catch (error) {
    console.error(`[API CALL] DELETE /api/pools/[id] error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
