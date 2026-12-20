import { useQuery } from "@tanstack/react-query";
import { apiFetch, apiMutate } from "@/lib/api";
import { DESKTOP_REFRESH_INTERVAL_MS } from "@/lib/config";
import type { EntitledPool, LeaseResult } from "@/lib/types";

/**
 * The pools the given WINDOWS account is entitled to.
 *
 * Entitlement is keyed on the Windows sign-in name, not the OAuth email that
 * authenticates the call, so the account has to be passed explicitly — it comes
 * from the one-time desktop sign-in (use-windows-identity). The server resolves
 * the real entitlement set; results are cached per account so switching users
 * re-queries rather than showing the previous person's pools.
 *
 * Disabled until an account is known: with no username there is no entitlement
 * identity and the request would just 400.
 */
export function usePools(osUsername: string) {
  return useQuery({
    queryKey: ["pools", osUsername],
    queryFn: () =>
      apiFetch<EntitledPool[]>(`/api/pools/mine?username=${encodeURIComponent(osUsername)}`),
    enabled: osUsername.length > 0,
    // Entitlement is granted by an admin in the web app, so this list goes stale from the
    // OUTSIDE — nothing the client does can predict it. The key includes the username, so
    // switching accounts always fetches fresh; but for the SAME account the app-wide
    // staleTime: Infinity means a newly granted pool would not appear until this interval
    // fires. That is why the UI carries an explicit Refresh (see pool-list.tsx) instead of a
    // shorter poll: one deliberate click beats every client in the fleet re-asking on a timer.
    refetchInterval: DESKTOP_REFRESH_INTERVAL_MS,
  });
}

/**
 * Lease a desktop from a pool. The broker enforces entitlement + capacity and
 * assigns a ready desktop, returning its id + name for the connect step.
 *
 * The Windows account goes with the request because entitlement is keyed on it, not on the
 * OAuth identity that authenticates the call. Sending it is not what makes this safe — the
 * server validates and re-checks it against vdi_pool_members — it is simply the identity the
 * check needs. Without it the lease is refused rather than allowed.
 */
export function leasePool(poolId: string, osUsername: string): Promise<LeaseResult> {
  return apiMutate<LeaseResult>(`/api/pools/${poolId}/lease`, "POST", {
    username: osUsername,
  });
}
