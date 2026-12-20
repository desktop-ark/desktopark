"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

// Relay-endpoint management for Settings -> Connection. Talks to the
// admin-enforced /api/relays routes (the server does the real-time admin gate
// + workspace_id isolation on every call).

export interface RelayAdmin {
  id: string;
  label: string;
  wssBaseUrl: string;
  region: string | null;
  priority: number;
  isDefault: boolean;
  enabled: boolean;
  guacUrl: string | null;
  bridgeUrl: string | null;
  /** 'eddsa' = per-workspace keys; 'legacy-hs256' = old shared secret (upgrade only). */
  tokenMode: "eddsa" | "legacy-hs256";
}

export interface RelayInput {
  label: string;
  wssBaseUrl: string;
  region?: string | null;
  priority?: number;
  isDefault?: boolean;
  enabled?: boolean;
  guacUrl?: string | null;
  bridgeUrl?: string | null;
  /** Create: either mode. Update: only "eddsa" (a one-way upgrade; the server enforces it). */
  tokenMode?: "eddsa" | "legacy-hs256";
}

export const relayKeys = { admin: ["relays", "admin"] as const };

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Something went wrong");
  }
  return res.json();
}

export function useRelaysAdmin() {
  return useQuery({
    queryKey: relayKeys.admin,
    queryFn: () => fetchJson<RelayAdmin[]>("/api/relays?manage=1"),
  });
}

export function useCreateRelay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: RelayInput) =>
      fetchJson("/api/relays", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: relayKeys.admin }),
  });
}

export function useUpdateRelay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }: { id: string } & Partial<RelayInput>) =>
      fetchJson(`/api/relays/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: relayKeys.admin }),
  });
}

export function useDeleteRelay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => fetchJson(`/api/relays/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: relayKeys.admin }),
  });
}
