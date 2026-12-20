import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { MAX_RELAY_ENDPOINTS_DISPLAY } from "@/lib/config";
import type { RelayEndpoint } from "@/lib/types";

/** Relay endpoints the signed-in user's workspace can tunnel through
 *  (GET /api/relays — server-filtered by workspace, enabled + priority order).
 *  Rarely changes, so it rides the central react-query staleness (no polling). */
export function useRelays() {
  return useQuery({
    queryKey: ["relays"],
    queryFn: async () => {
      const relays = await apiFetch<RelayEndpoint[]>("/api/relays");
      return relays.slice(0, MAX_RELAY_ENDPOINTS_DISPLAY);
    },
  });
}
