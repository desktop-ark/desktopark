// ============================================================================
// VDI pool data access — Layer 1 management (SERVER-SIDE ONLY)
//
// Pools are pure DB rows (policy/desired-state), NOT a Hyper-V object — creating
// one runs zero PowerShell. This module is the CRUD over vdi_pools that the
// admin API routes call. The Layer-3 reconciler later reads these rows to decide
// what VMs to clone.
//
// All ops are workspace-scoped (row-level isolation). Deletes are SOFT
// (deleted_at) per policy — never a hard DELETE.
// ============================================================================

import { query, queryOne, parseJsonbColumn } from "@/lib/db";
import {
  VDI_INFLIGHT_STALL_MINUTES,
  VDI_STORAGE_FREE_FLOOR_GB,
  VDI_MEMORY_FREE_FLOOR_MB,
} from "@/lib/vdi-broker-limits";
import type { AssignmentModel } from "./broker";
import type { MorpheusPoolConfig } from "@/lib/providers/morpheus/morpheus-config";
import { inAgentInventorySql, missingFromInventorySql, settledSinceInventorySql } from "./lifecycle";

export interface PoolContext {
  dbIdentifier: string;
  workspace: string;
}

export interface VmSpec {
  cpu?: number;
  memoryMb?: number;
}

export interface PoolSummary {
  id: string;
  name: string;
  description: string;
  assignmentModel: AssignmentModel;
  goldenImageId: string | null; // null for Proxmox template pools
  imageVersion: number;
  minReady: number;
  targetSize: number;
  vlanId: number;
  clusterId: string | null;
  vmSpec: VmSpec;
  enabled: boolean;
  createdAt: string;
  // Proxmox template pools (null on Hyper-V golden pools).
  proxmoxTemplateVmid: number | null;
  proxmoxNode: string | null;
  proxmoxFull: boolean;
  // Morpheus / HPE VM Essentials pools (null on Hyper-V golden + Proxmox pools).
  morpheusConfig: MorpheusPoolConfig | null;
  /** Domain users authenticate against on this pool's desktops. "" = workgroup. */
  signInDomain: string;
  /** Client routing policy: auto (probe → direct when identity-verified, else relay),
   *  relay-only, or direct-only. Native clients only; the browser always relays. */
  connectMode: string;
}

export interface PoolCreateInput {
  name: string;
  description: string;
  assignmentModel: AssignmentModel;
  goldenImageId: string;
  minReady: number;
  vlanId: number;
  clusterId: string | null;
  cpu: number;
  memoryMb: number;
  // Proxmox: clone off a TEMPLATE (vmid+node) instead of a golden image. When set, the
  // pool stores these and golden_image_id stays null.
  proxmoxTemplateVmid?: number | null;
  proxmoxNode?: string | null;
  proxmoxFull?: boolean;
  // Morpheus: the provision context (validated by validateMorpheusConfig). When set, the
  // pool stores it in morpheus_config and golden_image_id / proxmox_* stay unset.
  morpheusConfig?: MorpheusPoolConfig | null;
}

export interface PoolUpdateInput {
  name: string;
  description: string;
  minReady: number;
  /** null = leave target_size unchanged (edit dialog); number = set it (scale dialog). */
  targetSize: number | null;
  cpu: number;
  memoryMb: number;
  enabled: boolean;
  /** "" clears it back to workgroup; stored as NULL. */
  signInDomain: string;
  /** null = leave unchanged (a caller that predates the field can't reset the policy).
   *  Validated against VDI_POOL_CONNECT_MODES at the route before it reaches here. */
  connectMode: string | null;
}

// enabled cast to int in SQL so we don't have to guess the gateway's boolean
// serialization; vm_spec is JSONB → comes back as a string, parsed below.
interface PoolRow {
  id: string;
  name: string;
  description: string;
  assignment_model: string;
  golden_image_id: string | null;
  image_version: number;
  min_ready: number;
  target_size: number;
  vlan_id: number;
  cluster_id: string | null;
  vm_spec: unknown;
  enabled_int: number;
  created_at: string;
  proxmox_template_vmid: number | null;
  proxmox_node: string | null;
  proxmox_full_int: number;
  morpheus_config: unknown;
  sign_in_domain: string | null;
  connect_mode: string | null;
}

