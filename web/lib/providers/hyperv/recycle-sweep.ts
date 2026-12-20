// ============================================================================
// LEASE ENDINGS — SERVER-SIDE ONLY. The two ways a pooled desktop's lease finishes.
//
// THE WHOLE MODEL, in four lines:
//
//     available --[user picks a pool]--> leased (activation window)
//     leased    --[guest shows a session]--> in use
//     leased    --[nobody signed in, window elapsed]--> available   (RELEASE — box is clean)
//     in use    --[signed off, or idle past the window]--> delete   (reconciler re-clones)
//
// A lease is a RESERVATION, like a held DHCP address: it stops anyone else taking the desktop
// while its holder connects, and it has to end on its own if they never arrive. login_confirmed_at
// records which of the two endings applies, and it is the only new fact this model needs:
//
//   NULL     → leased but never signed into. The box was never touched, so it goes straight back
//              to 'available'. Deleting it would spend a full clone cycle (storage, clone slot,
//              specialize, domain join) rebuilding something identical to what we already have.
//   NOT NULL → leased AND used. Someone's session and profile are on it, so it is DELETED and
//              re-cloned. A used desktop is NEVER returned to the pool — which is precisely what
//              makes the old occupancy veto unnecessary: an 'available' box is clean by
//              construction, so there is nothing to double-book.
//
// WHAT DECIDES: the guest probe, and only the guest probe. Not the relay, not the client, not our
// own record of a disconnect. A relay pump opening proves TCP reached 3389 — under NLA the
// credential exchange happens after that, so "connected" and "signed in" are different facts and
// only Windows knows the second one.
//
// EVERY GUEST RULE REQUIRES A FRESH PROBE, so a dead prober degrades to "do nothing" and leases
// stand until their TTL. The alternative — reading "no data" as "nobody is signed in" — would
// release every working user's desktop at the activation window. The TTL backstop below is what
// still ends leases on a cluster with no prober at all (Hyper-V today).
//
// SAFETY on the DELETE path — four independent gates, because this is the only code path that
// destroys a VM without a human pointing at one, and these clusters host the customer's own
// infrastructure (domain controllers, CAs, golden-image masters, the nodes themselves):
//
//   1. PROVENANCE — a live, pool-managed vdi_desktops row in a POOLED pool. "We cloned this."
//   2. NAME SHAPE — vm_name matches VDI_MANAGED_VM_NAME_REGEX (ARK-xxxxx). Catches what
//      provenance cannot: a pool row whose name is not ours. Refusals are LOGGED, never silently
//      filtered.
//   3. POWERED ON — an Off box is never recycled on guest evidence (its last probe predates
//      the shutdown). The ONE exception is the lease-TTL backstop: a used box whose holder
//      shut Windows down stays 'assigned' + Off, and the TTL is its only exit.
//   4. LIVE-NAME VERIFY, in the agent — it re-reads the VM at that vmid and refuses unless the
//      live name matches, because a VMID can be recycled onto an unrelated guest.
//
// Set-based throughout: one read, one batched flip, one batched job insert. No per-row queries.
// ============================================================================

import { query } from "@/lib/db";
import { lifecycleStamp } from "./lifecycle";
import {
  VDI_GROUND_TRUTH_FRESH_MINUTES,
  VDI_GROUND_TRUTH_RECLAIM_MAX_PER_TICK,
  VDI_IDLE_RECYCLE_MINUTES,
  VDI_LEASE_ACTIVATION_MINUTES,
  VDI_MANAGED_VM_NAME_REGEX,
} from "@/lib/vdi-broker-limits";

export interface RecycleSweepContext {
  dbIdentifier: string;
  workspace: string;
}

/** The columns a delete_desktop job needs. vm_name is REQUIRED — the agent verifies it. */
export interface DeletableDesktop {
  id: string;
  vm_id: string;
  vm_name: string;
  cluster_id: string | null;
  pool_id: string | null;
}

