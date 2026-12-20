import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";

/**
 * DELETE /api/desktops/apps/:id — unpublish an app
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

  const { id } = await params;
  if (!id || id.length > 255) {
    return NextResponse.json({ error: "Invalid app ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  try {
    const provider = await getProvider(dbIdentifier, workspace);

    if (!provider.getCapabilities().canPublishApps) {
      return NextResponse.json({ error: "App management not supported by this provider" }, { status: 400 });
    }

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "app_deleted", "app", id);

    // Delegate to provider-specific API for now
    return NextResponse.json({ error: "Use provider-specific API for app deletion" }, { status: 501 });
  } catch (error) {
    console.error(`[API CALL] Error deleting app ${id}: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
