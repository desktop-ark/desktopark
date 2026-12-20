"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

// Agent / relay machine-key management for Settings -> Connection. Talks to the
// admin-enforced /api/machine-keys routes (the server re-checks the admin role
// and workspace isolation on every call).

export type MachineKeyKind = "agent" | "relay";

export interface MachineKey {
  id: string;
  kind: MachineKeyKind;
  label: string;
  clusterId: string | null;
  relayEndpointId: string | null;
  relayLabel: string | null;
  keyPrefix: string;
  createdAt: string;
  createdBy: string | null;
  lastUsedAt: string | null;
}

export interface MachineKeyList {
  keys: MachineKey[];
  max: number;
  /** Public Ed25519 key relays verify with; null when the server isn't configured. */
  relayVerifyPublicKey: string | null;
}

export interface MintedMachineKey {
  id: string;
  key: string;
  kind: MachineKeyKind;
  relaySetup?: { relayId: string; verifyPublicKey: string | null };
  agentSetup?: { clusterId: string; workspace: string; dbIdentifier: string };
}

export type MachineKeyInput =
  | { kind: "agent"; label: string; clusterId: string }
  | { kind: "relay"; label: string; relayEndpointId: string };

export const machineKeyKeys = { all: ["machine-keys"] as const };

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Something went wrong");
  }
  return res.json();
}

export function useMachineKeys() {
  return useQuery({
    queryKey: machineKeyKeys.all,
    queryFn: () => fetchJson<MachineKeyList>("/api/machine-keys"),
  });
}

export function useCreateMachineKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: MachineKeyInput) =>
      fetchJson<MintedMachineKey>("/api/machine-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: machineKeyKeys.all }),
  });
}

export function useRevokeMachineKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => fetchJson(`/api/machine-keys/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: machineKeyKeys.all }),
  });
}
