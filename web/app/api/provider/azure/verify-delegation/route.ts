import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace, requireAdminFromDb } from "@/app/api/auth/dostuff";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { getPlatformCredential, LIGHTHOUSE_MODE_ENABLED } from "@/lib/providers/azure/azure-auth";
import { listAzureSubscriptions } from "@/lib/providers/azure/azure-discovery";

/**
 * GET /api/provider/azure/verify-delegation?subscriptionId=...
 *
 * Onboarding step 2: confirm the customer's Azure Lighthouse delegation has
 * landed and that our platform identity can now reach the subscription they
 * named. Runs BEFORE any provider_connections row exists, so it deliberately
 * does not go through getProvider().
 *
 * WHY THE CALLER SUPPLIES THE SUBSCRIPTION ID INSTEAD OF PICKING FROM A LIST:
 * our platform identity can see EVERY delegated customer subscription. Returning
 * that list to whoever asks would leak our customer roster across workspaces. So
 * the caller names one subscription and we answer a single yes/no about it, which
 * is all the connect flow actually needs.
 *
 * (The zero-typing version — stamping a per-workspace nonce into the Lighthouse
 * offer name and filtering on it — is the eventual upgrade, but it costs a
 * per-subscription lookup and is not worth it before we have customers.)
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

  // Answering "is subscription X delegated to us?" for any X is cross-tenant recon
  // (existence + display name of another customer's subscription) until ownership
  // can be proven — see LIGHTHOUSE_MODE_ENABLED.
  if (!LIGHTHOUSE_MODE_ENABLED) {
    console.warn(`[API CALL] ${new Date().toISOString()} Azure verify-delegation refused: Lighthouse mode disabled`);
    return NextResponse.json({ error: "Not available" }, { status: 501 });
  }

  const { workspace } = getDbParams(session);

  const verdict = await checkRateLimit("azureDiscovery", `azure-verify:${workspace}`);
  if (!verdict.allowed) return rateLimitResponse(verdict);

  const subscriptionId = new URL(req.url).searchParams.get("subscriptionId")?.trim() ?? "";

  // Azure subscription IDs are GUIDs. Shape-check before spending an ARM call.
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!GUID.test(subscriptionId)) {
    return NextResponse.json({ error: "Invalid subscription ID" }, { status: 400 });
  }

  try {
    console.log(`[API CALL] Azure verify-delegation for workspace ${workspace}`);
    const credential = getPlatformCredential();
    const subscriptions = await listAzureSubscriptions(credential);

    const match = subscriptions.find(
      (s) => s.subscriptionId.toLowerCase() === subscriptionId.toLowerCase()
    );

    if (!match) {
      // Not an error condition — it is the expected answer while the customer is
      // still deploying. The message is the single most useful diagnostic in the
      // whole flow, so it is specific about what to check without revealing
      // anything about other subscriptions we can see.
      console.log(`[API CALL] Azure verify-delegation: subscription not visible to platform identity`);
      return NextResponse.json({
        delegated: false,
        reason:
          "We cannot see that subscription yet. Make sure the Lighthouse deployment finished, " +
          "and that it was applied to the subscription rather than a single resource group.",
      });
    }

    console.log(`[API CALL] Azure verify-delegation: OK (${match.displayName})`);
    return NextResponse.json({
      delegated: true,
      subscriptionId: match.subscriptionId,
      displayName: match.displayName,
      state: match.state,
    });
  } catch (error) {
    console.error(`[API CALL] Error verifying Azure delegation: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
