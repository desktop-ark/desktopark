import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { validateUuid, validateAdGroupName } from "@/lib/validation";
import { provisionPoolGroup, AdProvisioningError } from "@/lib/providers/hyperv/ad-users";

// ============================================================================
// POST /api/pools/:id/group  -> provision this pool's AD grant group (admin).
//
// Enqueues create_ad_group; the agent creates the security group and reports its DN,
// which is stamped onto the pool (grant_group_dn). Idempotent per pool. A one-time
// manual GPO then maps that group to the pool desktops' local Remote Desktop Users.
// Optional body { groupName } overrides the auto-derived name. Workspace-scoped.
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
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const actor = userid ?? "unknown";
  const ts = new Date().toISOString();
  try {
    const { id: poolId } = await params;
    if (!validateUuid(poolId).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }

    // Optional group-name override (tolerate an empty body).
    let groupName: string | null = null;
    if (req.headers.get("content-length") && req.headers.get("content-length") !== "0") {
      try {
        const body = (await req.json()) as { groupName?: unknown };
        if (typeof body.groupName === "string" && body.groupName.trim()) {
          const nameCheck = validateAdGroupName(body.groupName);
          if (!nameCheck.valid) {
            return NextResponse.json({ error: nameCheck.error }, { status: 400 });
          }
          groupName = body.groupName.trim();
        }
      } catch {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
      }
    }

    const result = await provisionPoolGroup({ dbIdentifier, workspace }, poolId, groupName);
    if (result.enqueued) {
      await logActivity(dbIdentifier, workspace, actor, "vdi_pool_group_provision", "vdi_pool", poolId, {
        groupName: result.groupName,
      });
    }
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error(`[API CALL] ${ts} POST /pools/group error: ${String(err)}`);
    if (err instanceof AdProvisioningError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Unable to provision group" }, { status: 500 });
  }
}
