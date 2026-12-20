import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import type { Workspace } from "@/lib/types";

/** Workspaces the signed-in user belongs to (GET /api/workspaces — server-scoped
 *  to the caller's active memberships). Powers the header workspace switcher. */
export function useWorkspaces() {
  return useQuery({
    queryKey: ["workspaces"],
    queryFn: async () => {
      const res = await apiFetch<{ workspaces: Workspace[] }>("/api/workspaces");
      return res.workspaces;
    },
  });
}
