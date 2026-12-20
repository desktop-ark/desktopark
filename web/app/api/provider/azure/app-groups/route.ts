import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { logApiResponse } from "@/lib/safe-data";

/**
 * GET /api/provider/azure/app-groups — list app groups
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);
  try {
    const provider = await getProvider(dbIdentifier, workspace);
    const ext = provider.getAzureExtensions?.();
    if (!ext) {
      return NextResponse.json({ error: "App groups not available for this provider" }, { status: 400 });
    }
    const groups = await ext.listAppGroups();
    logApiResponse("GET app groups", groups);
    return NextResponse.json(groups);
  } catch (error) {
    console.error(`[API CALL] Error fetching app groups: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
