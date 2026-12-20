"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

// Workspace member queries/mutations. Lives under dashboard/settings because
// member management is now surfaced solely in Settings → Members. Talks to the
// admin-enforced /api/admin/members routes (server does the real-time admin gate).

export interface Member {
  id: string;
  user_email: string;
  role: string;
  status: string;
  joined_at: string | null;
  invited_by: string | null;
}

export const memberKeys = {
  members: ["members"] as const,
};

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Something went wrong");
  }
  return res.json();
}

export function useMembers() {
  return useQuery({
    queryKey: memberKeys.members,
    queryFn: () =>
      fetchJson<{ members: Member[] }>("/api/admin/members").then((r) => r.members),
  });
}

export function useInviteMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { email: string; role: string }) =>
      fetchJson("/api/admin/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: memberKeys.members });
    },
  });
}

export function useChangeRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: string }) =>
      fetchJson(`/api/admin/members/${memberId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: memberKeys.members });
    },
  });
}

export function useRemoveMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (memberId: string) =>
      fetchJson(`/api/admin/members/${memberId}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: memberKeys.members });
    },
  });
}
