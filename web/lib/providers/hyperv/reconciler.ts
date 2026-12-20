// ============================================================================
// VDI reconciler — DECISION half of Layer 3 (SERVER-SIDE ONLY)
//
// Compares a pool's desired state (target_size) against its actual
// desktop counts, and materializes the gap as 'pending' desktop rows + queued
// `create_desktop` jobs in vdi_provisioning_jobs. It runs NO PowerShell — the
// in-network Go executor consumes those jobs and does the real diff-clone, then
// advances each desktop pending -> cloning -> ... -> available.
//
// Triggered per-pool by Azure Service Bus (one message per pool). Pure DB, so
// it reuses the same gateway + helpers as the rest of the webapp.
//
// Concurrency: count and insert are separate statements (no gateway txn), but
// the batch insert uses ON CONFLICT against uq_vdi_desktops_pool_name, so two
// reconcile ticks racing on the same pool can never double-create a slot —
// duplicates collapse, and any under-create self-corrects on the next tick.
//
// ATOMICITY (why the desktop row + its job are ONE statement): they used to be two
// consecutive INSERTs. Anything that killed the request in between — gateway error,
// serverless timeout, a hand-run cleanup — left a 'pending' desktop row with NO job
// behind it. Nothing owned that row: no job to claim, nothing for the zombie sweep to
// expire (it only reaps jobs), no error state. It just sat there counting toward the
// pool's total, so a pool one desktop short reported "Target met" forever. Both writes
// now ride in a single data-modifying-CTE statement (one implicit transaction). Rows
// already stranded by the old path are repaired by the snapshot's ground-truth sync,
// which resolves them against the live host inventory instead of re-deriving intent.
//
// No loops of DB calls: the state counts are ONE aggregate query, and the
// desktop + job creation are ONE batched multi-row INSERT each (N is bounded by
// VDI_RECONCILE_MAX_CREATE_PER_TICK).
// ============================================================================

import { randomBytes } from "crypto";
import { query, queryOne, parseJsonbColumn } from "@/lib/db";
import {
  VDI_CHECKIN_MAX_POOLS,
  VDI_CREATE_DESKTOP_MAX_ATTEMPTS,
  VDI_INFLIGHT_STALL_MINUTES,
  VDI_VM_NAME_PREFIX,
  VDI_VM_NAME_CODE_LENGTH,
} from "@/lib/vdi-broker-limits";
import { decideProvision, type ProvisionReason } from "@/lib/vdi-provision-decision";
import {
  INFLIGHT_STATES_SQL,
  lifecycleStamp,
  inAgentInventorySql,
  missingFromInventorySql,
  settledSinceInventorySql,
} from "./lifecycle";
import {
  poolProvisionInputs,
  clusterCapacityByCluster,
  provisionInputsFor,
  type ClusterCapacity,
  type VmSpec,
} from "./pools";
import { sendWake } from "@/lib/servicebus";

export interface ReconcileContext {
  dbIdentifier: string;
  workspace: string;
}

// The decision vocabulary lives in lib/vdi-provision-decision.ts (shared with the UI
// + the agent log); "not_found" is the one reason only the reconciler can reach.
export type ReconcileSkip = ProvisionReason | "not_found";

export interface PoolReconcileResult {
  poolId: string;
  poolName: string; // human name — a UUID is useless in the agent log
  ready: number; // available now
  inflight: number; // becoming available (pending/cloning/specializing/joining/preparing)
  total: number; // live + in-flight (excludes deleting/error)
  target: number; // the pool's VM budget; 0 = provisions nothing
  created: number; // 'pending' desktops materialized this tick
  createdNames: string[];
  /** ALWAYS set — why this pool did (or did not) clone on this tick. */
  reason: ReconcileSkip;
  /** Admin-facing sentence for the same. Logged by the agent, rendered by the UI. */
  message: string;
  skipped?: ReconcileSkip; // set only when created === 0 (kept for existing callers)
}

interface PoolDesiredRow {
  id: string;
  name: string;
  enabled_int: number;
  image_version: number;
  min_ready: number;
  target_size: number;
  cluster_id: string | null;
  vm_spec: unknown;
  proxmox_template_vmid: number | null; // set → Proxmox pool (distinct wake queue)
}

interface StateCountsRow {
  ready: number;
  inflight: number;
  /** in-flight past the stall grace with NO queued/running job — see decideProvision */
  stalled: number;
  /** settled rows the agent's inventory doesn't name — they hold slots until purged */
  missing: number;
  total: number;
}

