"use client";

import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiGet } from "@/lib/api-client";
import type {
  Desktop,
  DesktopSession,
  ProviderApp,
  ProviderMetrics,
  ProviderCapabilities,
  CreateDesktopParams,
  AwsBundle,
  AwsDirectory,
  AwsWorkspaceImage,
  AzureHostPool,
  AzureGalleryImage,
} from "@/lib/providers/types";

// ---------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------

export const desktopKeys = {
  all: ["desktops"] as const,
  list: () => [...desktopKeys.all, "list"] as const,
  detail: (id: string) => [...desktopKeys.all, "detail", id] as const,
  sessions: () => [...desktopKeys.all, "sessions"] as const,
  apps: () => [...desktopKeys.all, "apps"] as const,
  metrics: () => [...desktopKeys.all, "metrics"] as const,
  capabilities: () => [...desktopKeys.all, "capabilities"] as const,
  connection: () => [...desktopKeys.all, "connection"] as const,
};

// ---------------------------------------------------------------------------
// Fetcher helper
// ---------------------------------------------------------------------------

// Route reads through the centralized circuit-breaking client so a failing
// endpoint can never loop-hammer the shared DB gateway (see lib/api-client.ts).
async function fetchApi<T>(url: string): Promise<T> {
  return apiGet<T>(url);
}

// ---------------------------------------------------------------------------
// Query hooks
// ---------------------------------------------------------------------------

export function useDesktops() {
  return useQuery({
    queryKey: desktopKeys.list(),
    queryFn: () => fetchApi<Desktop[]>("/api/desktops"),
  });
}

export function useDesktop(id: string) {
  return useQuery({
    queryKey: desktopKeys.detail(id),
    queryFn: () => fetchApi<Desktop>(`/api/desktops/${encodeURIComponent(id)}`),
    enabled: !!id,
  });
}

export function useSessions() {
  // No polling — inherits the central config (fetch once, no auto-refire).
  return useQuery({
    queryKey: desktopKeys.sessions(),
    queryFn: () => fetchApi<DesktopSession[]>("/api/desktops/sessions"),
  });
}

export function useApps() {
  return useQuery({
    queryKey: desktopKeys.apps(),
    queryFn: () => fetchApi<ProviderApp[]>("/api/desktops/apps"),
  });
}

export function useMetrics() {
  return useQuery({
    queryKey: desktopKeys.metrics(),
    queryFn: () => fetchApi<ProviderMetrics>("/api/desktops/metrics"),
  });
}

interface CapabilitiesResponse extends ProviderCapabilities {
  configured: boolean;
}

export function useCapabilities() {
  return useQuery({
    queryKey: desktopKeys.capabilities(),
    queryFn: () => fetchApi<CapabilitiesResponse>("/api/desktops/capabilities"),
  });
}

export function useConnection() {
  return useQuery({
    queryKey: desktopKeys.connection(),
    queryFn: () => fetchApi<Record<string, unknown>>("/api/desktops/connection"),
  });
}

// ---------------------------------------------------------------------------
// Mutation hooks
// ---------------------------------------------------------------------------

export function useCreateDesktop() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: CreateDesktopParams) => {
      const res = await fetch("/api/desktops", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error(`API error (${res.status})`);
      return res.json() as Promise<Desktop>;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: desktopKeys.list() });
      queryClient.invalidateQueries({ queryKey: desktopKeys.metrics() });
    },
  });
}

// Bounded list refresh — NOT a poll loop. After a command we do a few spaced one-shot
// refetches to catch the job finishing: the `busy` flag clears and the REAL power state
// (which the agent OBSERVED via Get-VM on job-result, or the next snapshot) shows up.
// Cost is O(clicks), never O(time × users). No status is ever guessed.
const POWER_REFRESH_DELAYS_MS = [4000, 12000, 30000];

function scheduleDesktopRefresh(queryClient: QueryClient) {
  POWER_REFRESH_DELAYS_MS.forEach((ms) =>
    setTimeout(() => queryClient.invalidateQueries({ queryKey: desktopKeys.list() }), ms)
  );
}