const SELECT_COLS = `id, name, description, assignment_model, golden_image_id,
  image_version, min_ready, target_size, vlan_id, cluster_id, vm_spec,
  enabled::int AS enabled_int, created_at,
  proxmox_template_vmid, proxmox_node, proxmox_full::int AS proxmox_full_int,
  morpheus_config, sign_in_domain, connect_mode`;

function mapRow(row: PoolRow): PoolSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    assignmentModel: row.assignment_model === "personal" ? "personal" : "pooled",
    goldenImageId: row.golden_image_id,
    imageVersion: row.image_version,
    minReady: row.min_ready,
    targetSize: row.target_size,
    vlanId: row.vlan_id,
    clusterId: row.cluster_id,
    vmSpec: parseJsonbColumn<VmSpec>(row.vm_spec, {}),
    enabled: row.enabled_int === 1,
    createdAt: row.created_at,
    proxmoxTemplateVmid: row.proxmox_template_vmid,
    proxmoxNode: row.proxmox_node,
    proxmoxFull: row.proxmox_full_int === 1,
    morpheusConfig:
      row.morpheus_config != null
        ? parseJsonbColumn<MorpheusPoolConfig | null>(row.morpheus_config, null)
        : null,
    // "" (not null) so the edit form binds straight to a text input.
    signInDomain: row.sign_in_domain ?? "",
    // Normalized so the edit form always binds a known option (legacy rows = default).
    connectMode:
      row.connect_mode === "relay-only" || row.connect_mode === "direct-only"
        ? row.connect_mode
        : "auto",
  };
}

export async function listPools(ctx: PoolContext, limit: number): Promise<PoolSummary[]> {
  const rows = await query<PoolRow>(
    `SELECT ${SELECT_COLS}
       FROM vdi_pools
      WHERE workspace = $1 AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT $2`,
    [ctx.workspace, limit],
    ctx.dbIdentifier
  );
  return rows.map(mapRow);
}

export async function getPool(ctx: PoolContext, id: string): Promise<PoolSummary | null> {
  const row = await queryOne<PoolRow>(
    `SELECT ${SELECT_COLS}
       FROM vdi_pools
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [id, ctx.workspace],
    ctx.dbIdentifier
  );
  return row ? mapRow(row) : null;
}

export async function countActivePools(ctx: PoolContext): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM vdi_pools WHERE workspace = $1 AND deleted_at IS NULL`,
    [ctx.workspace],
    ctx.dbIdentifier
  );
  return row?.cnt ?? 0;
}

/**
 * Resolve a golden image's current version, scoped to the workspace. Returns
 * null if the image doesn't exist in this workspace (used to reject a pool that
 * references a foreign/missing image). New pools pin to this version.
 */
