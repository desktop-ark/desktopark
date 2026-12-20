// ============================================================================
// Azure discovery — SERVER-SIDE ONLY
//
// Everything needed to set a workspace up WITHOUT the customer typing a GUID.
//
// Once a Lighthouse delegation exists, our platform identity can already see
// the subscriptions it was delegated. So the connect flow is:
//   1. customer deploys the delegation (one portal click)
//   2. we list what we can now see  -> they pick from a dropdown
//   3. we list resource groups in it -> they pick or name a new one
//
// Plain REST rather than another SDK: these are three GETs, and @azure/arm-*
// packages are large enough that pulling two more in for this would not pay for
// itself in a serverless bundle.
// ============================================================================

import { getAccessToken, ARM_SCOPE } from "./azure-auth";
import type { TokenCredential } from "@azure/identity";
import { AZURE_LIMITS } from "@/lib/azure-limits";

const ARM_BASE = "https://management.azure.com";
const SUBSCRIPTIONS_API = "2022-12-01";
const RESOURCE_GROUPS_API = "2021-04-01";

export interface AzureSubscriptionSummary {
  subscriptionId: string;
  displayName: string;
  state: string;
  /** Present only for subscriptions reached through a Lighthouse delegation. */
  tenantId: string | null;
}

export interface AzureResourceGroupSummary {
  name: string;
  location: string;
}

interface ArmListResponse<T> {
  value?: T[];
  nextLink?: string;
}

/**
 * Follow ARM's nextLink pagination to completion.
 *
 * Bounded by a page ceiling that THROWS rather than returning a short list — a
 * silently truncated subscription list would show a customer a picker missing
 * the subscription they were looking for, which reads as "your product is
 * broken" rather than "we gave up early".
 */
async function armGetAll<T>(token: string, firstUrl: string, what: string): Promise<T[]> {
  const out: T[] = [];
  let url: string | undefined = firstUrl;
  let pages = 0;

  while (url) {
    pages++;
    if (pages > AZURE_LIMITS.MAX_DISCOVERY_PAGES) {
      throw new Error(
        `Azure ${what}: exceeded ${AZURE_LIMITS.MAX_DISCOVERY_PAGES} pages. Refusing to ` +
          `return a truncated list — raise the ceiling in lib/azure-limits.ts if real.`
      );
    }

    const res: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      // Body may carry an ARM error code worth having server-side; it is never
      // forwarded to the client.
      const body = await res.text().catch(() => "");
      throw new Error(`ARM ${what} request failed with ${res.status}: ${body.slice(0, 500)}`);
    }

    const page = (await res.json()) as ArmListResponse<T>;
    out.push(...(page.value ?? []));
    url = page.nextLink;
  }

  return out;
}

/**
 * Subscriptions our platform identity can currently see.
 *
 * Under Lighthouse this is exactly the set of customer subscriptions delegated
 * to us — so an empty result after a customer says "I deployed it" means the
 * delegation has not landed (or was scoped to a resource group rather than the
 * subscription), which is the single most useful thing to tell them.
 */
export async function listAzureSubscriptions(
  credential: TokenCredential
): Promise<AzureSubscriptionSummary[]> {
  console.log("[API CALL] Azure ARM - listing visible subscriptions");
  const token = await getAccessToken(credential, ARM_SCOPE);

  const raw = await armGetAll<{
    subscriptionId?: string;
    displayName?: string;
    state?: string;
    tenantId?: string;
  }>(token, `${ARM_BASE}/subscriptions?api-version=${SUBSCRIPTIONS_API}`, "subscriptions");

  const subs = raw
    .filter((s) => !!s.subscriptionId)
    .map((s) => ({
      subscriptionId: s.subscriptionId as string,
      displayName: s.displayName ?? (s.subscriptionId as string),
      state: s.state ?? "Unknown",
      tenantId: s.tenantId ?? null,
    }));

  console.log(`[API CALL] Azure ARM - subscriptions returned ${subs.length} row(s)`);
  return subs;
}

/** Resource groups in a subscription, for the connect-flow picker. */
export async function listAzureResourceGroups(
  credential: TokenCredential,
  subscriptionId: string
): Promise<AzureResourceGroupSummary[]> {
  console.log(`[API CALL] Azure ARM - listing resource groups in ${subscriptionId}`);
  const token = await getAccessToken(credential, ARM_SCOPE);

  const raw = await armGetAll<{ name?: string; location?: string }>(
    token,
    `${ARM_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}/resourcegroups?api-version=${RESOURCE_GROUPS_API}`,
    "resource groups"
  );

  const groups = raw
    .filter((g) => !!g.name)
    .map((g) => ({ name: g.name as string, location: g.location ?? "" }));

  console.log(`[API CALL] Azure ARM - resource groups returned ${groups.length} row(s)`);
  return groups;
}
