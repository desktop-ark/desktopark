"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet } from "@/lib/api-client";
import { vdiPoolKeys } from "@/lib/hooks/use-vdi-pools";

// ============================================================================
// AD user provisioning hooks — create/disable the domain users that sign into
// VDI desktops, and list what we've provisioned (our action log). Creating a
// user ALSO entitles them to the chosen pools AND seeds their membership in each
// pool's AD grant group (the OS-logon right), all server-side in one call.
// ============================================================================

/** One provisioned user (vdi_ad_users action-log row — NON-authoritative, may be stale). */
export interface AdUser {
  sam: string;
  upn: string;
  displayName: string;
  status: string; // provisioning | provisioned | disabled | error
  userDn: string | null;
  errorMessage: string | null;
  createdBy: string;
  createdAt: string;
}

export interface CreateAdUserInput {
  sam: string;
  displayName: string;
  password: string;
  mustChangePassword: boolean;
  poolIds: string[];
}

export const adUserKeys = {
  all: ["adUsers"] as const,
  list: () => [...adUserKeys.all, "list"] as const,
};

/** Parse {error} out of a non-2xx response so the UI can show the server message. */
async function sendLike(url: string, method: "POST" | "DELETE", body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `API error (${res.status})`);
  }
  return res.json();
}

/** The workspace's provisioned users + their last provisioning outcome. Bounded server-side. */
export function useAdUsers(enabled = true) {
  return useQuery({
    queryKey: adUserKeys.list(),
    queryFn: async () => {
      const data = await apiGet<{ users: AdUser[] }>("/api/ad-users");
      return data.users;
    },
    enabled,
  });
}

/**
 * Create an AD user, entitle them to the chosen pools, and seed their grant-group
 * membership — one admin-gated call. Refreshes the user list AND the access view
 * (the new user shows up entitled immediately).
 */
export function useCreateAdUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAdUserInput) => sendLike("/api/ad-users", "POST", input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: adUserKeys.list() });
      qc.invalidateQueries({ queryKey: vdiPoolKeys.access() });
    },
  });
}

/** Soft-disable a provisioned user (AD userAccountControl 514 — recoverable, never deleted). */
export function useDisableAdUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sam: string) =>
      sendLike(`/api/ad-users/${encodeURIComponent(sam)}`, "DELETE"),
    onSuccess: () => qc.invalidateQueries({ queryKey: adUserKeys.list() }),
  });
}
