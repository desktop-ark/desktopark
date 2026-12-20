import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace, requireAdminFromDb } from "@/app/api/auth/dostuff";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { getPlatformCredential, LIGHTHOUSE_MODE_ENABLED } from "@/lib/providers/azure/azure-auth";
import {
  listAzureSubscriptions,
  listAzureResourceGroups,
} from "@/lib/providers/azure/azure-discovery";
import { logApiResponse } from "@/lib/safe-data";

/**
 * GET /api/provider/azure/resource-groups?subscriptionId=...
 *
 * Onboarding step 3: populate the resource-group picker so the customer chooses
 * from a dropdown instead of typing a name they might get wrong.
 *
 * Runs before a provider_connections row exists, so it uses the platform
 * identity directly rather than getProvider().
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  // "Delegated to us" is NOT "owned by this workspace": any workspace could list
  // another customer's resource groups by naming their subscription. Refused until
  // ownership can be proven — see LIGHTHOUSE_MODE_ENABLED.
  if (!LIGHTHOUSE_MODE_ENABLED) {
    console.warn(`[API CALL] ${new Date().toISOString()} Azure resource-groups refused: Lighthouse mode disabled`);
    return NextResponse.json({ error: "Not available" }, { status: 501 });
  }

  const { workspace } = getDbParams(session);

  const verdict = await checkRateLimit("azureDiscovery", `azure-rgs:${workspace}`);
  if (!verdict.allowed) return rateLimitResponse(verdict);

  const subscriptionId = new URL(req.url).searchParams.get("subscriptionId")?.trim() ?? "";

  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!GUID.test(subscriptionId)) {
    return NextResponse.json({ error: "Invalid subscription ID" }, { status: 400 });
  }

  try {
    const credential = getPlatformCredential();

    // Re-check that this subscription is actually delegated to us before reading
    // anything out of it. Without this the endpoint would happily enumerate any
    // subscription our platform identity can reach, including another customer's
    // — client-side flow order is not an authorization control.
    const subscriptions = await listAzureSubscriptions(credential);
    const visible = subscriptions.some(
      (s) => s.subscriptionId.toLowerCase() === subscriptionId.toLowerCase()
    );
    if (!visible) {
      console.warn(
        `[API CALL] Azure resource-groups DENIED for workspace ${workspace}: subscription not delegated`
      );
      return NextResponse.json({ error: "Subscription not available" }, { status: 403 });
    }

    const groups = await listAzureResourceGroups(credential, subscriptionId);
    logApiResponse("GET azure resource groups", groups);
    return NextResponse.json(groups);
  } catch (error) {
    console.error(`[API CALL] Error listing Azure resource groups: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
