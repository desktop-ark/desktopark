"use client";

import { useMutation } from "@tanstack/react-query";

interface CreateWorkspaceResponse {
  id: string;
  slug: string;
  dbIdentifier: string;
  name: string;
}

export function useCreateWorkspace() {
  return useMutation({
    mutationFn: async (name: string): Promise<CreateWorkspaceResponse> => {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to create workspace");
      }

      return res.json();
    },
  });
}
