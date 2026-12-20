// ============================================================================
// Desktop lifecycle vocabulary — shared between the modules that reason in SQL
// about "is this desktop still becoming available?".
//
// It lives in its own module because BOTH the reconciler (which counts in-flight
// desktops against min_ready / the concurrent-clone cap) and the snapshot ingest
// (which repairs or retires rows stuck in those states) have to mean exactly the
// same thing by it. A second copy of this list is a silent drift: add a state to
// one and the other keeps ignoring it, which is precisely how a desktop ends up
// counted by one code path and invisible to the other.
// ============================================================================

import { VDI_INVENTORY_GATHER_SLACK_SECONDS } from "@/lib/vdi-broker-limits";

/** Lifecycle states that mean "becoming available" — the in-flight set. */
export const INFLIGHT_STATES = [
  "pending",
  "cloning",
  "specializing",
  "joining",
  "preparing",
] as const;

/**
 * The same set as a SQL literal list, for use inside an IN (...) clause.
 * Interpolated into query text, never user input — the values are these consts.
 */
export const INFLIGHT_STATES_SQL = INFLIGHT_STATES.map((s) => `'${s}'`).join(",");

/**
 * "Does the AGENT see this desktop's VM?" — THE one predicate for that question.
 *
 * True when the row's NAME is in a cluster's stored inventory (hyperv_cluster_state.vms).
 * That column only ever holds the agent's last TRUSTWORTHY report: a partial / truncated /
 * zero-VM gather leaves it at its previous value (see applyHostSnapshot), so this predicate
 * follows the agent while it is healthy and freezes when it fails. No timers, no grace.
 *
 * Shared by everything that shows, counts or leases a desktop (listDesktops, the broker,
 * pool counts, the reconciler) so what an admin sees and what a user can get never
 * disagree. A second inline copy is how the pool card said "Ready 5" over an empty list.
 *
 * `d` is the vdi_desktops alias in the caller's query — a fixed identifier, never input.
 */
export function inAgentInventorySql(d: string): string {
  return `EXISTS (
    SELECT 1 FROM hyperv_cluster_state cs
     WHERE cs.workspace = ${d}.workspace
       AND COALESCE(cs.cluster_id, '') <> ''
       AND cs.vms @> jsonb_build_array(jsonb_build_object('name', ${d}.vm_name))
  )`;
}

/**
 * Settled rows the agent can NOT see: lifecycle says the desktop exists ('available' /
 * 'assigned') but its VM is absent from the inventory. They are never shown or leased;
 * pools count them as MISSING so the card states it instead of padding "Ready".
 *
 * They still HOLD their slot against the target on purpose: a fresh clone is marked
 * 'available' by completeJob BEFORE the next inventory names it, so auto-replacing every
 * absent row would re-clone each new desktop. Refilling is the Purge button's job.
 */
export function missingFromInventorySql(d: string): string {
  return `(${d}.lifecycle_state IN ('available','assigned') AND NOT ${inAgentInventorySql(d)}
           AND NOT ${settledSinceInventorySql(d)})`;
}

/**
 * Settled rows the agent can't see YET: they settled after (or within the gather slack
 * of) the agent's last TRUSTWORTHY inventory, so no report has had a chance to name them.
 * A fresh clone sits here between completeJob and the next snapshot. Counted as
 * "creating" — not "missing" — so the card never tells an admin to purge a desktop the
 * job log just reported as created. Never shown or leased (same as missing).
 *
 * Settle time = provider_data.lifecycleAt (every lifecycle writer stamps it); inventory
 * time = hyperv_cluster_state.vms_synced_at (bumped only when `vms` is overwritten).
 * A NULL vms_synced_at (column not populated yet) reads as epoch 0 → awaiting, which
 * self-heals on the next snapshot. Rows with no stamp read as 0 → missing (old rows).
 */
export function settledSinceInventorySql(d: string): string {
  return `(${d}.lifecycle_state IN ('available','assigned') AND NOT ${inAgentInventorySql(d)}
    AND COALESCE((${d}.provider_data->>'lifecycleAt')::bigint, 0)
        >= COALESCE((
             SELECT EXTRACT(EPOCH FROM MAX(cs.vms_synced_at))::bigint
               FROM hyperv_cluster_state cs
              WHERE cs.workspace = ${d}.workspace
                AND COALESCE(cs.cluster_id, '') <> ''
                AND (${d}.cluster_id IS NULL OR cs.cluster_id = ${d}.cluster_id)
           ), 0) - ${VDI_INVENTORY_GATHER_SLACK_SECONDS})`;
}

// ============================================================================
// Transition provenance — WHO last moved a desktop's lifecycle_state, and when.
//
// lifecycle_state has ~13 writers across 5 modules (reconciler, job queue, snapshot
// sync, broker, recycle sweep). That is three state machines sharing one column:
// provisioning (pending → … → available), occupancy (available ↔ assigned) and
// teardown (deleting). Splitting the column per writer was considered and rejected —
// it just moves the disagreement into a merge nobody owns.
//
// Instead the column stays single-source and every writer STAMPS ITSELF. Cost: one
// jsonb key. Payoff: "why is this row in this state?" is answerable from the row,
// instead of by reading five modules and guessing — which is exactly how a full day
// went on a phantom row nobody could attribute. Nothing reads this in a decision; it
// is a log written onto the row.
//
// The pattern is already proven here: `retiredBy` on the soft-delete paths is what let
// us tell a purge-retirement from a sync-retirement while debugging.
// ============================================================================

/** Every code path allowed to move lifecycle_state. Add here, never inline. */
export type LifecycleActor =
  | "reconciler" // materialized the row as 'pending'
  | "claim" // agent claimed the create job: pending → cloning
  | "job-complete" // create/delete job succeeded
  | "job-failed" // job hit max_attempts → 'error'
  | "zombie-sweep" // job stuck 'running' past the zombie window → 'error'
  | "snapshot-sync" // host report advanced a stranded row → 'available'
  | "broker-lease" // a user leased it → 'assigned'
  | "lease-lapsed" // reservation nobody signed into ended → 'available' (box still clean)
  | "lease-recycle" // a USED lease ended (signed off / idle / TTL) → 'deleting'
  // RETIRED 2026-07-28 and 2026-07-31, kept because old rows still carry these stamps and being
  // able to read one back later is the entire point of stamping. "recycle-sweep" was the
  // relay-reservation sweep (only ever saw remote users); "ground-truth-reclaim" was the partial
  // guest check that handled the logged-off case only; "guest-truth-sweep" merged those two;
  // "broker-release" predates the split between a lease that was never used (now 'lease-lapsed',
  // returned to the pool clean) and one that was (now 'lease-recycle', destroyed).
  | "recycle-sweep"
  | "ground-truth-reclaim"
  | "guest-truth-sweep"
  | "broker-release"
  | "admin-delete" // a human pressed delete
  | "purge"; // purge cleared a row with no VM

/**
 * SQL fragment stamping provenance into provider_data — use as:
 *   `provider_data = provider_data || ${lifecycleStamp("claim")},`
 *
 * Safe to interpolate: the argument is a member of the union above, never user input.
 * Merge (`||`) so it can never clobber powerState or the other keys on the blob.
 */
export function lifecycleStamp(actor: LifecycleActor): string {
  return `jsonb_build_object('lifecycleBy', '${actor}', 'lifecycleAt', EXTRACT(EPOCH FROM now())::bigint)`;
}