/**
 * Batch-enqueue one delete_desktop job per desktop. Shared by the recycle sweep and the broker's
 * release path so "a used desktop is destroyed, not reused" is implemented exactly once.
 *
 * The caller must ALREADY have flipped these rows to 'deleting' — the flip is the CAS that claims
 * them, this is only the work order. Idempotency-keyed, so a retried sweep cannot double-enqueue.
 */
export async function enqueueDesktopDeletes(
  ctx: RecycleSweepContext,
  desktops: DeletableDesktop[],
  reason: string
): Promise<void> {
  if (desktops.length === 0) return;
  const ts = new Date().toISOString();
  const jParams: unknown[] = [ctx.workspace];
  const jClauses = desktops.map((d) => {
    // vmName is REQUIRED on any destroy: the agent verifies the live VM's name against it before
    // tearing anything down, because a VMID can have been recycled onto an unrelated guest since
    // we stored it. Omit it and the agent refuses the job.
    const payload = JSON.stringify({ vmId: d.vm_id, vmName: d.vm_name });
    jParams.push(d.cluster_id);
    const cl = jParams.length;
    jParams.push(d.pool_id);
    const po = jParams.length;
    jParams.push(d.id);
    const di = jParams.length;
    jParams.push(`delete_desktop:${reason}:${d.id}:${ts}`);
    const key = jParams.length;
    jParams.push(payload);
    const pay = jParams.length;
    return `($1, 'delete_desktop', $${cl}, $${po}, $${di}, $${key}, $${pay}::jsonb)`;
  });
  await query(
    `INSERT INTO vdi_provisioning_jobs
       (workspace, job_type, cluster_id, pool_id, desktop_id, idempotency_key, payload)
     VALUES ${jClauses.join(", ")}
     ON CONFLICT (workspace, idempotency_key) DO NOTHING`,
    jParams,
    ctx.dbIdentifier
  );
}

/**
 * ENDING 1 — RESERVATION LAPSED. A lease nobody ever signed into goes back to the pool.
 *
 * Covers every way a connect can fail to become a login: the client crashed, the user changed
 * their mind, the RDP handshake failed, credentials were rejected, the VM never finished booting.
 * All of them look identical from here and all have the same right answer, because the desktop
 * was never touched: return it, do not destroy it.
 *
 * THREE TRIGGERS, and only the first needs guest evidence:
 *   (A) A FRESH probe ran and found nobody, and the activation window has elapsed. Positive
 *       evidence — we asked Windows and it said nobody is signed in.
 *   (B) The lease simply expired (TTL). No probe required. Safe precisely because the box is
 *       pristine: the worst case is handing a clean desktop back to the pool slightly early. It
 *       is also what keeps a no-prober cluster (Hyper-V) from leaking its pool into stuck leases.
 *   (C) THE LEASE HAS NO HOLDER — assigned, but assigned_os_username IS NULL. Released
 *       immediately: no window, no probe, no waiting.
 *
 *       This one is not a timeout, it is a repair. Ownership is matched on the Windows account,
 *       and NULL matches nobody — so the holder can never reconnect to it and no one else can
 *       ever claim it. The desktop is unreachable capacity for the full 24h TTL, and every
 *       connect attempt against it fails with a confusing BUSY naming a holder that doesn't
 *       exist. Nothing about that improves by waiting, so the row is fixed on sight.
 *
 *       Where it comes from: leases taken before assigned_os_username existed, and any future
 *       write that sets 'assigned' without recording who for. A backfill can't reach these —
 *       there is no record anywhere of who the desktop was meant for.
 *
 * Presence columns are cleared along with the lease. A leftover logged_on_user from the previous
 * holder would instantly "confirm" the NEXT lease on this box and mark a clean desktop as used.
 */
