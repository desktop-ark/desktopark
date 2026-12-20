import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireRole,
  requireAdminFromDb,
  getDomainFromSession,
  getDbParams,
  logActivity,
  requireWorkspace,
} from "@/app/api/auth/dostuff";
import { validateInviteEmail, WORKSPACE_LIMITS } from "@/lib/validation";
import { systemQuery, systemQueryOne } from "@/lib/db";

/**
 * GET /api/admin/members
 * List workspace members. Any member can view.
 */
export async function GET() {
  try {
    const session = await auth();
    const authCheck = await validateApiKey(new Request("http://localhost"), session);
    if (!authCheck.success) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const wsCheck = requireWorkspace(session);
    if (wsCheck) return wsCheck;

    const roleCheck = requireRole(session, "member");
    if (roleCheck) return roleCheck;

    const { workspaceId } = getDomainFromSession(session);
    if (!workspaceId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const members = await systemQuery<{
      id: string;
      user_email: string;
      role: string;
      status: string;
      joined_at: string | null;
      invited_by: string | null;
    }>(
      `SELECT id, user_email, role, status, joined_at, invited_by
       FROM workspace_members
       WHERE workspace_id = $1 AND role IN ('admin', 'member')
       ORDER BY created_at ASC
       LIMIT $2`,
      [workspaceId, WORKSPACE_LIMITS.maxMembers]
    );

    return NextResponse.json({ members });
  } catch (error) {
    console.error("[API CALL] GET /api/admin/members error:", String(error));
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}

/**
 * POST /api/admin/members
 * Add an email directly to the workspace as an ACTIVE member. Admin only
 * (real-time DB check). No invitation/acceptance step — the next time that
 * email signs in, the JWT callback matches it in workspace_members and lands
 * them in this workspace instead of the create-workspace flow.
 */
export async function POST(request: Request) {
  try {
    const session = await auth();
    const authCheck = await validateApiKey(request, session);
    if (!authCheck.success) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const wsCheck = requireWorkspace(session);
    if (wsCheck) return wsCheck;

    // Real-time admin check
    const adminCheck = await requireAdminFromDb(session);
    if (adminCheck) return adminCheck;

    const { workspaceId } = getDomainFromSession(session);
    if (!workspaceId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { email, role = "member" } = body as { email?: string; role?: string };

    // Validate email
    if (!email) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }
    const emailValidation = validateInviteEmail(email);
    if (!emailValidation.valid) {
      return NextResponse.json({ error: emailValidation.error }, { status: 400 });
    }

    // Validate role
    if (role !== "admin" && role !== "member") {
      return NextResponse.json({ error: "Role must be admin or member" }, { status: 400 });
    }

    const cleanEmail = email.trim().toLowerCase();
    const inviterEmail = session!.user!.email!;

    // Check if already a member
    const existing = await systemQueryOne<{ id: string }>(
      `SELECT id FROM workspace_members WHERE workspace_id = $1 AND user_email = $2 AND status = 'active'`,
      [workspaceId, cleanEmail]
    );
    if (existing) {
      return NextResponse.json({ error: "This user is already a member" }, { status: 409 });
    }

    // Add directly as an active member. UPSERT so re-adding a previously removed
    // (status='inactive') member reactivates their row rather than violating the
    // UNIQUE(workspace_id, user_email) constraint. RETURNING + systemQueryOne so we
    // can actually confirm the write (systemExecute reports 0 on non-RETURNING writes).
    const inserted = await systemQueryOne<{ id: string }>(
      `INSERT INTO workspace_members (workspace_id, user_email, role, status, invited_by, invited_at, joined_at)
       VALUES ($1, $2, $3, 'active', $4, now(), now())
       ON CONFLICT (workspace_id, user_email)
       DO UPDATE SET status = 'active', role = EXCLUDED.role, invited_by = EXCLUDED.invited_by, updated_at = now()
       RETURNING id`,
      [workspaceId, cleanEmail, role, inviterEmail]
    );
    if (!inserted) {
      return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
    }
    console.log(
      `[API CALL] ${new Date().toISOString()} POST /api/admin/members — added ${cleanEmail} (role=${role}) to workspace ${workspaceId}, rows written=1`
    );

    // Log activity
    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(
      dbIdentifier,
      workspace,
      inviterEmail,
      "member.added",
      "workspace_member",
      inserted.id,
      { addedEmail: cleanEmail, role }
    );

    return NextResponse.json({ success: true, email: cleanEmail, role });
  } catch (error) {
    console.error("[API CALL] POST /api/admin/members error:", String(error));
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