// Shared power-mutation factory. NO optimistic status — we never DEDUCE state from
// "a command was issued". Issuing a command just enqueues a job; the row immediately
// reads `busy` from the server (it now has a queued job) which LOCKS it in the UI. The
// desktop's status only ever changes from an OBSERVATION (agent Get-VM / snapshot). The
// bounded refresh catches the job finishing.
function usePowerMutation(action: "start" | "stop") {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/desktops/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(`API error (${res.status})`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: desktopKeys.metrics() });
      // Refetch now so the row shows `busy` (locked), then a couple more to catch the
      // job completing + the real observed status. Not a poll loop.
      queryClient.invalidateQueries({ queryKey: desktopKeys.list() });
      scheduleDesktopRefresh(queryClient);
    },
  });
}

export function useStartDesktop() {
  return usePowerMutation("start");
}

export function useStopDesktop() {
  return usePowerMutation("stop");
}

export function useDeleteDesktop() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/desktops/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error(`API error (${res.status})`);
    },
    onSuccess: (_data, id) => {
      // Delete is ASYNC — the API only enqueued a job the on-prem agent runs on
      // its next check-in. So DON'T drop the row (it would just reappear on the
      // next list refetch, which is what looked like "delete failed"). Instead
      // mark it "deleting" locally so it stays visible in a clear in-progress
      // state; the server already persisted lifecycle_state='deleting', so a
      // manual refresh shows the same thing. The row disappears for real once the
      // agent confirms and completeJob soft-deletes it. No list refetch here.
      queryClient.setQueryData<Desktop[]>(desktopKeys.list(), (prev) =>
        prev
          ? prev.map((d) =>
              d.id === id ? { ...d, status: "deleting", enabled: false } : d
            )
          : prev
      );
      // Metrics is a tiny aggregate that genuinely changes on delete — cheap to refresh.
      queryClient.invalidateQueries({ queryKey: desktopKeys.metrics() });
    },
  });
}

// ---------------------------------------------------------------------------
// Provider-specific query keys
// ---------------------------------------------------------------------------

export const awsKeys = {
  bundles: () => ["aws", "bundles"] as const,
  directories: () => ["aws", "directories"] as const,
  images: () => ["aws", "images"] as const,
};

export const azureKeys = {
  hostPools: () => ["azure", "hostPools"] as const,
  galleryImages: () => ["azure", "galleryImages"] as const,
};

// ---------------------------------------------------------------------------
// AWS-specific hooks
// ---------------------------------------------------------------------------

export function useAwsBundles() {
  return useQuery({
    queryKey: awsKeys.bundles(),
    queryFn: () => fetchApi<AwsBundle[]>("/api/provider/aws/bundles"),
  });
}

export function useAwsDirectories() {
  return useQuery({
    queryKey: awsKeys.directories(),
    queryFn: () => fetchApi<AwsDirectory[]>("/api/provider/aws/directories"),
  });
}

export function useAwsImages() {
  return useQuery({
    queryKey: awsKeys.images(),
    queryFn: () => fetchApi<AwsWorkspaceImage[]>("/api/provider/aws/images"),
  });
}

export function useCreateAwsImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { workspaceId: string; name: string; description: string }) => {
      const res = await fetch("/api/provider/aws/images", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error(`API error (${res.status})`);
      return res.json() as Promise<AwsWorkspaceImage>;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: awsKeys.images() });
    },
  });
}

// ---------------------------------------------------------------------------
// Azure-specific hooks
// ---------------------------------------------------------------------------

export function useAzureHostPools() {
  return useQuery({
    queryKey: azureKeys.hostPools(),
    queryFn: () => fetchApi<AzureHostPool[]>("/api/provider/azure/host-pools"),
  });
}

export function useAzureGalleryImages() {
  return useQuery({
    queryKey: azureKeys.galleryImages(),
    queryFn: () => fetchApi<AzureGalleryImage[]>("/api/provider/azure/images"),
  });
}
