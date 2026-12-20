import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { DESKTOP_REFRESH_INTERVAL_MS, MAX_DESKTOPS_DISPLAY } from "@/lib/config";
import type { Desktop } from "@/lib/types";

/** The desktops this user's workspace entitles them to (server-filtered). */
export function useDesktops() {
  return useQuery({
    queryKey: ["desktops"],
    queryFn: () =>
      apiFetch<Desktop[]>(`/api/desktops?limit=${MAX_DESKTOPS_DISPLAY}`),
    refetchInterval: DESKTOP_REFRESH_INTERVAL_MS,
  });
}
