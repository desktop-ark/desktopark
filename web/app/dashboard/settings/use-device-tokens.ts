"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

// Device (appliance) token management for Settings -> Connection. Talks to the
// admin-enforced /api/devices/tokens routes — the server re-checks the admin
// role, the workspace_id isolation, and the TOTP step-up on every write.

export interface DeviceToken {
  id: string;
  deviceLabel: string;
  createdAt: string;
  createdBy: string | null;
  lastUsedAt: string | null;
}

export interface DeviceTokenList {
  tokens: DeviceToken[];
  max: number;
}

/** Mint response. `expiresAt` is always null — device tokens never expire. */
export interface MintedDeviceToken {
  token: string;
  expiresAt: string | null;
}

export const deviceTokenKeys = { all: ["device-tokens"] as const };

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Something went wrong");
  }
  return res.json();
}

export function useDeviceTokens() {
  return useQuery({
    queryKey: deviceTokenKeys.all,
    queryFn: () => fetchJson<DeviceTokenList>("/api/devices/tokens"),
  });
}

export function useCreateDeviceToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { deviceLabel: string; totpCode: string }) =>
      fetchJson<MintedDeviceToken>("/api/devices/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: deviceTokenKeys.all }),
  });
}

export function useRevokeDeviceToken() {
  const qc = useQueryClient();
  return useMutation({
    // TOTP travels in the body — never the URL, which lands in access logs.
    mutationFn: ({ id, totpCode }: { id: string; totpCode: string }) =>
      fetchJson(`/api/devices/tokens/${id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ totpCode }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: deviceTokenKeys.all }),
  });
}