export async function getGoldenImageVersion(
  ctx: PoolContext,
  imageId: string
): Promise<number | null> {
  const row = await queryOne<{ version: number }>(
    `SELECT version FROM vdi_golden_images
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [imageId, ctx.workspace],
    ctx.dbIdentifier
  );
  return row?.version ?? null;
}

/** Live lifecycle counts for a pool — powers honest bulk-scale progress. */
export interface PoolDesktopCounts {
  available: number; // ready + unassigned + POWERED ON (matches what the broker will lease)
  /**
   * lifecycle_state = 'available' REGARDLESS of power state. Deliberately different
   * from `available`: this is the number the RECONCILER counts as "ready" for the
   * min_ready warm buffer, so the UI must use it (not `available`) when it explains a
   * provisioning decision — otherwise a powered-off ready desktop makes the UI's
   * explanation disagree with what the server actually did.
   */
  ready: number;
  assigned: number;  // in use
  /**
   * 'available' / 'assigned' rows whose VM the agent's inventory does NOT name — deleted
   * out of band, or a node's VMs gone. Never shown or leased; they still hold their slot
   * against the target until Purge clears them (see missingFromInventorySql).
   */
  missing: number;
  creating: number;  // pending/cloning/specializing/joining/preparing (in flight)
  /**
   * Subset of `creating` that is ORPHANED: in-flight past VDI_INFLIGHT_STALL_MINUTES
   * with NO queued/running job behind it, i.e. nothing is ever going to advance it.
   * These rows still count toward `total` (so they hold their slot against the target)
   * — which is exactly why they have to be visible instead of masquerading as progress.
   */
  stalled: number;
  /**
   * Desktops whose provisioning FAILED but whose VM still exists on the host. These are
   * the dangerous ones: the VM boots, but it carries the golden image's hostname and no
   * domain join, so it must never be leased. Nothing will clean it up automatically (we
   * only destroy a VM a human points at), so the UI has to say so out loud.
   */
  faulty: number;
  error: number;     // failed clones occupying a slot (need retry/clear)
  total: number;     // everything except soft-deleted + 'deleting'
}

const EMPTY_COUNTS: PoolDesktopCounts = {
  available: 0,
  ready: 0,
  assigned: 0,
  missing: 0,
  creating: 0,
  stalled: 0,
  faulty: 0,
  error: 0,
  total: 0,
};

/**
 * Per-pool desktop counts by lifecycle state for the WHOLE workspace in ONE
 * aggregate query (GROUP BY pool_id) — never a per-pool loop. Returns a map keyed
 * by pool id; a pool with no desktops is simply absent (caller defaults to zeros).
 */
export async function poolDesktopCounts(
  ctx: PoolContext
): Promise<Map<string, PoolDesktopCounts>> {
  const rows = await query<{
    pool_id: string;
    available: number;
    ready: number;
    assigned: number;
    missing: number;
    creating: number;
    stalled: number;
    faulty: number;
    error: number;
    total: number;
  }>(
    // Still ONE aggregate for the whole workspace. The `stalled` FILTER carries a
    // correlated NOT EXISTS against the live-job set — backed by idx_vdi_jobs_ws_desktop,
    // it's an index probe per in-flight row (a handful), not a scan.
    // ready / available / assigned count ONLY desktops the agent's inventory names — the
    // same test listDesktops and the broker apply — so the card can never claim desktops
    // the list can't show. Settled rows it can't see are `missing` instead.
    `SELECT d.pool_id,
       COUNT(*) FILTER (WHERE d.lifecycle_state = 'available'
                          AND d.provider_data->>'powerState' = 'Running'
                          AND ${inAgentInventorySql("d")})::int AS available,
       COUNT(*) FILTER (WHERE d.lifecycle_state = 'available'
                          AND ${inAgentInventorySql("d")})::int AS ready,
       COUNT(*) FILTER (WHERE d.lifecycle_state = 'assigned'
                          AND ${inAgentInventorySql("d")})::int AS assigned,
       COUNT(*) FILTER (WHERE ${missingFromInventorySql("d")})::int AS missing,
       -- creating includes fresh clones the agent hasn't inventoried yet (not "missing").
       COUNT(*) FILTER (WHERE d.lifecycle_state IN
         ('pending','cloning','specializing','joining','preparing')
         OR ${settledSinceInventorySql("d")})::int AS creating,
       COUNT(*) FILTER (WHERE d.lifecycle_state IN
         ('pending','cloning','specializing','joining','preparing')
         AND d.updated_at < now() - make_interval(mins => $2::int)
         AND NOT EXISTS (
           SELECT 1 FROM vdi_provisioning_jobs j
            WHERE j.workspace = d.workspace AND j.desktop_id = d.id
              AND j.state IN ('queued','running')
         ))::int AS stalled,
       COUNT(*) FILTER (WHERE d.lifecycle_state = 'error'
                          AND d.vm_id IS NOT NULL)::int AS faulty,
       COUNT(*) FILTER (WHERE d.lifecycle_state = 'error')::int AS error,
       COUNT(*) FILTER (WHERE d.lifecycle_state <> 'deleting')::int AS total
     FROM vdi_desktops d
     WHERE d.workspace = $1::text AND d.pool_id IS NOT NULL AND d.deleted_at IS NULL
     GROUP BY d.pool_id`,
    [ctx.workspace, VDI_INFLIGHT_STALL_MINUTES],
    ctx.dbIdentifier
  );
  const map = new Map<string, PoolDesktopCounts>();
  for (const r of rows) {
    map.set(r.pool_id, {
      available: r.available,
      ready: r.ready,
      assigned: r.assigned,
      missing: r.missing,
      creating: r.creating,
      stalled: r.stalled,
      faulty: r.faulty,
      error: r.error,
      total: r.total,
    });
  }
  console.log(`[API CALL] poolDesktopCounts workspace=${ctx.workspace} pools=${map.size}`);
  return map;
}

export { EMPTY_COUNTS as EMPTY_POOL_COUNTS };

/** One volume as the agent snapshot reports it (hyperv_cluster_state.volumes[]). */
interface SnapshotVolume {
  name?: string;
  freeGB?: number;
  sizeGB?: number;
}

/**
 * The least-free volume a pool could actually PROVISION ONTO — the single place that
 * decides which snapshot volumes the storage floor is allowed to look at.
 *
 * It exists because the raw min-over-everything answer was wrong in practice: a healthy
 * Proxmox cluster with three shared storages 11–69% free reported "0 GB free" and paused
 * every pool, because /cluster/resources also returns rows we can never clone to. Two
 * kinds get skipped:
 *
 *   - sizeGB <= 0 — a storage that is disabled, unmounted or not enabled on that node
 *     reports maxdisk 0, so it reads as 0 GB free. That is NOT a capacity signal, it is
 *     a missing reading, and 'unknown' must never block (same rule as no-snapshot-yet).
 *   - name containing '@' — the Proxmox agent tags node-LOCAL storage '<id>@<node>'
 *     (local@PVE01, local-lvm@PVE02). Node scratch, never a VDI clone target, and the
 *     Cluster health card already hides it — so counting it here meant the gate paused on
 *     a volume the operator could not even see on the page telling them to free space.
 *     Hyper-V volume names ('C:', CSV names) never contain '@', so this is a no-op there.
 *
 * The precise per-target check still happens at clone time in the agent
 * (guardCloneFreeSpace resolves the template's real storage); this is the coarse pre-gate.
 *
 * Returns null when nothing is measurable — caller treats that as "unknown, don't block".
 */
function leastFreeProvisionableVolume(
  vols: SnapshotVolume[]
): { freeGb: number; name: string } | null {
  let best: { freeGb: number; name: string } | null = null;
  for (const v of vols) {
    if (typeof v.freeGB !== "number" || !Number.isFinite(v.freeGB)) continue;
    if (typeof v.sizeGB === "number" && v.sizeGB <= 0) continue;
    if (typeof v.name === "string" && v.name.includes("@")) continue;
    if (!best || v.freeGB < best.freeGb) {
      best = { freeGb: v.freeGB, name: typeof v.name === "string" ? v.name : "" };
    }
  }
  // Volumes were reported but every one was filtered out — the storage floor is now
  // a NO-OP and pools will provision with no free-space gate at all. That is the
  // correct call (an unreadable snapshot must not block), but it must never be
  // silent: if an agent change starts mislabelling volumes, this line is the only
  // warning before a datastore fills up.
  if (vols.length > 0 && best === null) {
    console.warn(
      `[HYPERV] Storage floor DISABLED — all ${vols.length} reported volume(s) were unmeasurable or non-provisionable (zero-size or node-local)`
    );
  }
  return best;
}

/** Compact, bounded one-line dump of what the snapshot actually reported — logged only when
 *  the storage floor PAUSES a pool, so the agent log names the volume that did it instead of
 *  leaving an admin staring at a Cluster health card that shows nothing wrong. */
function summarizeVolumes(vols: SnapshotVolume[]): string {
  const MAX = 16; // bounded: a log line, not an inventory
  const parts = vols
    .slice(0, MAX)
    .map(
      (v) =>
        `${v.name ?? "?"}=${Math.round((v.freeGB ?? 0) * 10) / 10}/${Math.round((v.sizeGB ?? 0) * 10) / 10}GB`
    );
  if (vols.length > MAX) parts.push(`+${vols.length - MAX} more`);
  return parts.join(" ");
}

/**
 * EVERY capacity input decideProvision needs, for EVERY cluster, in ONE query.
 *
 * This exists so the pools list can feed decideProvision exactly what the reconciler
 * feeds it. It could not before: the list passed storageFreeGb alone and left the
 * per-cluster floors, the memory reading and the cluster VM total undefined, so the same
 * pure function returned a DIFFERENT answer on the two paths. The badge an admin read
 * ("Target met") and the decision the reconciler made ("paused, low storage") were
 * computed from different inputs — a drift the call site's own comment claimed was
 * impossible.
 *
 * One row per cluster, so a workspace with N pools across M clusters still costs a single
 * round trip — never a lookup per pool.
 */
export interface ClusterCapacity {
  storageFreeGb: number | null;
  /** WHICH volume that reading came from — so a paused pool can name it. "" when unknown. */
  storageVolumeName: string | null;
  memoryFreeMb: number | null;
  storageFloorGb: number;
  memoryFloorMb: number;
  /** every volume in this cluster's snapshot, compacted — logged on a storage pause only. */
  volumeSummary: string;
}
export async function clusterCapacityByCluster(
  ctx: PoolContext
): Promise<Map<string, ClusterCapacity>> {
  const rows = await query<{
    cluster_id: string;
    volumes: unknown;
    nodes: unknown;
    storage_free_floor_gb: number | null;
    memory_free_floor_mb: number | null;
  }>(
    // FULL JOIN: a cluster may have a registry row but no snapshot yet (never checked in
    // with one), or a snapshot but no registry row (legacy). Either way it must appear —
    // dropping it here would silently fall the pool back to global defaults.
    `SELECT COALESCE(s.cluster_id, c.cluster_id)   AS cluster_id,
            s.volumes,
            s.nodes,
            c.storage_free_floor_gb,
            c.memory_free_floor_mb
       FROM hyperv_cluster_state s
       FULL JOIN hyperv_clusters c
         ON c.workspace = s.workspace AND c.cluster_id = s.cluster_id
      WHERE COALESCE(s.workspace, c.workspace) = $1::text`,
    [ctx.workspace],
    ctx.dbIdentifier
  );
  const map = new Map<string, ClusterCapacity>();
  for (const r of rows) {
    const vols = parseJsonbColumn<SnapshotVolume[]>(r.volumes, []);
    // SAME filter the reconciler's gate uses (leastFreeProvisionableVolume) — the list and
    // the reconcile pass must never disagree about which volume the floor is measured on.
    const leastVol = leastFreeProvisionableVolume(vols);
    const nodes = parseJsonbColumn<Array<{ freeMemMB?: number | null }>>(r.nodes, []);
    const freeMbs = nodes
      .map((n) => (typeof n.freeMemMB === "number" ? n.freeMemMB : null))
      .filter((n): n is number => n !== null);
    map.set(r.cluster_id, {
      storageFreeGb: leastVol?.freeGb ?? null,
      storageVolumeName: leastVol?.name ?? null,
      volumeSummary: summarizeVolumes(vols),
      memoryFreeMb: freeMbs.length > 0 ? Math.min(...freeMbs) : null,
      // Same fallback as clusterGuardrails — an unregistered cluster uses the globals.
      storageFloorGb:
        typeof r.storage_free_floor_gb === "number"
          ? r.storage_free_floor_gb
          : VDI_STORAGE_FREE_FLOOR_GB,
      memoryFloorMb:
        typeof r.memory_free_floor_mb === "number"
          ? r.memory_free_floor_mb
          : VDI_MEMORY_FREE_FLOOR_MB,
    });
  }
  return map;
}

/**
 * WHICH cluster's capacity applies to a pool — the ONE rule, used by every path.
 *
 * This function is the fix for a split-brain that shipped twice: the pools list resolved a
 * pool's cluster with `map.get(pool.clusterId ?? "")` (an untagged pool → miss → NO gate at
 * all), while the reconciler resolved it with `ORDER BY updated_at DESC LIMIT 1` (an untagged
 * pool → whichever cluster happened to check in last). Same pool, same tick: the dashboard
 * said "Cloning 2" while the agent log said "Paused — low storage", and neither was reading
 * the pool's own cluster. Worse, the reconciler's version could pause a Proxmox pool because a
 * completely different Hyper-V cluster's CSV was full.
 *
 * The rule:
 *   - pool HAS a cluster → that cluster's capacity, or nothing. Never a substitute.
 *   - pool has NO cluster → the workspace's single cluster if there is exactly one
 *     (the legacy single-cluster case), otherwise UNKNOWN.
 *   - UNKNOWN (null) means "don't gate" — the agent still enforces the real per-target
 *     free-space floor at clone time (guardCloneFreeSpace), so this pre-gate failing open
 *     costs an honest agent-side refusal, while failing CLOSED on a guess halts a healthy
 *     cluster with no way for an admin to tell which volume to free.
 */
export function capacityForCluster(
  byCluster: Map<string, ClusterCapacity>,
  clusterId: string | null | undefined
): ClusterCapacity | null {
  if (clusterId) return byCluster.get(clusterId) ?? null;
  if (byCluster.size === 1) return [...byCluster.values()][0];
  return byCluster.get("") ?? null; // legacy row keyed by the empty cluster id
}

/**
 * EVERY input a provisioning decision needs for one cluster, in one call.
 *
 * There is exactly one of these because there used to be several separate reads assembled
 * by hand at each of the three call sites — the reconcile pass, the manual Add button, and
 * the internal single-pool trigger. Every site assembled a slightly different subset, and
 * the one that forgot a field didn't fail: it silently provisioned with that gate OFF.
 * A guardrail you can skip by calling the other function is not a guardrail.
 *
 * Now it is a thin wrapper over clusterCapacityByCluster + capacityForCluster — the SAME
 * two calls the pools list makes — so the single-pool paths and the list cannot diverge.
 * One query, not the three separate cluster reads this used to fan out.
 */
export interface PoolProvisionInputs {
  storageFreeGb: number | null;
  /** WHICH volume produced storageFreeGb — named in the pause message. */
  storageVolumeName: string | null;
  memoryFreeMb: number | null;
  storageFloorGb: number;
  memoryFloorMb: number;
  volumeSummary: string;
  /** the cluster the capacity above came from ("" = none resolved) — for the log line. */
  clusterId: string;
}
export async function poolProvisionInputs(
  ctx: PoolContext,
  clusterId?: string | null
): Promise<PoolProvisionInputs> {
  const byCluster = await clusterCapacityByCluster(ctx);
  return provisionInputsFor(byCluster, clusterId);
}

/** Pure: pick one pool's inputs out of an already-loaded per-cluster map (no query). Used by
 *  the reconcile pass so N pools cost ONE capacity read, resolved per pool. */
export function provisionInputsFor(
  byCluster: Map<string, ClusterCapacity>,
  clusterId?: string | null
): PoolProvisionInputs {
  const cap = capacityForCluster(byCluster, clusterId);
  if (!cap) {
    // No capacity reading for THIS pool's cluster → unknown, gates off (see capacityForCluster).
    return {
      storageFreeGb: null,
      storageVolumeName: null,
      memoryFreeMb: null,
      storageFloorGb: VDI_STORAGE_FREE_FLOOR_GB,
      memoryFloorMb: VDI_MEMORY_FREE_FLOOR_MB,
      volumeSummary: "",
      clusterId: clusterId ?? "",
    };
  }
  return { ...cap, clusterId: clusterId ?? "" };
}

// clusterFloors() lived here — a SECOND read of the same two floor columns, used only by
// poolProvisionInputs. It's gone: clusterCapacityByCluster already returns the floors with the
// readings they gate, and two functions answering "what is this cluster's floor?" is exactly how
// the list and the reconciler ended up disagreeing.

/** Count desktops currently leased in a pool — guards delete of a live pool. */
export async function countAssignedDesktops(ctx: PoolContext, poolId: string): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM vdi_desktops
      WHERE workspace = $1 AND pool_id = $2
        AND lifecycle_state = 'assigned' AND deleted_at IS NULL`,
    [ctx.workspace, poolId],
    ctx.dbIdentifier
  );
  return row?.cnt ?? 0;
}

