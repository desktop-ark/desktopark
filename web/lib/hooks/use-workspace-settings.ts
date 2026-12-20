"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet } from "@/lib/api-client";
import { desktopKeys } from "@/lib/hooks/use-desktops";

// ---------------------------------------------------------------------------
// Workspace settings (admin) — the LIVE values the server enforces, read from
// GET /api/workspace/settings rather than the JWT (which only refreshes at
// sign-in). Currently powers the VDI maintenance-mode switch on the Desktops
// page. Inherits the central react-query config: no retry, no auto-refetch.
// ---------------------------------------------------------------------------

export const workspaceSettingsKeys = {
  all: ["workspace-settings"] as const,
};

interface WorkspaceSettings {
  mfaRequired: boolean;
  vdiMaintenance: boolean;
}

/** Admin-only — gate `enabled` on the caller's role so members never fire a 403. */
export function useWorkspaceSettings(enabled = true) {
  return useQuery({
    queryKey: workspaceSettingsKeys.all,
    queryFn: () => apiGet<WorkspaceSettings>("/api/workspace/settings"),
    enabled,
  });
}

/** Flip workspace-wide VDI maintenance mode. Takes effect on the very next lease attempt. */
export function useSetVdiMaintenance() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (on: boolean) => {
      const res = await fetch("/api/workspace/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vdiMaintenance: on }),
      });
      if (!res.ok) throw new Error(`API error (${res.status})`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: workspaceSettingsKeys.all });
      // The desktop rows carry a server-stamped maintenance overlay (GET /api/desktops),
      // and the central react-query config never refetches on its own — without this, the
      // rows would keep saying "Available" until a manual Refresh.
      queryClient.invalidateQueries({ queryKey: desktopKeys.list() });
    },
  });
}
