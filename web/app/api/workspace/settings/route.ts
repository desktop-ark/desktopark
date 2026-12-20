import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireAdminFromDb,
  getDbParams,
  logActivity,
} from "@/app/api/auth/dostuff";
import { systemExecute, systemQueryOne } from "@/lib/db";

/**
 * GET /api/workspace/settings — read the live workspace settings. Admin only.
 *
 * Exists because some settings must be read FRESH, not from the JWT: vdiMaintenance
 * takes effect on the next lease attempt, so the toggle that controls it has to show
 * the value the server is actually enforcing right now, not what the session was
 * stamped with at sign-in.
 */
export async function GET(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const workspaceId = (session as any)?.workspaceId;
  if (!workspaceId) {
    return NextResponse.json({ error: "No workspace" }, { status: 400 });
  }

  try {
    const row = await systemQueryOne<{ mfa: string | null; vdi: string | null }>(
      `SELECT settings->>'mfaRequired' AS mfa, settings->>'vdiMaintenance' AS vdi
         FROM workspaces WHERE id = $1`,
      [workspaceId]
    );
    return NextResponse.json({
      mfaRequired: row?.mfa === "true",
      vdiMaintenance: row?.vdi === "true",
    });
  } catch (error) {
    console.error(`[API CALL] Error reading workspace settings: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PATCH /api/workspace/settings
 *
 * Update workspace settings (JSONB merge). Admin only.
 * Body: { mfaRequired?: boolean, vdiMaintenance?: boolean, ... }
 */
export async function PATCH(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const workspaceId = (session as any)?.workspaceId;
  if (!workspaceId) {
    return NextResponse.json({ error: "No workspace" }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Whitelist allowed settings keys. All current settings are booleans, and only real
  // booleans are accepted — a truthy string here would be stored verbatim and then fail
  // every `=== true` / `=== "true"` read downstream, which is a silent misconfiguration.
  const allowedKeys = ["mfaRequired", "vdiMaintenance"];
  const patch: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (key in body && typeof body[key] === "boolean") {
      patch[key] = body[key];
    }
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "No valid settings to update" }, { status: 400 });
  }

  try {
    await systemExecute(
      `UPDATE workspaces SET settings = settings || $2::jsonb, updated_at = now() WHERE id = $1`,
      [workspaceId, JSON.stringify(patch)]
    );

    await logActivity(
      dbIdentifier,
      workspace,
      userid ?? "unknown",
      "workspace_settings_updated",
      "workspace",
      workspaceId,
      patch,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    console.log(
      `[API CALL] ${new Date().toISOString()} Workspace settings updated by ${userid}: ${JSON.stringify(patch)}`
    );

    return NextResponse.json({ updated: true });
  } catch (error) {
    console.error(`[API CALL] Error updating workspace settings: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
