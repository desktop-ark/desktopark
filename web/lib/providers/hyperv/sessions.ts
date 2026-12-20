// ============================================================================
// VDI session presence — the GROUND-TRUTH "who's logged in" feed (SERVER-SIDE ONLY).
//
// The agent's session prober pulls the stalest desktops (pickStaleSessions), runs `quser`
// inside each guest, and pushes back who's actually signed in (applySessionResults). This
// module ONLY reads the desktop list to choose what to refresh and ONLY writes the three
// presence columns (logged_on_user / session_state / session_checked_at) — it starts no
// jobs and takes no action itself. Workspace + cluster scoped.
//
// WHAT THESE COLUMNS DRIVE. The probe answers exactly two questions, and both are about a
// LEASE — never about occupancy in general:
//
//   1. DID THEY GET IN? The first session seen on a leased desktop stamps login_confirmed_at
//      (below). That flips the lease from a reservation into a desktop in use, and it is what
//      decides the box's eventual ending: never confirmed → returned to the pool clean;
//      confirmed → deleted and re-cloned.
//   2. ARE THEY STILL USING IT? logged_on_user + session_idle_minutes drive the recycle sweep
//      (recycle-sweep.ts): signed off, or idle past the resume window → the lease ends.
//
// The broker no longer consults these AT ALL when handing out a desktop. The old occupancy
// veto — refusing to lease any box with a signed-in session — is gone; the lease itself is the
// occupancy record now, and a box that has been used never returns to the pool to be double-
// booked in the first place.
//
// FAILURE MODE IS "DO NOTHING". Every rule that reads these columns also requires the probe to
// be FRESH, so a dead prober (agent down, QGA wedged, Hyper-V where it never ran) leaves leases
// standing until their TTL rather than releasing desktops out from under working users. The
// cost of that safety: on a cluster with no prober, the lease TTL is the only thing that ever
// ends a lease.
// ============================================================================

import { query, executeCounted } from "@/lib/db";
import { VDI_MANAGED_VM_NAME_REGEX } from "@/lib/vdi-broker-limits";

export interface SessionContext {
  dbIdentifier: string;
  workspace: string;
}

export interface StaleTarget {
  vmId: string;
  desktopId: string;
}

/**
 * Pick the N desktops whose presence data is stalest (never-checked first), scoped to the
 * agent's cluster. Backed by idx_vdi_desktops_leased_stale.
 *
 * NULLS FIRST is load-bearing, not just tidy ordering: the broker clears session_checked_at on
 * every new lease, so a freshly-leased desktop sorts to the FRONT of this queue and is the next
 * box probed. That is what makes login confirmation arrive on the next probe cycle instead of
 * whenever the rolling rotation happens to reach it — with no push channel to build.
 *
 * LEASED DESKTOPS ONLY ('assigned'). The probe exists to answer two questions about a LEASE —
 * did this user get in, and are they still using it — so a desktop nobody has been given is not
 * a question we have. This is the practical half of dropping the occupancy veto: an 'available'
 * box is clean by construction (a used one is deleted, not returned to the pool), so who might
 * be signed into it does not change any decision. Out-of-band logins — direct-to-IP, Proxmox
 * console — are deliberately outside this system and are nobody's business to sweep up
 * automatically; an admin deletes those by hand.
 *
 * TWO MORE THINGS WE REFUSE TO PROBE, because probing is neither free nor invisible — it runs
 * `quser` INSIDE the guest via the guest agent:
 *
 *   - NOT OUR NAME (VDI_MANAGED_VM_NAME_REGEX). These clusters host the customer's own
 *     infrastructure. If a stray or imported pool row ever pointed at a domain controller,
 *     this is what stops us executing a script on it.
 *   - NOT POWERED ON (the same `powerState` stamp the broker leases on). An Off VM cannot
 *     answer, so each such probe is a guaranteed-failed guest exec that burns API calls and
 *     stamps 'unknown'.
 */
