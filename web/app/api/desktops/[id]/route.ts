import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, requireWorkspace, requireAdminFromDb } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";

/**
 * GET /api/desktops/:id — get desktop detail
 */
export async function GET(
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

  const { id } = await params;
  if (!id || id.length > 255) {
    return NextResponse.json({ error: "Invalid desktop ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace } = getDbParams(session);
  try {
    const provider = await getProvider(dbIdentifier, workspace);
    const desktop = await provider.getDesktop(id);
    return NextResponse.json(desktop);
  } catch (error) {
    console.error(`[API CALL] Error fetching desktop ${id}: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * DELETE /api/desktops/:id — delete a desktop
 */
export async function DELETE(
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
  // Admin-only write: re-checked here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  if (!id || id.length > 255) {
    return NextResponse.json({ error: "Invalid desktop ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  try {
    const provider = await getProvider(dbIdentifier, workspace);
    await provider.deleteDesktop(id);

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "desktop_deleted", "desktop", id);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] Error deleting desktop ${id}: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
