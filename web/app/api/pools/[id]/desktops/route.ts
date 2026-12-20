import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { provisionExtraDesktop } from "@/lib/providers/hyperv/reconciler";

// ============================================================================
// POST /api/pools/:id/desktops — manually add ONE desktop to a Hyper-V pool.
//
// Pools normally self-fill to min_ready; this is the admin "Add desktop" button
// for adding one desktop: it raises the pool's target by one and materializes
// a pending desktop row + a create_desktop job — the agent clones it on its next
// check-in. Workspace-scoped; runs no PowerShell here.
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

  // Provisioning an infra desktop is an admin operation (matches the power/delete
  // action route). Regular members must not add desktops to a pool.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  if (!id || id.length > 100) {
    return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);

  try {
    const desktop = await provisionExtraDesktop({ dbIdentifier, workspace }, id);

    await logActivity(
      dbIdentifier,
      workspace,
      userid ?? "unknown",
      "vdi_desktop_added",
      "vdi_desktop",
      desktop.id,
      { vmName: desktop.vmName, poolId: id }
    );

    return NextResponse.json(desktop, { status: 201 });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    console.error(`[API CALL] POST /api/pools/${id}/desktops error: ${String(error)}`);
    // Known, user-actionable failures are safe to surface; anything else is generic.
    if (/maximum size|Pool not found|Pool is disabled|allocate a desktop slot/i.test(msg)) {
      return NextResponse.json({ error: msg }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
