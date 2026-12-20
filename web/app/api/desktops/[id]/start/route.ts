import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, requireWorkspace, requireAdminFromDb } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";

/**
 * POST /api/desktops/:id/start — start a desktop
 */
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

    if (!provider.getCapabilities().canStartStop) {
      return NextResponse.json({ error: "Start/stop not supported by this provider" }, { status: 400 });
    }

    await provider.startDesktop(id);

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "desktop_started", "desktop", id);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] Error starting desktop ${id}: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
