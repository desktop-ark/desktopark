"use client";

import { useQuery } from "@tanstack/react-query";
import { useSession } from "next-auth/react";
import { apiGet } from "@/lib/api-client";

/** One cluster the agent has checked in for this workspace, plus its heartbeat. */
export interface ClusterSummary {
  clusterId: string;
  clusterName: string;
  nodeCount: number;
  lastSeenAt: string; // ISO — last agent check-in; goes stale when the agent is down
}

/**
 * The clusters (agents) registered for this workspace. Powers the offline banner.
 * Uses the central React Query config (no retry, no polling) — fetched on mount, so
 * the banner reflects heartbeat as of load; the banner component adds a local clock
 * tick to re-evaluate staleness WITHOUT any network poll (per the no-poll policy).
 */
export function useClusters(enabled = true) {
  // Partition the cache by the active workspace so a switch can NEVER surface the
  // prior workspace's clusters (defence-in-depth beyond the switcher's clear+reload).
  // The API is already workspace-scoped server-side; this keeps the client honest too.
  const { data: session } = useSession();
  return useQuery({
    queryKey: ["clusters", "list", session?.workspaceId ?? null],
    queryFn: () => apiGet<ClusterSummary[]>("/api/clusters"),
    enabled,
  });
}