/**
 * Create a pool in ONE atomic statement: pin image_version from the image row,
 * enforce the per-workspace cap, and insert — no separate count/version
 * round-trips. Returns null (not throw) when the guard isn't met: the image is
 * missing/foreign/deleted OR the cap is already hit. The caller diagnoses which
 * (only on that rare failure path) to give an actionable message.
 *
 * Note: the cap subquery collapses the old multi-round-trip TOCTOU window to a
 * single statement. Under READ COMMITTED two truly-simultaneous inserts could
 * still each pass — acceptable for a soft business cap. A hard guarantee would
 * need SERIALIZABLE or an advisory lock, which is overkill here.
 */
export async function createPool(
  ctx: PoolContext,
  input: PoolCreateInput,
  maxPools: number,
  createdBy: string
): Promise<PoolSummary | null> {
  const vmSpec = JSON.stringify({ cpu: input.cpu, memoryMb: input.memoryMb });

  // Morpheus pool: the provision context lives ON the pool (morpheus_config JSONB) — no
  // golden join / version pin, no Proxmox template. golden_image_id stays NULL.
  if (input.morpheusConfig != null) {
    const mRow = await queryOne<PoolRow>(
      `INSERT INTO vdi_pools
         (workspace, name, description, assignment_model, image_version,
          min_ready, vlan_id, cluster_id, vm_spec, enabled, created_by,
          morpheus_config)
       SELECT $1::text, $2, $3, $4, 1,
              $5, $6::int, $7, $8::jsonb, true, $9,
              $10::jsonb
        WHERE (SELECT COUNT(*) FROM vdi_pools WHERE workspace = $1::text AND deleted_at IS NULL) < $11
       RETURNING ${SELECT_COLS}`,
      [
        ctx.workspace,                         // $1
        input.name,                            // $2
        input.description,                     // $3
        input.assignmentModel,                 // $4
        input.minReady,                        // $5
        input.vlanId,                          // $6
        input.clusterId,                       // $7
        vmSpec,                                // $8
        createdBy,                             // $9
        JSON.stringify(input.morpheusConfig),  // $10
        maxPools,                              // $11
      ],
      ctx.dbIdentifier
    );
    console.log(
      `[API CALL] createPool (morpheus) workspace=${ctx.workspace} rows=${mRow ? 1 : 0}${mRow ? ` pool=${mRow.id}` : ""}`
    );
    return mRow ? mapRow(mRow) : null;
  }

  // Proxmox pool: clones off a TEMPLATE (vmid+node) that lives ON the pool — no golden
  // join / version pin. golden_image_id stays NULL (made nullable by migration).
  if (input.proxmoxTemplateVmid != null) {
    const pxRow = await queryOne<PoolRow>(
      `INSERT INTO vdi_pools
         (workspace, name, description, assignment_model, image_version,
          min_ready, vlan_id, cluster_id, vm_spec, enabled, created_by,
          proxmox_template_vmid, proxmox_node, proxmox_full)
       SELECT $1::text, $2, $3, $4, 1,
              $5, $6::int, $7, $8::jsonb, true, $9,
              $10::int, $11, $12
        WHERE (SELECT COUNT(*) FROM vdi_pools WHERE workspace = $1::text AND deleted_at IS NULL) < $13
       RETURNING ${SELECT_COLS}`,
      [
        ctx.workspace,             // $1
        input.name,                // $2
        input.description,         // $3
        input.assignmentModel,     // $4
        input.minReady,            // $5
        input.vlanId,              // $6
        input.clusterId,           // $7
        vmSpec,                    // $8
        createdBy,                 // $9
        input.proxmoxTemplateVmid, // $10
        input.proxmoxNode ?? "",   // $11
        input.proxmoxFull ?? true, // $12
        maxPools,                  // $13
      ],
      ctx.dbIdentifier
    );
    if (pxRow) {
      console.log(`[API CALL] createPool (proxmox template ${input.proxmoxTemplateVmid}) workspace=${ctx.workspace} pool=${pxRow.id}`);
    }
    return pxRow ? mapRow(pxRow) : null;
  }

  const row = await queryOne<PoolRow>(
    `INSERT INTO vdi_pools
       (workspace, name, description, assignment_model, golden_image_id, image_version,
        min_ready, vlan_id, cluster_id, vm_spec, enabled, created_by)
     SELECT $1::text, $2::text, $3::text, $4::text, gi.id, gi.version,
            $6::int, $10::int, $11::text, $7::jsonb, true, $8::text
       FROM vdi_golden_images gi
      WHERE gi.id = $5::uuid
        AND gi.workspace = $1::text
        AND gi.deleted_at IS NULL
        AND (SELECT COUNT(*) FROM vdi_pools
              WHERE workspace = $1::text AND deleted_at IS NULL) < $9::int
     RETURNING ${SELECT_COLS}`,
    [
      ctx.workspace,         // $1
      input.name,            // $2
      input.description,     // $3
      input.assignmentModel, // $4
      input.goldenImageId,   // $5
      input.minReady,        // $6
      vmSpec,                // $7
      createdBy,             // $8
      maxPools,              // $9
      input.vlanId,          // $10
      input.clusterId,       // $11
    ],
    ctx.dbIdentifier
  );
  if (row) {
    console.log(`[API CALL] createPool workspace=${ctx.workspace} pool=${row.id} model=${input.assignmentModel}`);
  }
  return row ? mapRow(row) : null;
}

