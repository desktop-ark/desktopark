import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider, getConfiguredProviderType } from "@/lib/providers/factory";

/**
 * GET /api/desktops/capabilities — provider capabilities (drives UI visibility)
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
    // A workspace with no provider_connections row has not been set up yet, and
    // must be reported as such. getProvider() would happily fall back to Hyper-V
    // here, which made every brand-new workspace present as a configured Hyper-V
    // workspace with an empty desktop list instead of offering a provider choice.
    const configuredProvider = await getConfiguredProviderType(dbIdentifier, workspace);
    if (!configuredProvider) {
      console.log(`[API CALL] workspace ${workspace} has no provider configured — first-run state`);
      return NextResponse.json({ configured: false, providerType: null });
    }

    const provider = await getProvider(dbIdentifier, workspace);
    const capabilities = provider.getCapabilities();
    return NextResponse.json({ configured: true, ...capabilities });
  } catch (error) {
    console.error(`[API CALL] Error fetching capabilities: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
