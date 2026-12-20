import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiMutate } from "@/lib/api";
import { DEFAULT_PREFS, RDP_DEFAULT_PORT, type Profile } from "@/lib/config";
import type { SavedMachine, UserPreferences } from "@/lib/types";

// ============================================================================
// Saved connection profiles, stored SERVER-SIDE in workspace_members.preferences
// (GET/PATCH /api/user/preferences) rather than localStorage.
//
// Why the move: localStorage is per-origin AND per-device, so profiles saved in
// `npm run dev` (http://localhost:1420) never appear in the installed app
// (tauri://localhost), a reinstall can wipe the WebView2 data folder with them,
// and they never follow the user to a second machine.
//
// The list is SHARED with the web Quick Connect — same `savedMachines` key. Two
// consequences the code below has to respect:
//
//   1. The web stores VNC entries too. This client only shows `protocol: "rdp"`,
//      but every write sends back the FULL list, so a save here must never drop
//      the user's VNC entries.
//   2. Web-only fields (decodeMode, vncUsername, …) are preserved on update by
//      spreading the existing entry rather than rebuilding it from scratch.
//
// Passwords are never part of a profile, here or on the server.
// ============================================================================

const PREFS_QUERY_KEY = ["user-preferences"] as const;

/** Server entry -> the launcher's Profile shape. */
function toProfile(m: SavedMachine): Profile {
  return {
    id: m.id,
    alias: m.alias,
    // Profiles written by the web carry no transport; relay is the safe reading
    // (it works from anywhere, Direct needs LAN routing).
    connectionMode: m.connectionMode ?? "relay",
    host: m.host,
    port: m.port ?? RDP_DEFAULT_PORT,
    username: m.rdpUsername ?? "",
    // Spread over defaults so an entry saved by the web (no prefs at all) or by
    // an older client (missing a newer key) still yields a complete object.
    prefs: { ...DEFAULT_PREFS, ...(m.prefs ?? {}) },
  };
}

/** Profile -> server entry, preserving any web-only fields already on it. */
function toSavedMachine(p: Profile, existing?: SavedMachine): SavedMachine {
  return {
    ...existing,
    id: p.id,
    alias: p.alias,
    protocol: "rdp",
    host: p.host,
    port: p.port,
    rdpUsername: p.username,
    connectionMode: p.connectionMode ?? "relay",
    prefs: p.prefs,
  };
}

export function useProfiles() {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: PREFS_QUERY_KEY,
    queryFn: () => apiFetch<{ preferences: UserPreferences }>("/api/user/preferences"),
  });

  // The FULL server list, including entries this client doesn't render. Every
  // write is derived from this so nothing the web owns gets clobbered.
  const machines = useMemo<SavedMachine[]>(
    () => query.data?.preferences?.savedMachines ?? [],
    [query.data]
  );

  const profiles = useMemo<Profile[]>(
    () => machines.filter((m) => m.protocol === "rdp").map(toProfile),
    [machines]
  );

  const write = useMutation({
    mutationFn: (next: SavedMachine[]) =>
      apiMutate<{ updated: boolean }>("/api/user/preferences", "PATCH", {
        savedMachines: next,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PREFS_QUERY_KEY }),
  });

  /** Insert or update one profile, leaving every other entry untouched. */
  const saveProfile = (p: Profile) => {
    const existing = machines.find((m) => m.id === p.id);
    const entry = toSavedMachine(p, existing);
    const next = existing
      ? machines.map((m) => (m.id === p.id ? entry : m))
      : [...machines, entry];
    return write.mutateAsync(next);
  };

  const deleteProfile = (id: string) =>
    write.mutateAsync(machines.filter((m) => m.id !== id));

  return {
    profiles,
    isLoading: query.isLoading,
    loadError: query.error,
    saveProfile,
    deleteProfile,
    isSaving: write.isPending,
    saveError: write.error,
  };
}
