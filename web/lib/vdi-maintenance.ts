// ============================================================================
// WORKSPACE-WIDE VDI MAINTENANCE MODE — one switch, read at connect time.
//
// Semantics (deliberately minimal): while ON, the broker hands out NO new
// desktops — and does nothing else. Existing leases are untouched: holders can
// still reconnect to their own box, live sessions keep running, the sweeps and
// the reconciler carry on exactly as before. Turning it off restores normal
// leasing instantly; there is no per-desktop state to unwind.
//
// Stored in the SYSTEM db (`workspaces.settings->>'vdiMaintenance'`, the same
// JSONB the mfaRequired toggle lives in) and READ LIVE on every lease attempt —
// never baked into the JWT like mfaRequired, because a maintenance flip must
// take effect on the next click, not on the next token refresh.
// ============================================================================

import { systemQueryOne } from "@/lib/db";

/**
 * Is this workspace's VDI in maintenance mode right now?
 *
 * FAILS OPEN (returns false) on a read error, loudly logged: this flag can only
 * REFUSE service, so the failure mode of an unreachable system DB must be
 * "leasing continues", never "maintenance flag unreadable → whole VDI down".
 */
export async function isVdiMaintenance(
  workspaceId: string | null | undefined
): Promise<boolean> {
  if (!workspaceId) return false;
  try {
    const row = await systemQueryOne<{ v: string | null }>(
      `SELECT settings->>'vdiMaintenance' AS v FROM workspaces WHERE id = $1`,
      [workspaceId]
    );
    return row?.v === "true";
  } catch (err) {
    console.error(
      `[API CALL] ${new Date().toISOString()} isVdiMaintenance read failed for workspace=${workspaceId} — treating as OFF (leasing continues): ${String(err)}`
    );
    return false;
  }
}