// States that count as "becoming available".
// Shared with the snapshot ingest (lib/providers/hyperv/lifecycle.ts) so the set the
// reconciler COUNTS as in-flight and the set the snapshot REPAIRS can never drift apart.
const INFLIGHT_STATES = INFLIGHT_STATES_SQL;

// ---------------------------------------------------------------------------
// VM names — a short, FRIENDLY LABEL, system generated: ARK- + 5 random chars.
//
// THE NAME IS NOT AN IDENTITY. Identity is the hypervisor's own handle — the GUID on
// Hyper-V, vmid + name on Proxmox (vmid alone recycles). Nothing should ever JOIN a
// desktop row to a live VM by name; where that still happens it is a bug being carried,
// not a design.
//
// Two things were removed here on 2026-07-28, both consequences of treating the label as
// an identity:
//
//   - The admin-typed `naming_pattern`. There is one correct convention, so offering a
//     text box was a footgun with no upside.
//   - The sequential {n:03} counter it supported. That allocated "the lowest index not
//     currently in use" from this pool's LIVE rows, which makes name reuse a FEATURE:
//     retire a row and its name goes to the next clone. The old retire pass soft-deleted
//     ARK-013 while its VM kept running, the next tick reissued ARK-013, and New-VHD
//     failed because ARK-013.vhdx was already on the CSV.
//
// Crockford base32: digits + A-Z minus I/L/O/U → no 0/O or 1/I/L ambiguity in logs.
// 32 divides 256 evenly, so (byte % 32) is unbiased. The DB unique index
// (uq_vdi_desktops_ws_name) keeps names unambiguous; a rare retry costs nothing.
// ---------------------------------------------------------------------------

const VM_NAME_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // 32 chars, no I/L/O/U

function newVmName(): string {
  const bytes = randomBytes(VDI_VM_NAME_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < VDI_VM_NAME_CODE_LENGTH; i++) {
    code += VM_NAME_ALPHABET[bytes[i] % VM_NAME_ALPHABET.length];
  }
  return VDI_VM_NAME_PREFIX + code;
}

/** `count` DISTINCT names — dedup WITHIN the batch; the DB unique index is the
 *  cross-existing backstop. Bounded attempts so a freak run of dupes can't loop. */
function newVmNames(count: number): string[] {
  const names = new Set<string>();
  for (let i = 0; names.size < count && i < count * 10; i++) names.add(newVmName());
  return [...names];
}

// ---------------------------------------------------------------------------
// Materialize — the ONE way a desktop slot comes into existence.
//
// The 'pending' desktop rows AND their create_desktop jobs are written by a SINGLE
// statement (data-modifying CTEs = one implicit transaction), so it is impossible to
// end up with a desktop row that has no job. That split is what produced the phantom
// "Creating 1" that pinned a pool at "Target met" with nothing on the host.
//
// Still race-safe: ON CONFLICT DO NOTHING against uq_vdi_desktops_pool_name /
// uq_vdi_desktops_ws_name collapses a duplicate name from a concurrent tick, and the
// job's stable idempotency key ('create_desktop:<desktopId>') collapses a duplicate job.
// Returns the rows that were actually created (a shortfall = a name collision).
// ---------------------------------------------------------------------------

interface MaterializeInput {
  poolId: string;
  names: string[];
  imageVersion: number;
  clusterId: string | null;
  vmSpec: VmSpec;
}