export async function releaseUnactivatedLeases(
  ctx: RecycleSweepContext,
  clusterId?: string | null
): Promise<number> {
  const ts = new Date().toISOString();
  const released = await query<{ vm_name: string }>(
    `UPDATE vdi_desktops d
        SET lifecycle_state = 'available',
            assigned_user_email = NULL, assigned_os_username = NULL, assigned_at = NULL, lease_expires_at = NULL,
            login_confirmed_at = NULL,
            logged_on_user = NULL, session_state = NULL, session_idle_minutes = NULL,
            session_checked_at = NULL,
            -- Sticky-reconnect hint. The WINDOWS account, not the email: the broker's
            -- "prefer my own previous box" ORDER BY compares this column against the
            -- normalized os username, so an email written here would never match anyone.
            last_user_email = d.assigned_os_username,
            provider_data = provider_data || ${lifecycleStamp("lease-lapsed")},
            updated_at = now()
       FROM vdi_pools p
      WHERE p.id = d.pool_id
        AND p.deleted_at IS NULL
        -- pooled only. A personal (1:1) desktop is assigned permanently and has no TTL; its
        -- holder not being signed in right now is not a reason to take it away from them.
        AND p.assignment_model = 'pooled'
        AND d.workspace = $1
        AND ($2::text IS NULL OR d.cluster_id IS NULL OR d.cluster_id = $2::text)
        AND d.lifecycle_state = 'assigned'
        AND d.deleted_at IS NULL
        AND d.pool_id IS NOT NULL
        -- NEVER SIGNED IN. The whole basis for returning rather than destroying it.
        AND d.login_confirmed_at IS NULL
        AND (
          -- (A) probe says nobody home, and we have waited out the activation window
          (
            d.assigned_at IS NOT NULL
            AND d.assigned_at < now() - make_interval(mins => $3)
            AND d.session_checked_at IS NOT NULL
            AND d.session_checked_at > now() - make_interval(mins => $4)
            AND d.logged_on_user IS NULL
          )
          -- (B) TTL backstop — no guest evidence needed (see the note above)
          OR (d.lease_expires_at IS NOT NULL AND d.lease_expires_at < now())
          -- (C) ORPHANED LEASE — assigned to nobody. Matches no user, so it can never be
          -- reconnected to and never re-claimed: stranded until repaired. Immediate.
          OR d.assigned_os_username IS NULL
        )
      RETURNING d.vm_name`,
    [
      ctx.workspace,
      clusterId ?? null,
      VDI_LEASE_ACTIVATION_MINUTES,
      VDI_GROUND_TRUTH_FRESH_MINUTES,
    ],
    ctx.dbIdentifier
  );
  if (released.length > 0) {
    console.log(
      `[API CALL] ${ts} lease-lapsed workspace=${ctx.workspace} cluster=${clusterId ?? "-"} ` +
        `released=${released.length} (${released.map((d) => d.vm_name).join(",")})`
    );
  }
  return released.length;
}

/**
 * ENDING 2 — DESKTOP FINISHED WITH. A lease that WAS signed into ends, and the desktop is
 * destroyed so the pool re-clones a clean one. The user's FILES are safe (profiles live on the
 * profile server); only the stale open-apps session is lost.
 *
 * TWO TRIGGERS from the guest, plus the TTL backstop:
 *   (A) SIGNED OFF — a fresh probe finds no session at all on a box we know was used. They are
 *       done; there is nothing to preserve.
 *   (B) IDLE PAST THE RESUME WINDOW — measured inside the guest, for ANY session state. State is
 *       deliberately not consulted: 'Active' means a session is attached to a display, not that a
 *       human is present, and a console login left signed in reports Active indefinitely. Idle
 *       time answers "has anyone touched this?" for both states. The cost, stated plainly: an
 *       attached-but-input-idle session (a long render, a wall dashboard) is destroyed at the
 *       threshold, so VDI_IDLE_RECYCLE_MINUTES is the only lever protecting it.
 *   (C) LEASE TTL — the box was used and the lease ran out with the guest telling us nothing.
 *       Deleting is the safe ending here: returning a used desktop to the pool is the one thing
 *       this model must never do.
 *
 * We DELETE; we do not reset in place. target_size is what refills the slot, so there is no
 * separate recycle path to keep in step and no box is ever handed over in a used state.
 */
