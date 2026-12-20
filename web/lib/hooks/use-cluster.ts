"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "next-auth/react";
import { apiGet } from "@/lib/api-client";

export interface ClusterNode {
  cluster?: string; // which cluster this node belongs to (multi-cluster grouping)
  name: string;
  state: string; // Up | Down | Paused | ...
  cpuPercent: number | null;
  totalMemMB: number | null;
  freeMemMB: number | null;
  totalDiskGB: number | null;
  freeDiskGB: number | null;
}

export interface ClusterVm {
  cluster?: string;
  vmId: string;
  name: string;
  state: string; // Running | Off | ...
  node: string;
  provisioned: boolean; // GUID maps to a desktop WE cloned (incl. soft-deleted) → deletable
  // Enriched snapshot fields (cheap/eager specs + live IP; null when not reported).
  ipAddress: string | null;
  memStartupMB: number | null; // configured startup RAM (static spec)
  processorCount: number | null; // configured vCPUs (static spec)
  creationTime: string | null; // when the VM was created (ISO) — powers the Age column
  updatedAt: string | null; // snapshot freshness: when the agent last observed this VM. One snapshot covers the whole cluster, so every row can show "updated Xm ago".
}

export interface ClusterVolume {
  cluster?: string;
  name: string;    // CSV name (cluster) or drive letter (standalone)
  path: string;    // friendly mount path (e.g. C:\ClusterStorage\Volume1)
  freeGB: number;
  sizeGB: number;
  pctFree: number;
}

export interface ClusterState {
  nodes: ClusterNode[];
  vms: ClusterVm[];
  volumes: ClusterVolume[];
  updatedAt: string | null;
}

/** Read-only cluster inventory (nodes + every VM on the cluster). */
export function useCluster(enabled = true) {
  // Key by the active workspace so switching can't show the prior workspace's snapshot.
  const { data: session } = useSession();
  return useQuery({
    queryKey: ["cluster", "state", session?.workspaceId ?? null],
    queryFn: () => apiGet<ClusterState>("/api/cluster"),
    enabled,
  });
}

/**
 * Delete a VM from the cluster inventory (removes the VM + its disks on the host).
 * Async: the agent runs the teardown on its next check-in, so the row lingers as
 * "deleting" until the next snapshot drops it — the caller tracks that locally and
 * the user hits Refresh to confirm. No auto-refetch here (no polling per policy).
 */
export function useDeleteClusterVm() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vmId: string) => {
      const res = await fetch(`/api/cluster/vms/${encodeURIComponent(vmId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `API error (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      // Metrics (if shown) may shift; the cluster list itself is snapshot-driven
      // so we don't force an immediate refetch that would just re-show the VM.
      queryClient.invalidateQueries({ queryKey: ["desktops", "metrics"] });
    },
  });
}
