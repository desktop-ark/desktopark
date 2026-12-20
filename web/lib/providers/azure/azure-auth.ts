// ============================================================================
// Azure credential resolution — SERVER-SIDE ONLY
//
// Two ways a workspace can let us reach its Azure estate:
//
//   'lighthouse' (preferred) — the customer deployed an Azure Lighthouse
//       delegation granting OUR tenant scoped roles on THEIR subscription. We
//       authenticate as our own platform identity; nothing customer-specific is
//       stored. No secret of theirs ever touches our database, and they can see
//       and revoke the delegation from their own portal.
//
//   'service-principal' (fallback) — the customer created an app registration
//       and gave us its client secret. Kept because Lighthouse requires the
//       customer to be a subscription Owner, which not every buyer is, but it
//       means holding a credential that grants standing access to their
//       subscription. Treat it as the lesser option.
//
// ============================================================================

import { ClientSecretCredential, type TokenCredential } from "@azure/identity";
import type { AzureConnectionConfig } from "../types";

/**
 * LIGHTHOUSE IS OFF until workspace ownership of a subscription can be PROVEN.
 *
 * Lighthouse authenticates as OUR platform identity, which can reach EVERY
 * delegated customer subscription. Without a proof that the caller's workspace
 * owns the subscription it names, any user could create a workspace, save
 * another customer's subscription ID, and drive that customer's estate through
 * us (cross-tenant takeover). The planned proof: stamp a per-workspace nonce into
 * the delegation template (offer name/description) and require it in the
 * subscription's registrationDefinitions before saving or reading anything.
 *
 * Gates onboarding (save, verify-delegation, resource-groups) AND runtime
 * credential resolution, so a lighthouse row saved before this gate cannot keep
 * being used. Do NOT flip to true without that proof in place.
 */
export const LIGHTHOUSE_MODE_ENABLED = false;

/** ARM audience for token requests. */
export const ARM_SCOPE = "https://management.azure.com/.default";

/** Microsoft Graph audience — a SEPARATE consent from Lighthouse/ARM. */
export const GRAPH_SCOPE = "https://graph.microsoft.com/.default";

/**
 * DESKTOPARK'S OWN identity. Not a customer's — ours.
 *
 * This is ONE app registration in OUR tenant, set once when the app is deployed
 * and never changed again. Customer #1 and customer #500 both authenticate
 * through these exact same three values.
 *
 * Onboarding a customer adds NOTHING here: they deploy a Lighthouse delegation
 * that authorises this existing identity against their subscription, and all we
 * persist is which subscription/resource group/region to use (see
 * provider_connections.config_encrypted). No customer credential is ever stored,
 * and no redeploy is ever needed to add a customer.
 *
 * No defaults, no fallbacks: a half-configured identity would surface later as a
 * confusing 403 against a customer's subscription instead of an obvious error
 * here.
 */
export function getPlatformCredential(): TokenCredential {
  const tenantId = process.env.DESKTOPARK_AZURE_TENANT_ID;
  const clientId = process.env.DESKTOPARK_AZURE_CLIENT_ID;
  const clientSecret = process.env.DESKTOPARK_AZURE_CLIENT_SECRET;

  if (!tenantId) {
    throw new Error("DESKTOPARK_AZURE_TENANT_ID environment variable is not set");
  }
  if (!clientId) {
    throw new Error("DESKTOPARK_AZURE_CLIENT_ID environment variable is not set");
  }
  if (!clientSecret) {
    throw new Error("DESKTOPARK_AZURE_CLIENT_SECRET environment variable is not set");
  }

  return new ClientSecretCredential(tenantId, clientId, clientSecret);
}

/**
 * Build the credential for a workspace's Azure connection.
 *
 * authMode is REQUIRED — no default. Defaulting to Lighthouse silently handed a
 * row with a missing mode our platform identity (the most powerful credential we
 * hold); a missing mode is a broken row and must fail loudly instead.
 */
export function resolveAzureCredential(config: AzureConnectionConfig): TokenCredential {
  const mode = config.authMode;
  if (mode !== "lighthouse" && mode !== "service-principal") {
    throw new Error(`Azure connection has no valid authMode (got ${String(mode)})`);
  }

  if (mode === "lighthouse") {
    if (!LIGHTHOUSE_MODE_ENABLED) {
      throw new Error("Azure Lighthouse mode is disabled (LIGHTHOUSE_MODE_ENABLED) — refusing platform credential");
    }
    return getPlatformCredential();
  }

  const missing = (["tenantId", "clientId", "clientSecret"] as const).filter((k) => !config[k]);
  if (missing.length > 0) {
    throw new Error(
      `Azure service-principal connection is missing required field(s): ${missing.join(", ")}`
    );
  }

  return new ClientSecretCredential(
    config.tenantId as string,
    config.clientId as string,
    config.clientSecret as string
  );
}

/**
 * Fetch a bearer token for an audience.
 *
 * Used for the plain-REST calls (subscription and resource-group discovery,
 * Microsoft Graph) where pulling in another SDK would not earn its weight.
 */
export async function getAccessToken(
  credential: TokenCredential,
  scope: string = ARM_SCOPE
): Promise<string> {
  const token = await credential.getToken(scope);
  if (!token?.token) {
    throw new Error(`Failed to acquire an Azure access token for scope ${scope}`);
  }
  return token.token;
}