/**
 * Update the MUTABLE policy fields of a pool. assignment_model and
 * golden_image_id are intentionally NOT updatable here — changing those on a
 * live pool means re-imaging/rolling desktops, which is the reconciler's job.
 * Returns null if the pool doesn't exist in this workspace.
 */
export async function updatePool(
  ctx: PoolContext,
  id: string,
  input: PoolUpdateInput
): Promise<PoolSummary | null> {
  const vmSpec = JSON.stringify({ cpu: input.cpu, memoryMb: input.memoryMb });
  const row = await queryOne<PoolRow>(
    `UPDATE vdi_pools
        SET name = $3,
            description = $4,
            min_ready = $5,
            vm_spec = $6::jsonb,
            enabled = $7,
            -- '' from the form means "workgroup" → store NULL, so the broker's COALESCE
            -- falls through to the join account instead of matching an empty string.
            sign_in_domain = NULLIF(TRIM($9::text), ''),
            -- COALESCE, not clamp: target_size is the ONLY size a pool has, so there is
            -- nothing left to clamp it against. The edit dialog sends null (keep the
            -- current target); the scale dialog sends the new number.
            target_size = COALESCE($8, target_size),
            -- COALESCE so a caller that predates connect_mode keeps the stored policy
            -- instead of silently resetting it to the default.
            connect_mode = COALESCE($10, connect_mode),
            updated_at = now()
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      RETURNING ${SELECT_COLS}`,
    [
      id,
      ctx.workspace,
      input.name,
      input.description,
      input.minReady,
      vmSpec,
      input.enabled,
      input.targetSize,
      input.signInDomain,
      input.connectMode,
    ],
    ctx.dbIdentifier
  );
  if (row) {
    console.log(`[API CALL] updatePool workspace=${ctx.workspace} pool=${id}`);
  }
  return row ? mapRow(row) : null;
}

/** Soft-delete a pool (deleted_at). Returns true if a row was marked. */
export async function softDeletePool(ctx: PoolContext, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE vdi_pools
        SET deleted_at = now(), updated_at = now()
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      RETURNING id`,
    [id, ctx.workspace],
    ctx.dbIdentifier
  );
  console.log(`[API CALL] softDeletePool workspace=${ctx.workspace} pool=${id} deleted=${rows.length > 0}`);
  return rows.length > 0;
}
