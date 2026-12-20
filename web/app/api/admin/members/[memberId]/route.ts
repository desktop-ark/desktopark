import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireAdminFromDb,
  getDomainFromSession,
  getDbParams,
  logActivity,
  requireWorkspace,
} from "@/app/api/auth/dostuff";
import { validateUuid } from "@/lib/validation";
import { safeLower } from "@/lib/safe-data";
import { systemQueryOne, systemQuery, systemExecute } from "@/lib/db";

/**
 * PUT /api/admin/members/[memberId]
 * Change a member's role. Admin only (real-time DB check).
 * Guards: can't change own role, must keep at least 1 admin.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ memberId: string }> }
) {
  try {
    const session = await auth();
    const authCheck = await validateApiKey(request, session);
    if (!authCheck.success) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const wsCheck = requireWorkspace(session);
    if (wsCheck) return wsCheck;

    const adminCheck = await requireAdminFromDb(session);
    if (adminCheck) return adminCheck;

    const { workspaceId } = getDomainFromSession(session);
    if (!workspaceId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { memberId } = await params;
    const idCheck = validateUuid(memberId);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid member ID" }, { status: 400 });
    }

    const body = await request.json();
    const { role } = body as { role?: string };

    if (role !== "admin" && role !== "member") {
      return NextResponse.json({ error: "Role must be admin or member" }, { status: 400 });
    }

    // Fetch the target member (workspace-scoped)
    const member = await systemQueryOne<{ id: string; user_email: string; role: string }>(
      `SELECT id, user_email, role FROM workspace_members WHERE id = $1 AND workspace_id = $2 AND status = 'active'`,
      [memberId, workspaceId]
    );
    if (!member) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }

    const currentUserEmail = safeLower(session?.user?.email);
    if (!currentUserEmail) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Can't change own role
    if (safeLower(member.user_email) === currentUserEmail) {
      return NextResponse.json({ error: "You cannot change your own role" }, { status: 400 });
    }

    // If demoting an admin, ensure at least 1 admin remains
    if (member.role === "admin" && role === "member") {
      const adminCount = await systemQueryOne<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM workspace_members WHERE workspace_id = $1 AND role = 'admin' AND status = 'active'`,
        [workspaceId]
      );
      if (adminCount && adminCount.count <= 1) {
        return NextResponse.json(
          { error: "Cannot demote the last admin. Promote another member first." },
          { status: 400 }
        );
      }
    }

    await systemExecute(
      `UPDATE workspace_members SET role = $1, updated_at = now() WHERE id = $2 AND workspace_id = $3`,
      [role, memberId, workspaceId]
    );

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(
      dbIdentifier,
      workspace,
      currentUserEmail,
      "member.role_changed",
      "workspace_member",
      memberId,
      { email: member.user_email, oldRole: member.role, newRole: role }
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[API CALL] PUT /api/admin/members/[memberId] error:", String(error));
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}

/**
 * DELETE /api/admin/members/[memberId]
 * Soft-delete a member (status='inactive'). Admin only.
 * Guards: can't remove self, must keep at least 1 admin.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ memberId: string }> }
) {
  try {
    const session = await auth();
    const authCheck = await validateApiKey(new Request("http://localhost"), session);
    if (!authCheck.success) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const wsCheck = requireWorkspace(session);
    if (wsCheck) return wsCheck;

    const adminCheck = await requireAdminFromDb(session);
    if (adminCheck) return adminCheck;

    const { workspaceId } = getDomainFromSession(session);
    if (!workspaceId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { memberId } = await params;
    const idCheck = validateUuid(memberId);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid member ID" }, { status: 400 });
    }

    const member = await systemQueryOne<{ id: string; user_email: string; role: string }>(
      `SELECT id, user_email, role FROM workspace_members WHERE id = $1 AND workspace_id = $2 AND status = 'active'`,
      [memberId, workspaceId]
    );
    if (!member) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }

    const currentUserEmail = safeLower(session?.user?.email);
    if (!currentUserEmail) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Can't remove self
    if (safeLower(member.user_email) === currentUserEmail) {
      return NextResponse.json({ error: "You cannot remove yourself" }, { status: 400 });
    }

    // If removing an admin, ensure at least 1 admin remains
    if (member.role === "admin") {
      const adminCount = await systemQueryOne<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM workspace_members WHERE workspace_id = $1 AND role = 'admin' AND status = 'active'`,
        [workspaceId]
      );
      if (adminCount && adminCount.count <= 1) {
        return NextResponse.json(
          { error: "Cannot remove the last admin" },
          { status: 400 }
        );
      }
    }

    await systemExecute(
      `UPDATE workspace_members SET status = 'inactive', updated_at = now() WHERE id = $1 AND workspace_id = $2`,
      [memberId, workspaceId]
    );

    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(
      dbIdentifier,
      workspace,
      currentUserEmail,
      "member.removed",
      "workspace_member",
      memberId,
      { email: member.user_email, role: member.role }
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[API CALL] DELETE /api/admin/members/[memberId] error:", String(error));
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
