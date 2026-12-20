import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  validateWorkspaceName,
  sanitizeInput,
  validateUuid,
  getOrgRoleFromDb,
} from "@/app/api/auth/dostuff";
import { safeLower } from "@/lib/safe-data";
import { systemQuery, systemQueryOne, systemExecute } from "@/lib/db";
import { WORKSPACE_LIMITS } from "@/lib/validation";
import crypto from "crypto";

/**
 * GET /api/workspaces — list the caller's active workspace memberships.
 *
 * Powers the workspace switcher. STRICTLY scoped to the authenticated user's
 * email — the client cannot enumerate other users' workspaces. Capped at the
 * per-user workspace limit.
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userEmail = session?.user?.email;
  if (!userEmail) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const rows = await systemQuery<{
      id: string;
      name: string;
      slug: string;
      role: string;
    }>(
      `SELECT w.id, w.name, w.slug, wm.role
       FROM workspace_members wm
       JOIN workspaces w ON w.id = wm.workspace_id
       WHERE wm.user_email = $1 AND wm.status = 'active'
       ORDER BY w.created_at ASC, w.id ASC
       LIMIT $2`,
      [safeLower(userEmail), WORKSPACE_LIMITS.maxWorkspacesPerUser]
    );
    console.log(`[API CALL] GET /api/workspaces: user ${userEmail} — returned ${rows.length} workspace(s)`);

    return NextResponse.json({ workspaces: rows });
  } catch (error) {
    console.error(`[API CALL] GET /api/workspaces error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PATCH /api/workspaces — rename a workspace.
 *
 * SECURITY: authorized against the TARGET workspace with a real-time DB role
 * check (never the stale JWT) — the caller must be an active admin of THAT
 * workspace, not merely their current session workspace.
 */
export async function PATCH(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userEmail = session?.user?.email;
  if (!userEmail) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const workspaceId = body.workspaceId;
    const rawName = body.name;

    if (typeof workspaceId !== "string" || !validateUuid(workspaceId).valid) {
      return NextResponse.json({ error: "Invalid workspace" }, { status: 400 });
    }
    if (!rawName || typeof rawName !== "string") {
      return NextResponse.json({ error: "Workspace name is required" }, { status: 400 });
    }

    const cleanedName = sanitizeInput(rawName);
    const nameValidation = validateWorkspaceName(cleanedName);
    if (!nameValidation.valid) {
      return NextResponse.json({ error: nameValidation.error }, { status: 400 });
    }

    // Real-time admin check on the target workspace (also proves membership).
    const role = await getOrgRoleFromDb(userEmail, workspaceId);
    if (role !== "admin") {
      console.error(
        `[API CALL] PATCH /api/workspaces: ${userEmail} not admin of ${workspaceId} (role=${role ?? "none"})`
      );
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const updated = await systemQueryOne<{ id: string; name: string }>(
      `UPDATE workspaces SET name = $1, updated_at = now() WHERE id = $2::uuid
       RETURNING id, name`,
      [cleanedName, workspaceId]
    );

    if (!updated) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    console.log(
      `[API CALL] PATCH /api/workspaces: ${userEmail} renamed ${workspaceId} -> "${cleanedName}" (1 row updated)`
    );
    return NextResponse.json({ id: updated.id, name: updated.name });
  } catch (error) {
    console.error(`[API CALL] PATCH /api/workspaces error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/workspaces — create a new workspace
 *
 * Creates workspace + workspace_members record for the authenticated user.
 * The user becomes admin of the new workspace.
 */
export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userEmail = session?.user?.email;
  if (!userEmail) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const rawName = body.name;

    if (!rawName || typeof rawName !== "string") {
      return NextResponse.json({ error: "Workspace name is required" }, { status: 400 });
    }

    const cleanedName = sanitizeInput(rawName);
    const nameValidation = validateWorkspaceName(cleanedName);
    if (!nameValidation.valid) {
      return NextResponse.json({ error: nameValidation.error }, { status: 400 });
    }

    // Check max workspaces per user
    const existing = await systemQuery<{ workspace_id: string }>(
      `SELECT workspace_id FROM workspace_members WHERE user_email = $1 AND status = 'active'`,
      [safeLower(userEmail)]
    );
    console.log(`[API CALL] POST /api/workspaces: user ${userEmail} has ${existing.length} existing workspace(s)`);

    if (existing.length >= WORKSPACE_LIMITS.maxWorkspacesPerUser) {
      return NextResponse.json(
        { error: `You can have at most ${WORKSPACE_LIMITS.maxWorkspacesPerUser} workspaces` },
        { status: 400 }
      );
    }

    // Generate identifiers
    // db_identifier routes to the shared tenant database — NOT a per-workspace DB.
    // All workspaces share 'desktop' and are isolated by the workspace column.
    const id = crypto.randomUUID();
    const slug = crypto.randomUUID();
    const dbIdentifier = 'desktop';

    // Insert workspace (no plans, tiers or seat limits: DesktopArk is fully open)
    await systemExecute(
      `INSERT INTO workspaces (id, slug, db_identifier, name)
       VALUES ($1, $2, $3, $4)`,
      [id, slug, dbIdentifier, cleanedName]
    );
    console.log(`[API CALL] POST /api/workspaces: created workspace id=${id} slug=${slug} db=${dbIdentifier}`);

    // Add creator as admin
    await systemExecute(
      `INSERT INTO workspace_members (workspace_id, user_email, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [id, userEmail.toLowerCase()]
    );
    console.log(`[API CALL] POST /api/workspaces: added ${userEmail} as admin of workspace ${id}`);

    return NextResponse.json({ id, slug, dbIdentifier, name: cleanedName }, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] POST /api/workspaces error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
