import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { purgePoolDesktops } from "@/lib/providers/hyperv/jobs";
import { reconcilePool } from "@/lib/providers/hyperv/reconciler";
import { clusterCapacityByCluster } from "@/lib/providers/hyperv/pools";

// ============================================================================
// POST /api/pools/:id/purge — bulk-clean a pool's errored / stuck desktops.
//
// Removes the two kinds of lingering desktops in ONE batched pass: "ghost" rows
// that never got a VM (soft-deleted directly) and errored desktops that DO have a
// VM (a delete job is enqueued so the agent tears it down, then the row soft-
// deletes on job-result). Soft-delete only (recoverable). Admin-only, workspace-
// scoped; runs no PowerShell here — the agent does teardown on its next check-in.
// ============================================================================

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

  // Bulk teardown is an admin operation (matches add-desktop / power / delete).
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  if (!id || id.length > 100) {
    return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);

  try {
    const ctx = { dbIdentifier, workspace };
    const result = await purgePoolDesktops(ctx, id);

    // Purging freed slots against the target — reconcile NOW instead of leaving the
    // refill to the agent's next reconcile tick (idle cadence: minutes away). This is
    // the same decision pass the check-in runs, and reconcilePool itself rings the
    // cluster's wake doorbell when it creates desktops, so the agent claims the new
    // clone jobs within ~a second. Best-effort: a reconcile hiccup must never turn a
    // SUCCESSFUL purge into an error response (the check-in backstops it).
    let reconcile: { created: number; reason: string; message: string } | null = null;
    if (result.purgedRows > 0) {
      try {
        const rec = await reconcilePool(ctx, id, await clusterCapacityByCluster(ctx));
        reconcile = { created: rec.created, reason: rec.reason, message: rec.message };
      } catch (error) {
        console.error(`[API CALL] POST /api/pools/${id}/purge post-purge reconcile failed (non-fatal): ${String(error)}`);
      }
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid ?? "unknown",
      "vdi_pool_purged",
      "vdi_pool",
      id,
      { ...result, reconcile }
    );

    return NextResponse.json({ ...result, reconcile }, { status: 200 });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    console.error(`[API CALL] POST /api/pools/${id}/purge error: ${String(error)}`);
    if (/Pool not found/i.test(msg)) {
      return NextResponse.json({ error: msg }, { status: 404 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
