import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireAdminFromDb,
  requireWorkspace,
  getDomainFromSession,
  getDbParams,
  logActivity,
  validateUuid,
} from "@/app/api/auth/dostuff";
import { revokeMachineKey } from "@/lib/machine-keys";

/**
 * DELETE /api/machine-keys/:id — revoke an agent/relay key (admin only).
 * SOFT: sets revoked_at, the row stays for audit. The machine using it is cut off
 * on its next request.
 */
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { id } = await params;
  if (!validateUuid(id).valid) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  const { workspaceId } = getDomainFromSession(session);
  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();

  try {
    // workspaceId in the WHERE is the tenant guard — another workspace's id matches nothing.
    const revoked = await revokeMachineKey(id, workspaceId!);
    if (!revoked) return NextResponse.json({ error: "Key not found" }, { status: 404 });

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "machine_key_revoked",
      "machine_key",
      id,
      null,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null
    );
    console.log(`[API CALL] ${ts} machine-keys: revoked ${id.slice(0, 8)} — by: ${userEmail}`);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} machine-keys DELETE error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