export async function recycleFinishedLeases(
  ctx: RecycleSweepContext,
  clusterId?: string | null
): Promise<number> {
  const ts = new Date().toISOString();

  // (1) One query, the whole rule table. `reason` rides along so the log can say WHY each box
  //     died — when this destroys someone's desktop, "which rule fired" is the first question.
  const candidates = await query<
    DeletableDesktop & { reason: string; name_ok: boolean }
  >(
    `SELECT d.id, d.vm_id, d.vm_name, d.cluster_id, d.pool_id,
            -- Name-shape guard, SELECTED rather than filtered in WHERE (see the partition
            -- below): a row that satisfies every rule but is not named like one of our clones
            -- must be REPORTED, not silently skipped.
            (d.vm_name ~ $6::text) AS name_ok,
            CASE
              WHEN d.lease_expires_at IS NOT NULL AND d.lease_expires_at < now()
                THEN 'lease-expired'
              WHEN d.logged_on_user IS NULL THEN 'signed-off'
              ELSE 'idle-' || lower(coalesce(d.session_state, '?'))
                   || '(' || coalesce(d.session_idle_minutes::text, '?') || 'm)'
            END AS reason
       FROM vdi_desktops d
       JOIN vdi_pools p ON p.id = d.pool_id AND p.deleted_at IS NULL
      WHERE d.workspace = $1
        AND ($2::text IS NULL OR d.cluster_id IS NULL OR d.cluster_id = $2::text)
        AND p.assignment_model = 'pooled'
        AND d.deleted_at IS NULL
        AND d.pool_id IS NOT NULL
        AND d.vm_id IS NOT NULL
        AND d.lifecycle_state = 'assigned'
        -- IT WAS ACTUALLY USED. Without this the sweep could destroy a box whose holder is
        -- still mid-connect; with it, an unconfirmed lease can only ever be RELEASED.
        AND d.login_confirmed_at IS NOT NULL
        AND (
          -- (A)+(B) guest evidence — RUNNING boxes only. An Off box is unprobeable, so its
          -- last probe describes the time before shutdown and must not be acted on. The
          -- FRESH-probe predicate wraps both rules so neither can fire on stale data: no
          -- probe / stale probe = we do not know what is happening inside that VM, and we
          -- never destroy on "don't know".
          (
            d.provider_data->>'powerState' = 'Running'
            AND d.session_checked_at IS NOT NULL
            AND d.session_checked_at > now() - make_interval(mins => $3)
            AND (
              d.logged_on_user IS NULL
              OR (d.session_idle_minutes IS NOT NULL AND d.session_idle_minutes >= $4)
            )
          )
          -- (C) TTL backstop — ANY power state, deliberately. A holder who shuts Windows down
          -- from the Start menu leaves the box Off while still 'assigned'; requiring Running
          -- here stranded that box forever (the lease expired but the sweep could never fire).
          -- Off does not weaken any safety gate: provenance, the name guard, and the agent's
          -- live-name verify all still apply, and deleting an Off VM is the tamest delete
          -- there is.
          OR (d.lease_expires_at IS NOT NULL AND d.lease_expires_at < now())
        )
      ORDER BY d.session_checked_at ASC
      LIMIT $5`,
    [
      ctx.workspace,
      clusterId ?? null,
      VDI_GROUND_TRUTH_FRESH_MINUTES,
      VDI_IDLE_RECYCLE_MINUTES,
      VDI_GROUND_TRUTH_RECLAIM_MAX_PER_TICK,
      VDI_MANAGED_VM_NAME_REGEX,
    ],
    ctx.dbIdentifier
  );
  if (candidates.length === 0) return 0;

  // (2) NAME-SHAPE GATE. Refusals are logged LOUDLY rather than filtered away: if
  //     VDI_VM_NAME_PREFIX ever changes, every older desktop stops matching and recycling stops
  //     for them — a silent filter would present that as "nothing to recycle" forever.
  const eligible = candidates.filter((c) => c.name_ok);
  const refused = candidates.filter((c) => !c.name_ok);
  if (refused.length > 0) {
    console.error(
      `[API CALL] ${ts} lease-recycle REFUSED ${refused.length} row(s) on the name guard ` +
        `(matched a rule but vm_name is not ${VDI_MANAGED_VM_NAME_REGEX} — a pool row pointing ` +
        `at a VM we did not create, or the name convention changed): ` +
        refused.map((d) => `${d.vm_name}:${d.reason}`).join(",")
    );
  }
  if (eligible.length === 0) return 0;

  // (3) Batch-flip to 'deleting'. Still gated on 'assigned' so a lease that ended and was
  //     re-granted in the milliseconds since the read cannot be destroyed under its new holder.
  const params: unknown[] = [ctx.workspace, VDI_MANAGED_VM_NAME_REGEX];
  const ids = eligible.map((c) => {
    params.push(c.id);
    return `$${params.length}::uuid`;
  });
  const flipped = await query<DeletableDesktop>(
    `UPDATE vdi_desktops d
        SET lifecycle_state = 'deleting',
            assigned_user_email = NULL, assigned_os_username = NULL, assigned_at = NULL, lease_expires_at = NULL,
            provider_data = provider_data || ${lifecycleStamp("lease-recycle")},
            updated_at = now()
      WHERE d.id IN (${ids.join(", ")})
        AND d.workspace = $1
        AND d.lifecycle_state = 'assigned'
        AND d.login_confirmed_at IS NOT NULL
        AND d.pool_id IS NOT NULL
        AND d.vm_id IS NOT NULL
        AND d.deleted_at IS NULL
        -- Re-asserted at the moment of the write: this UPDATE is what commits a VM to
        -- destruction, so the guards belong on it too, not only on the read. Same power rule
        -- as the read: Running, OR an expired lease (the TTL branch may recycle an Off box).
        AND d.vm_name ~ $2::text
        AND (d.provider_data->>'powerState' = 'Running'
             OR (d.lease_expires_at IS NOT NULL AND d.lease_expires_at < now()))
      RETURNING d.id, d.vm_id, d.vm_name, d.cluster_id, d.pool_id`,
    params,
    ctx.dbIdentifier
  );
  if (flipped.length === 0) return 0;

  await enqueueDesktopDeletes(ctx, flipped, "lease-recycle");

  // Log the VM NAME and the rule that ended it. This destroys desktops people were signed into;
  // if it ever fires wrongly, this line is the only record of what it took.
  const why = new Map(candidates.map((c) => [c.id, c.reason]));
  console.log(
    `[API CALL] ${ts} lease-recycle workspace=${ctx.workspace} cluster=${clusterId ?? "-"} ` +
      `recycled=${flipped.length} (${flipped
        .map((d) => `${d.vm_name}:${why.get(d.id) ?? "?"}`)
        .join(",")})`
  );
  return flipped.length;
}

/**
 * Run both lease endings for a cluster. Called once per agent reconcile check-in.
 *
 * Release runs FIRST so a lapsed reservation is back in the pool before the same tick's
 * provisioning decisions look at capacity — a returned desktop should be counted as available
 * immediately, not one tick later.
 */
export async function sweepLeases(
  ctx: RecycleSweepContext,
  clusterId?: string | null
): Promise<{ released: number; recycled: number }> {
  const released = await releaseUnactivatedLeases(ctx, clusterId);
  const recycled = await recycleFinishedLeases(ctx, clusterId);
  return { released, recycled };
}