async function materializeDesktops(
  ctx: ReconcileContext,
  input: MaterializeInput
): Promise<Array<{ id: string; vm_name: string }>> {
  if (input.names.length === 0) return [];
  // Every param is explicitly cast: the DB gateway is asyncpg, which deduces a
  // parameter's type per USE and 500s on a mismatch when the same $N feeds two
  // different column types (see db-gateway notes in completeJob).
  const params: unknown[] = [
    ctx.workspace, // $1 text
    input.poolId, // $2 uuid
    input.imageVersion, // $3 int
    input.clusterId, // $4 text (nullable)
    JSON.stringify(input.vmSpec ?? {}), // $5 jsonb
    VDI_CREATE_DESKTOP_MAX_ATTEMPTS, // $6 int — low: a failed clone re-clones from scratch
  ];
  const valueRows = input.names.map((name) => {
    params.push(name);
    return `($1::text, $2::uuid, $${params.length}::text, 'pending', $3::int, $4::text, ${lifecycleStamp("reconciler")})`;
  });

  return query<{ id: string; vm_name: string }>(
    // Cross-workspace name guard: linked workspaces (lib/workspace-links.ts) clone onto
    // the SAME cluster from the same ARK-xxxxx space, and desktops bind to VMs BY NAME.
    // A name already live in ANY workspace, or already present on this workspace's
    // cluster snapshot (which includes the host's VMs), is skipped — the shortfall is
    // re-tried with fresh names on the next tick, exactly like a unique-index collision.
    `WITH ins AS (
       INSERT INTO vdi_desktops
         (workspace, pool_id, vm_name, lifecycle_state, image_version, cluster_id, provider_data)
       SELECT v.workspace, v.pool_id, v.vm_name, v.lifecycle_state, v.image_version, v.cluster_id, v.provider_data
         FROM (VALUES ${valueRows.join(", ")})
              AS v(workspace, pool_id, vm_name, lifecycle_state, image_version, cluster_id, provider_data)
        WHERE NOT EXISTS (
                SELECT 1 FROM vdi_desktops x
                 WHERE x.vm_name = v.vm_name AND x.deleted_at IS NULL AND x.workspace <> v.workspace)
          AND NOT EXISTS (
                SELECT 1 FROM hyperv_cluster_state cs
                 WHERE cs.workspace = v.workspace
                   AND cs.vms @> jsonb_build_array(jsonb_build_object('name', v.vm_name)))
       ON CONFLICT DO NOTHING
       RETURNING id, vm_name
     ),
     j AS (
       INSERT INTO vdi_provisioning_jobs
         (workspace, job_type, cluster_id, pool_id, desktop_id, idempotency_key, payload, max_attempts)
       SELECT $1::text, 'create_desktop', $4::text, $2::uuid, ins.id,
              'create_desktop:' || ins.id::text,
              jsonb_build_object(
                'vmName', ins.vm_name,
                'imageVersion', $3::int,
                'vmSpec', $5::jsonb
              ),
              $6::int
         FROM ins
       ON CONFLICT (workspace, idempotency_key) DO NOTHING
       RETURNING desktop_id
     )
     SELECT ins.id, ins.vm_name FROM ins`,
    params,
    ctx.dbIdentifier
  );
}

// ---------------------------------------------------------------------------
// Manual add — provision ONE extra desktop on admin request (the "Add desktop"
// button). Same materialize path as the reconciler (pending row + create job),
// it adds one slot, measured against the pool's target. Workspace-scoped.
// ---------------------------------------------------------------------------

