"use client";

import { useQuery } from "@tanstack/react-query";
import { apiGet } from "@/lib/api-client";

// The Activity/Jobs view — what's happening (queued/running/succeeded/failed),
// separate from the desktop list (which is observed state). Read-only.

export interface VdiJob {
  id: string;
  jobType: string; // create_desktop | delete_desktop | delete_vm | start_vm | stop_vm | ...
  state: string; // queued | running | succeeded | failed | canceled
  clusterId: string | null;
  attempts: number;
  maxAttempts: number;
  priority: number;
  lastError: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  target: string | null; // the desktop/VM name
}

export const jobKeys = {
  all: ["jobs"] as const,
  list: () => [...jobKeys.all, "list"] as const,
};

/**
 * Recent jobs for the workspace. NO polling (central config) — the Activity tab is the
 * only consumer, and it MOUNTS only while you're on it (the page conditionally renders it),
 * so `refetchOnMount: "always"` gives exactly one fresh fetch each time you land on the tab.
 * Otherwise it's refresh-on-demand (the tab's Refresh button calls refetch()). No interval,
 * no window-focus refetch → never more than one in-flight, nothing stacks.
 */
export function useJobs(enabled = true) {
  return useQuery({
    queryKey: jobKeys.list(),
    queryFn: async () => {
      const data = await apiGet<{ jobs: VdiJob[] }>("/api/jobs");
      return data.jobs;
    },
    refetchOnMount: "always",
    enabled,
  });
}
