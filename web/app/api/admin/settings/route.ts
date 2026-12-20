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
import { validateWorkspaceName, sanitizeInput } from "@/lib/validation";
import { systemQueryOne, systemExecute, parseJsonbColumn } from "@/lib/db";

// User-editable workspace settings keys (booleans only). Everything else in the
// settings JSONB is SYSTEM-owned — notably `clusterHostWorkspace` (the guest-workspace
// link, lib/workspace-links.ts), which must only ever be set by SQL. A raw `settings`
// merge here used to let ANY workspace admin write arbitrary keys.
const EDITABLE_SETTINGS_KEYS = ["mfaRequired", "vdiMaintenance"] as const;

function pickEditableSettings(raw: Record<string, unknown>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const key of EDITABLE_SETTINGS_KEYS) {
    if (typeof raw[key] === "boolean") out[key] = raw[key] as boolean;
  }
  return out;
}

/**
 * GET /api/admin/settings
 * Return workspace settings. Any member can view.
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

    const workspace = await systemQueryOne<{
      name: string;
      slug: string;
      settings: Record<string, unknown>;
    }>(
      `SELECT name, slug, settings FROM workspaces WHERE id = $1`,
      [workspaceId]
    );

    if (!workspace) {
      console.error(`[API CALL] GET /api/admin/settings: workspace not found for id=${workspaceId}`);
      return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
    }

    return NextResponse.json({
      name: workspace.name,
      slug: workspace.slug,
      // Only the user-facing keys — system-owned keys (e.g. the guest link) stay server-side.
      settings: pickEditableSettings(parseJsonbColumn<Record<string, unknown>>(workspace.settings, {})),
    });
  } catch (error) {
    console.error("[API CALL] GET /api/admin/settings error:", String(error));
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}

/**
 * PUT /api/admin/settings
 * Update workspace name and settings. Admin only.
 * Slug is immutable.
 */
export async function PUT(request: Request) {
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

    const body = await request.json();
    const { name, settings } = body as { name?: string; settings?: Record<string, unknown> };

    // Validate name if provided
    if (name !== undefined) {
      const nameValidation = validateWorkspaceName(name);
      if (!nameValidation.valid) {
        return NextResponse.json({ error: nameValidation.error }, { status: 400 });
      }
    }

    // Build update dynamically
    const updates: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (name !== undefined) {
      const cleanName = sanitizeInput(name);
      updates.push(`name = $${paramIndex++}`);
      values.push(cleanName);
    }

    if (settings !== undefined) {
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        return NextResponse.json({ error: "Invalid settings" }, { status: 400 });
      }
      // Whitelisted keys only — never merge caller-supplied JSON wholesale.
      const patch = pickEditableSettings(settings);
      if (Object.keys(patch).length === 0) {
        return NextResponse.json({ error: "No valid settings to update" }, { status: 400 });
      }
      updates.push(`settings = settings || $${paramIndex++}::jsonb`);
      values.push(JSON.stringify(patch));
    }

    if (updates.length === 0) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    updates.push(`updated_at = now()`);
    values.push(workspaceId);

    await systemExecute(
      `UPDATE workspaces SET ${updates.join(", ")} WHERE id = $${paramIndex}`,
      values
    );

    const currentUserEmail = session!.user!.email!;
    const { dbIdentifier, workspace } = getDbParams(session);
    await logActivity(
      dbIdentifier,
      workspace,
      currentUserEmail,
      "workspace.settings_updated",
      "workspace",
      workspaceId,
      { updatedFields: Object.keys(body) }
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[API CALL] PUT /api/admin/settings error:", String(error));
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