export async function provisionExtraDesktop(
  ctx: ReconcileContext,
  poolId: string
): Promise<{ id: string; vmName: string }> {
  const pool = await queryOne<PoolDesiredRow>(
    `SELECT id, enabled::int AS enabled_int, image_version,
            min_ready, target_size, cluster_id, vm_spec, proxmox_template_vmid
       FROM vdi_pools
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [poolId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!pool) throw new Error("Pool not found");

  // Disabled means disabled — one rule, no exceptions. This used to be the ONE hole
  // in it (the reconciler skipped disabled pools but a manual add still cloned), which
  // made "disabled" mean two different things depending on the button pressed.
  if (!pool.enabled_int) throw new Error("Pool is disabled — enable it first");

  // The floors are SAFETY gates, so they bind every path that creates a VM — not just the
  // reconciler. This was the same hole 'disabled' used to have: the reconciler paused on
  // low storage while the Add-desktop button happily cloned straight past it, which is
  // precisely the click an admin makes when a pool looks short. Same inputs the reconcile
  // pass uses; null (no snapshot yet) = unknown, never a block.
  const inputs = await poolProvisionInputs(ctx, pool.cluster_id ?? null);
  const freeGb = inputs.storageFreeGb;
  if (typeof freeGb === "number" && freeGb < inputs.storageFloorGb) {
    const vol = inputs.storageVolumeName ? ` on ${inputs.storageVolumeName}` : "";
    throw new Error(
      `Storage is below the ${inputs.storageFloorGb} GB free-space floor (${Math.round(freeGb * 10) / 10} GB free${vol}) — free space and try again`
    );
  }
  // Memory floor is OPT-IN per cluster (0 = off). Same suggestive gate as storage.
  const freeMb = inputs.memoryFreeMb;
  if (inputs.memoryFloorMb > 0 && typeof freeMb === "number" && freeMb < inputs.memoryFloorMb) {
    throw new Error(
      `Memory is below the ${inputs.memoryFloorMb} MB free-RAM floor (${freeMb} MB free) — free RAM and try again`
    );
  }

  // "Add desktop" RAISES THE TARGET BY ONE, then materializes that one desktop.
  //
  // There is no separate cap to check against any more (max_size is gone). If the button
  // added a desktop WITHOUT moving the target, the pool would immediately sit above its
  // own target and the next reconcile tick would report "Target met" while holding one
  // more box than asked for — the exact two-numbers-disagreeing problem that retiring
  // max_size removes. Adding a desktop IS raising the target; this makes that literal.
  await query(
    `UPDATE vdi_pools SET target_size = target_size + 1, updated_at = now()
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL`,
    [poolId, ctx.workspace],
    ctx.dbIdentifier
  );

  // No "which names are taken?" read any more. That query existed only to feed sequential
  // allocation, which needed to know the lowest free index — and it was WRONG, because it
  // filtered out soft-deleted rows whose VMs were still on the host. A fresh random name
  // is correct without consulting anything.
  const vmName = newVmNames(1)[0];

  // Row + job in ONE statement (see materializeDesktops) — a manual add can no longer
  // strand a 'pending' desktop with no job if the second write dies.
  const [created] = await materializeDesktops(ctx, {
    poolId,
    names: [vmName],
    imageVersion: pool.image_version,
    clusterId: pool.cluster_id, // route to the pool's cluster
    vmSpec: parseJsonbColumn<VmSpec>(pool.vm_spec, {}),
  });
  if (!created) throw new Error("Could not allocate a desktop slot — try again");

  // Ring the cluster's doorbell so its agent drains now instead of on its next poll.
  await sendWake(pool.cluster_id, "manual_add:create_desktop");

  console.log(
    `[API CALL] provisionExtraDesktop workspace=${ctx.workspace} pool=${poolId} desktop=${created.id} name=${created.vm_name}`
  );
  return { id: created.id, vmName: created.vm_name };
}

// ---------------------------------------------------------------------------
// Reconcile a single pool
// ---------------------------------------------------------------------------

/**
 * Reconcile EVERY enabled pool in the tenant. The agent check-in calls this in
 * place of the old per-pool Service Bus trigger (which required a poolId the
 * agent never sent — so the worker's reconcile was 400ing every tick).
 *
 * NOTE (N+1 disclosure): this loops reconcilePool() once per pool.
 * That's a BOUNDED loop of reconciliations — pool count is small and capped by
 * VDI_CHECKIN_MAX_POOLS — NOT an unbounded per-row N+1. The pool list is one
 * query; each reconcilePool does its own aggregate-count + batched inserts. A
 * fully set-based multi-pool reconcile would need the JS naming logic pushed into
 * SQL; deferred until pool counts justify it.
 */
export async function reconcileWorkspacePools(
  ctx: ReconcileContext,
  clusterId?: string | null
): Promise<PoolReconcileResult[]> {
  // Scope to the checking-in agent's cluster so each agent only tops up ITS pools
  // (untagged/legacy pools still reconcile everywhere). Prevents N clusters from
  // each redundantly reconciling all pools.
  const pools = await query<{ id: string }>(
    `SELECT id FROM vdi_pools
      WHERE workspace = $1 AND deleted_at IS NULL AND enabled = true
        AND ($3::text IS NULL OR cluster_id IS NULL OR cluster_id = $3::text)
      ORDER BY id ASC
      LIMIT $2`,
    [ctx.workspace, VDI_CHECKIN_MAX_POOLS, clusterId ?? null],
    ctx.dbIdentifier
  );
  // Capacity for EVERY cluster in ONE query, then each pool resolves its OWN cluster's row
  // (reconcilePool does the lookup, since only it has read the pool's cluster_id).
  //
  // It used to load a single `poolProvisionInputs(ctx, clusterId)` for the whole pass and hand
  // that same set to every pool. That was wrong twice over: untagged pools reconcile on EVERY
  // cluster's check-in (see the WHERE above), so they were gated by whichever cluster called
  // in; and when the agent sent no cluster id at all, the read fell back to "most recently
  // updated snapshot row" — an arbitrary cluster. A Proxmox pool could be paused by a Hyper-V
  // cluster's full CSV, and the dashboard (which resolved by the pool's own cluster) disagreed.
  const byCluster = await clusterCapacityByCluster(ctx);
  const results: PoolReconcileResult[] = [];
  for (const p of pools) {
    results.push(await reconcilePool(ctx, p.id, byCluster));
  }
  return results;
}

/**
 * `byCluster` is REQUIRED, not optional. It was an optional single `inputs` set, and the
 * internal single-pool trigger called without it — which type-checked fine and quietly ran
 * with the storage floor and the memory floor both absent.
 *
 * It is now the whole per-cluster MAP rather than one pre-picked set, because picking was the
 * caller's job and callers picked differently (the check-in's cluster, "most recent snapshot",
 * or the empty-string key). Handing over the map and resolving here — after the pool row is
 * read, against the pool's OWN cluster_id — makes feeding a pool another cluster's free space
 * impossible rather than merely discouraged. One query per pass, resolved per pool.
 */
export async function reconcilePool(
  ctx: ReconcileContext,
  poolId: string,
  byCluster: Map<string, ClusterCapacity>
): Promise<PoolReconcileResult> {
  const ts = new Date().toISOString();

  const pool = await queryOne<PoolDesiredRow>(
    `SELECT id, name, enabled::int AS enabled_int, image_version,
            min_ready, target_size, cluster_id, vm_spec, proxmox_template_vmid
       FROM vdi_pools
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [poolId, ctx.workspace],
    ctx.dbIdentifier
  );

  const base = (
    reason: ReconcileSkip,
    message: string,
    extra: Partial<PoolReconcileResult> = {}
  ): PoolReconcileResult => ({
    poolId,
    poolName: pool?.name ?? "(unknown)",
    ready: 0,
    inflight: 0,
    total: 0,
    target: pool?.target_size ?? 0,
    created: 0,
    createdNames: [],
    reason,
    message,
    skipped: reason,
    ...extra,
  });

  if (!pool) {
    console.log(`[API CALL] ${ts} reconcile pool=${poolId} SKIP not_found`);
    return base("not_found", "Pool not found (deleted?) — nothing to reconcile.");
  }

  // THIS pool's cluster decides its capacity — resolved here, where cluster_id is known.
  const inputs = provisionInputsFor(byCluster, pool.cluster_id ?? null);

  // One aggregate query — never a per-state loop. NOTE: 'total' counts everything
  // except 'deleting' — INCLUDING 'error'. If it excluded error, failed clones
  // wouldn't count against target_size, so a pool whose clones keep failing would
  // spawn NEW error desktops every tick, forever (runaway). Counting error caps
  // it at target; the operator clears the errors to let it retry with fresh slots.
  const counts = await queryOne<StateCountsRow>(
    `SELECT
       -- ready = what the agent can see (same test as listDesktops / pool counts).
       COUNT(*) FILTER (WHERE d.lifecycle_state = 'available'
                          AND ${inAgentInventorySql("d")})::int AS ready,
       COUNT(*) FILTER (WHERE ${missingFromInventorySql("d")})::int AS missing,
       -- inflight includes fresh clones the agent hasn't inventoried yet, so the
       -- decision reads "creating" for them, not "missing — purge".
       COUNT(*) FILTER (WHERE d.lifecycle_state IN (${INFLIGHT_STATES})
                          OR ${settledSinceInventorySql("d")})::int AS inflight,
       COUNT(*) FILTER (WHERE d.lifecycle_state IN (${INFLIGHT_STATES})
         AND d.updated_at < now() - make_interval(mins => $3::int)
         AND NOT EXISTS (
           SELECT 1 FROM vdi_provisioning_jobs j
            WHERE j.workspace = d.workspace AND j.desktop_id = d.id
              AND j.state IN ('queued','running')
         ))::int AS stalled,
       COUNT(*) FILTER (WHERE d.lifecycle_state <> 'deleting')::int AS total
     FROM vdi_desktops d
     WHERE d.workspace = $1::text AND d.pool_id = $2::uuid AND d.deleted_at IS NULL`,
    [ctx.workspace, poolId, VDI_INFLIGHT_STALL_MINUTES],
    ctx.dbIdentifier
  );
  const ready = counts?.ready ?? 0;
  const inflight = counts?.inflight ?? 0;
  const total = counts?.total ?? 0;
  // In-flight rows with nothing driving them. The heal above re-arms the ones with no
  // job at all; anything still counted here has a TERMINAL job and needs an operator
  // (purge), so it must be named in the decision rather than hidden inside `inflight`.
  const stalled = counts?.stalled ?? 0;
  const missing = counts?.missing ?? 0;

  const summary = {
    poolName: pool.name,
    ready,
    inflight,
    total,
    target: pool.target_size,
  };

  // THE decision — every gate (disabled / storage floor / desired-state / capacity /
  // in-flight chunk / per-tick cap) lives in decideProvision, so the reason the UI
  // shows and the reason the agent logs are literally the same computation. Adding a
  // gate here instead of there is how they silently drift.
  const decision = decideProvision({
    enabled: pool.enabled_int === 1,
    inflight,
    total,
    targetSize: pool.target_size ?? 0,
    storageFreeGb: inputs.storageFreeGb,
    storageVolumeName: inputs.storageVolumeName,
    storageFloorGb: inputs.storageFloorGb,
    memoryFreeMb: inputs.memoryFreeMb,
    memoryFloorMb: inputs.memoryFloorMb,
    stalled,
    missing,
  });
  const toCreate = decision.toCreate;

  // ONE line per pool per tick, always — including the boring "nothing to do" case.
  // This is the line to grep when a pool "won't clone"; it names the reason outright.
  console.log(
    `[API CALL] ${ts} reconcile pool=${poolId} name="${pool.name}" cluster=${inputs.clusterId || "-"} ready=${ready} inflight=${inflight} stalled=${stalled} missing=${missing} total=${total} target=${pool.target_size ?? 0} need=${decision.need} create=${toCreate} -> ${decision.reason} :: ${decision.message}`
  );
  // A storage pause is the one reason an admin cannot verify from the dashboard — the Cluster
  // health card hides node-local volumes, so "least-free volume is 0 GB" can point at something
  // invisible. Dump WHICH cluster and every volume it reported, server-side only.
  if (decision.reason === "low_storage") {
    console.log(
      `[API CALL] ${ts} reconcile pool=${poolId} storage-pause detail cluster=${inputs.clusterId || "-"} floor=${inputs.storageFloorGb}GB volumes: ${inputs.volumeSummary || "(none reported)"}`
    );
  }

  if (toCreate === 0) {
    return {
      poolId,
      ...summary,
      created: 0,
      createdNames: [],
      reason: decision.reason,
      message: decision.message,
      skipped: decision.reason,
    };
  }

  // Fresh names. Nothing is consulted to pick them: a random name is unique by
  // construction, so there is no "used set" to get wrong (the old sequential path read one
  // and got it wrong — it ignored soft-deleted rows whose VMs were still running).
  const names = newVmNames(toCreate);

  // Batch-materialize the 'pending' desktops AND their create_desktop jobs in ONE
  // statement, stamping the pool's cluster_id so the job routes to (and only to) that
  // cluster's agent. Atomic by construction — a row can never exist without its job.
  const createdRows = await materializeDesktops(ctx, {
    poolId,
    names,
    imageVersion: pool.image_version,
    clusterId: pool.cluster_id,
    vmSpec: parseJsonbColumn<VmSpec>(pool.vm_spec, {}),
  });

  if (createdRows.length > 0) {
    // Ring the cluster's wake doorbell so its agent drains NOW instead of on its next poll.
    // The queue is per-cluster ("vdi-wake-<clusterId>"), so a separate workspace's cluster
    // gets its OWN queue by virtue of its unique id. Best-effort — sendWake never throws;
    // the poll loop (and the coalesced check-in) backstop.
    await sendWake(pool.cluster_id, "reconcile:create_desktop");
  }

  // A row count BELOW toCreate means ON CONFLICT swallowed a name collision — say so
  // rather than reporting a clean create, or "asked for 4, got 2" reads as a phantom.
  const collided = toCreate - createdRows.length;
  const message =
    collided > 0
      ? `${decision.message} (${collided} name collision${collided === 1 ? "" : "s"} skipped — they retry next tick.)`
      : decision.message;

  console.log(
    `[API CALL] ${ts} reconcile pool=${poolId} name="${pool.name}" ready=${ready} inflight=${inflight} total=${total} target=${pool.target_size ?? 0} CREATED=${createdRows.length}/${toCreate} (${createdRows.map((r) => r.vm_name).join(",")})`
  );

  return {
    poolId,
    ...summary,
    created: createdRows.length,
    createdNames: createdRows.map((r) => r.vm_name),
    reason: decision.reason,
    message,
  };
}
