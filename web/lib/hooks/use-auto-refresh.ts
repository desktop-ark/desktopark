"use client";

import { useEffect, useRef } from "react";
import { VDI_DASHBOARD_AUTO_REFRESH_MS } from "@/lib/vdi-broker-limits";

/**
 * ONE page-level auto-refresh timer (never per-hook refetchInterval). Calls `refresh`:
 *   - once on MOUNT — our React Query default is staleTime: Infinity, so switching back to
 *     a tab otherwise shows the cached list until the first interval tick (the "Activity
 *     says done but Desktops is stale" bug);
 *   - when the browser tab becomes VISIBLE again (ticks are skipped while hidden);
 *   - every VDI_DASHBOARD_AUTO_REFRESH_MS, skipped while hidden or a fetch is in flight
 *     (`busy`), so it can't stack requests.
 * Refs keep the interval stable across renders instead of re-arming it. 0 = off.
 */
export function useAutoRefresh(refresh: () => void, busy: boolean): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (VDI_DASHBOARD_AUTO_REFRESH_MS <= 0) return;
    const tick = () => {
      if (document.hidden || busyRef.current) return;
      refreshRef.current();
    };
    tick(); // on mount / tab switch
    const onVisible = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    const id = setInterval(tick, VDI_DASHBOARD_AUTO_REFRESH_MS);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
}
