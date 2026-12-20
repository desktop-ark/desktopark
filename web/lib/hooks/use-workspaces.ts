"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "next-auth/react";
import { useState } from "react";

export interface WorkspaceMembership {
  id: string;
  name: string;
  slug: string;
  role: string;
}

/**
 * List the current user's active workspace memberships (for the switcher).
 * `enabled` gates the fetch so we only hit the API when the switcher is opened —
 * no eager fetch on every page load. Uses the central React Query config
 * (no retry, infinite staleness), so the list is fetched once and cached.
 */
export function useWorkspaces(enabled: boolean = true) {
  return useQuery<WorkspaceMembership[]>({
    queryKey: ["workspaces"],
    enabled,
    queryFn: async () => {
      const res = await fetch("/api/workspaces");
      if (!res.ok) {
        throw new Error("Failed to load workspaces");
      }
      const data = await res.json();
      return (data.workspaces ?? []) as WorkspaceMembership[];
    },
  });
}

/**
 * Switch the active workspace.
 *
 * The chosen id is sent via the NextAuth session update — the JWT callback
 * re-validates that the user is an active member before honoring it (the client
 * is never trusted). Afterwards we drop ALL cached queries and hard-reload so
 * nothing cross-workspace can leak into the new view (same proven approach as
 * the `document` app — a full reload guarantees a clean slate).
 *
 * NOTE: on success the page reloads, so `switching` stays set until navigation.
 */
export function useSwitchWorkspace() {
  const { update } = useSession();
  const queryClient = useQueryClient();
  const [switching, setSwitching] = useState<string | null>(null);

  const switchWorkspace = async (workspaceId: string) => {
    setSwitching(workspaceId);
    try {
      await update({ switchWorkspaceId: workspaceId });
      queryClient.clear();
      window.location.reload();
    } catch (err) {
      console.error(`Failed to switch workspace: ${String(err)}`);
      setSwitching(null);
    }
  };

  return { switchWorkspace, switching };
}

/**
 * Rename a workspace (admin-only; enforced server-side against the target
 * workspace). On success the switcher list is invalidated so the new name shows.
 * If the renamed workspace is the CURRENT one, the caller should also refresh the
 * session so `session.workspaceName` stays in sync.
 */
export function useRenameWorkspace() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      workspaceId,
      name,
    }: {
      workspaceId: string;
      name: string;
    }): Promise<{ id: string; name: string }> => {
      const res = await fetch("/api/workspaces", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, name }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to rename workspace");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    },
  });
}