export async function pickStaleSessions(
  ctx: SessionContext,
  clusterId: string | null,
  limit: number
): Promise<StaleTarget[]> {
  const rows = await query<{ vm_id: string; desktop_id: string }>(
    `SELECT vm_id, id AS desktop_id
       FROM vdi_desktops
      WHERE workspace = $1::text AND deleted_at IS NULL
        AND ($2::text IS NULL OR cluster_id = $2::text)
        AND vm_id IS NOT NULL
        AND lifecycle_state = 'assigned'
        AND vm_name ~ $4::text
        AND provider_data->>'powerState' = 'Running'
      ORDER BY session_checked_at ASC NULLS FIRST
      LIMIT $3`,
    [ctx.workspace, clusterId, limit, VDI_MANAGED_VM_NAME_REGEX],
    ctx.dbIdentifier
  );
  return rows.map((r) => ({ vmId: r.vm_id, desktopId: r.desktop_id }));
}

export interface SessionResult {
  vmId: string;
  user: string | null; // null = nobody signed in (or probe returned no session)
  state: string; // 'Active' | 'Disc' | 'none' | 'unknown' | ...
  /**
   * Minutes the session has been idle, per quser. For a 'Disc' session this IS
   * time-since-disconnect — the number the recycle rule keys on. null = unknown (no session,
   * or an idle field we could not parse) and must never be treated as 0: "we don't know how
   * long they've been gone" has to block a recycle, not authorize one.
   */
  idleMinutes: number | null;
}

/**
 * Stamp a batch of probe results onto the desktops in ONE set-based UPDATE (no N+1). Matches
 * by vm_id within the workspace, SCOPED to the reporting cluster when given — critical for
 * Proxmox, where vm_id is a cluster-LOCAL VMID (two clusters can both have vmid 100); without
 * the cluster filter a result for "100" would stamp both. clusterId null → match by vm_id only
 * (Hyper-V GUIDs are globally unique, so it's a no-op there). Always advances session_checked_at
 * (even for 'none'/'unknown') so a probed desktop rotates to the back of the stalest queue.
 * Returns the number of rows updated (for the volume log).
 */
export async function applySessionResults(
  ctx: SessionContext,
  results: SessionResult[],
  clusterId: string | null = null
): Promise<number> {
  if (results.length === 0) return 0;
  const params: unknown[] = [ctx.workspace, clusterId];
  const tuples = results.map((r) => {
    params.push(r.vmId);
    const vi = params.length;
    params.push(r.user ?? null);
    const ui = params.length;
    params.push(r.state || "unknown");
    const si = params.length;
    params.push(r.idleMinutes ?? null);
    const ii = params.length;
    return `($${vi}::text, $${ui}::text, $${si}::text, $${ii}::int)`;
  });
  const updated = await executeCounted(
    `UPDATE vdi_desktops d
        SET logged_on_user = v.usr, session_state = v.state,
            session_idle_minutes = v.idle,
            -- LOGIN CONFIRMATION — the moment a lease stops being a reservation and becomes a
            -- desktop in use. Stamped the FIRST time the guest shows a session on a leased box
            -- (COALESCE keeps the original instant; a reconnect must not restamp it, or a user
            -- who reconnects daily would look freshly-arrived forever).
            --
            -- This is the sure-fire signal precisely because it comes from inside Windows. A
            -- relay pump opening only proves TCP reached 3389 — with NLA the credential exchange
            -- happens after that, so "connected" and "signed in" are genuinely different facts
            -- and only the guest knows the second one.
            --
            -- NOTE: we confirm on ANY session, not on a session matching the lease holder. The
            -- probe reports OS usernames and the lease holds an app identity (email); there is
            -- no reliable mapping between them today, so "somebody is signed in on the box we
            -- reserved for you" is as precise as this can honestly get.
            login_confirmed_at = CASE
              WHEN d.lifecycle_state = 'assigned' AND v.usr IS NOT NULL
                THEN COALESCE(d.login_confirmed_at, now())
              ELSE d.login_confirmed_at
            END,
            session_checked_at = now(), updated_at = now()
       FROM (VALUES ${tuples.join(", ")}) AS v(vm_id, usr, state, idle)
      WHERE d.workspace = $1::text AND d.vm_id = v.vm_id AND d.deleted_at IS NULL
        AND ($2::text IS NULL OR d.cluster_id = $2::text)
      RETURNING d.id`,
    params,
    ctx.dbIdentifier
  );
  console.log(
    `[API CALL] applySessionResults workspace=${ctx.workspace} results=${results.length} updated=${updated}`
  );
  return updated;
}
