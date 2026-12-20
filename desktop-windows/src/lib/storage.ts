// ============================================================================
// Local persistence for launcher prefs + recent usernames (localStorage).
// No credentials are ever stored — only the non-sensitive toggle choices and
// the usernames typed (for quick re-entry).
// ============================================================================
import {
  DEFAULT_PREFS,
  LauncherPrefs,
  MAX_RECENT_USERS,
  ACTIVE_WORKSPACE_STORAGE_KEY,
  ADVANCED_MODES_STORAGE_KEY,
  PREFS_STORAGE_KEY,
  RECENT_USERS_STORAGE_KEY,
  RELAY_SELECTION_STORAGE_KEY,
} from "./config";

export function loadPrefs(): LauncherPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    // Spread over the defaults so a missing/renamed key can't produce undefined.
    return { ...DEFAULT_PREFS, ...parsed };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: LauncherPrefs): void {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable — non-fatal */
  }
}

export function loadRecentUsers(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_USERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT_USERS)
      : [];
  } catch {
    return [];
  }
}

/** Move `username` to the front of the recents list and persist; returns it. */
export function rememberUser(username: string): string[] {
  const u = username.trim();
  if (!u) return loadRecentUsers();
  const next = [u, ...loadRecentUsers().filter((x) => x !== u)].slice(0, MAX_RECENT_USERS);
  try {
    localStorage.setItem(RECENT_USERS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable — non-fatal */
  }
  return next;
}

// Saved connection PROFILES used to live here in localStorage. They now live
// server-side in workspace_members.preferences (see hooks/use-profiles.ts), so
// they survive a reinstall and follow the user to another machine — localStorage
// is both per-device and per-origin (dev and the installed app don't share it).

/** The user's chosen relay endpoint id, or null for Auto (server default).
 *  Read at connect time by both mint paths; the server re-validates it. */
export function loadRelaySelection(): string | null {
  try {
    const raw = localStorage.getItem(RELAY_SELECTION_STORAGE_KEY);
    return raw && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export function saveRelaySelection(relayEndpointId: string | null): void {
  try {
    if (relayEndpointId) localStorage.setItem(RELAY_SELECTION_STORAGE_KEY, relayEndpointId);
    else localStorage.removeItem(RELAY_SELECTION_STORAGE_KEY);
  } catch {
    /* storage unavailable — non-fatal */
  }
}

/** Whether the manual Direct/Relay connect tabs are revealed on this device.
 *  Hidden by default — normal users get the pool-only UI; the invisible
 *  right-edge hotspot toggles it (see QuickConnect). UI-gating only. */
export function loadAdvancedModes(): boolean {
  try {
    return localStorage.getItem(ADVANCED_MODES_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveAdvancedModes(revealed: boolean): void {
  try {
    if (revealed) localStorage.setItem(ADVANCED_MODES_STORAGE_KEY, "1");
    else localStorage.removeItem(ADVANCED_MODES_STORAGE_KEY);
  } catch {
    /* storage unavailable — non-fatal */
  }
}

/** The active workspace id (sent as X-Workspace-Id), or null for the token default. */
export function loadActiveWorkspace(): string | null {
  try {
    const raw = localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    return raw && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export function saveActiveWorkspace(workspaceId: string | null): void {
  try {
    if (workspaceId) localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, workspaceId);
    else localStorage.removeItem(ACTIVE_WORKSPACE_STORAGE_KEY);
  } catch {
    /* storage unavailable — non-fatal */
  }
}
