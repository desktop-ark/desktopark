import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { validateSamAccountName } from "@/lib/validation";
import { disableAdUser, AdProvisioningError } from "@/lib/providers/hyperv/ad-users";

// ============================================================================
// DELETE /api/ad-users/:sam  -> disable a provisioned user (admin).
//
// SOFT only: enqueues disable_ad_user, which sets userAccountControl 514 in AD
// (recoverable, never DeleteTree) and marks OUR action-log row 'disabled' on
// completion. Does NOT delete any DB row or AD object. Workspace-scoped.
// ============================================================================

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ sam: string }> }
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
    const { sam } = await params;
    const samCheck = validateSamAccountName(sam);
    if (!samCheck.valid) {
      return NextResponse.json({ error: samCheck.error }, { status: 400 });
    }

    await disableAdUser({ dbIdentifier, workspace }, sam.trim());
    await logActivity(dbIdentifier, workspace, actor, "vdi_ad_user_disable", "vdi_ad_user", sam.trim(), null);

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error(`[API CALL] ${ts} DELETE /ad-users error: ${String(err)}`);
    if (err instanceof AdProvisioningError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Unable to disable user" }, { status: 500 });
  }
}
