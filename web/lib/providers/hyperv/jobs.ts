// ============================================================================
// VDI provisioning job queue — the agent's consumer contract (SERVER-SIDE ONLY).
//
// The reconciler ENQUEUES create_desktop jobs into vdi_provisioning_jobs (the
// durable queue). The on-prem agent then, via the internal API, CLAIMS a job
// (claimNextJob), executes it against Hyper-V, and reports the outcome
// (completeJob). The DB is the source of truth + idempotency + audit; the agent
// holds no DB creds and no lifecycle logic — it's a thin executor.
//
// Concurrency: claim is ONE atomic UPDATE ... WHERE id = (SELECT … FOR UPDATE
// SKIP LOCKED LIMIT 1) — two agents never grab the same job. Workspace-scoped.
// ============================================================================

import { query, queryOne, executeCounted, parseJsonbColumn } from "@/lib/db";
import {
  VDI_JOB_VISIBILITY_TIMEOUT_MINUTES,
  VDI_JOB_STALE_MINUTES,
  VDI_JOB_ZOMBIE_MINUTES,
  VDI_JOB_PRIORITY_ADMIN,
} from "@/lib/vdi-broker-limits";
import { sendWake } from "@/lib/servicebus";
import { applyPartialSnapshot, type PartialVm } from "@/lib/providers/hyperv/snapshot";
import { setReplicaStatus } from "@/lib/providers/hyperv/goldenImages";
import { lifecycleStamp } from "./lifecycle";
import { getClusterHostWorkspace, linkedContexts } from "@/lib/workspace-links";
import type { MorpheusPoolConfig } from "@/lib/providers/morpheus/morpheus-config";

// Job types that target an existing VM by GUID (the vmId rides in the payload).
const VM_ACTION_JOB_TYPES = [
  "start_vm",
  "stop_vm",
  "force_stop_vm",
  "restart_vm",
  "delete_desktop",
  "delete_vm",
];

export interface JobContext {
  dbIdentifier: string;
  workspace: string;
}

// The fully-resolved clone spec the agent needs — joined from pool → golden →
// domain-join account at claim time (the raw payload only carries vmName + spec).
// NO credentials are ever included: the agent does djoin as its own service
// account, so it only needs the domain FQDN + target OU, never a secret.
export interface DesktopCloneSpec {
  goldenPath: string;
  vmName: string;
  domain: string | null;     // null = workgroup (not used today)
  machineOu: string | null;  // ou_override ?? domain account default_ou
  cpu: number;
  memoryMb: number;
  generation: number;
  vlanId: number;            // 0 = untagged (no pool VLAN field yet — see TODO)
}

// The Proxmox clone spec — for a pool that carries a TEMPLATE (vmid+node) instead of a
// golden VHDX. Field names match the proxmox-agent's CreateDesktopRequest json tags, so
// the agent parses this straight off the check-in `spec`. No credentials (the agent holds
// the Proxmox token).
export interface ProxmoxCloneSpec {
  templateId: number; // source template/VM VMID
  name: string;       // new VM name (the pool's generated vmName)
  full: boolean;      // full clone (true) vs linked (only works off a real template)
  node: string;       // Proxmox node the template lives on
  cores?: number;     // pool vCPU count (0/undefined = inherit the template's)
  memoryMb?: number;  // pool RAM in MB (0/undefined = inherit the template's)
}

// The Morpheus / HPE VM Essentials clone spec — for a pool that carries morpheus_config
// (the provision context for POST /api/instances). Keys match morpheus_config verbatim
// plus name + sizing; the morpheus-agent parses this straight off the check-in `spec`.
// `provider` discriminates it from the Proxmox / Hyper-V specs. No credentials (the agent
// holds its own Morpheus API account).
export interface MorpheusCloneSpec extends MorpheusPoolConfig {
  provider: "morpheus";
  name: string;      // new instance name (the pool's generated vmName)
  cores: number;     // pool vCPU count (0 = plan default)
  memoryMb: number;  // pool RAM in MB (0 = plan default)
}

export interface ClaimedJob {
  jobId: string;
  jobType: string; // create_desktop | delete_desktop | recycle_desktop | ...
  poolId: string | null;
  desktopId: string | null;
  hostId: string | null;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  vmId?: string; // target VM GUID for vm-action jobs (start/stop/restart/delete)
  /**
   * The name the target VM is EXPECTED to have. A destroy must verify this against the
   * live VM before it acts: a Proxmox VMID is recycled onto new guests, so a stale vm_id
   * in our row can address something that was never ours. Mismatch = refuse, don't guess.
   */
  vmName?: string;
  vmIds?: string[]; // target VM GUIDs a refresh_state job must report current state for
  spec?: DesktopCloneSpec | ProxmoxCloneSpec | MorpheusCloneSpec; // resolved for create_desktop jobs (Hyper-V golden OR Proxmox template OR Morpheus config)
  // AD provisioning specs (surfaced straight from payload for the agent). Only one is
  // ever set, per job type. adUser.password rides here and is redacted from the stored
  // payload once the job completes.
  adUser?: Record<string, unknown>; // create_ad_user (full spec) | disable_ad_user (just sam)
  adGroup?: Record<string, unknown>; // create_ad_group { name, ou }
  adMember?: Record<string, unknown>; // add_/remove_ad_group_member { groupDn, sam }
  // replicate_golden: { replicaId, sourcePath, targetPath } — copy a golden VHDX onto
  // the target cluster's storage (the agent robocopies source → target, async).
  replicate?: Record<string, unknown>;
}

interface JobRow {
  id: string;
  job_type: string;
  pool_id: string | null;
  desktop_id: string | null;
  host_id: string | null;
  payload: unknown;
  attempts: number;
  max_attempts: number;
}

/**
 * Atomically claim the next due, queued job for this tenant. The FOR UPDATE SKIP
 * LOCKED subquery is what lets multiple agents poll the same queue without ever
 * grabbing the same row. Marks the job 'running' + bumps attempts, and (for a
 * create job) advances its desktop pending -> cloning for visibility. Returns
 * null when the queue is empty.
 */
export async function claimNextJob(ctx: JobContext, clusterId?: string | null): Promise<ClaimedJob | null> {
  const row = await queryOne<JobRow>(
    `UPDATE vdi_provisioning_jobs
        SET state = 'running', started_at = now(), attempts = attempts + 1, updated_at = now()
      WHERE id = (
        SELECT id FROM vdi_provisioning_jobs
         WHERE workspace = $1
           -- MULTI-CLUSTER: only claim jobs for THIS agent's cluster (or legacy
           -- untagged jobs). This is what stops two agents in one workspace from
           -- stealing each other's work. $3 NULL (agent didn't report a cluster) =
           -- claim anything, preserving single-cluster behavior.
           AND ($3::text IS NULL OR cluster_id IS NULL OR cluster_id = $3::text)
           AND (
             -- normal: a due, queued job
             (state = 'queued' AND scheduled_at <= now())
             -- self-healing: a job an agent claimed but never reported back (it
             -- crashed/hung). Reclaim once the visibility window lapses — the
             -- window is longer than any real job, so a still-running job is
             -- never stolen, and re-exec is safe (createDesktop is idempotent).
             OR (state = 'running' AND attempts < max_attempts
                 AND started_at < now() - make_interval(mins => $2))
           )
         ORDER BY priority DESC, scheduled_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING id, job_type, pool_id, desktop_id, host_id, payload, attempts, max_attempts`,
    [ctx.workspace, VDI_JOB_VISIBILITY_TIMEOUT_MINUTES, clusterId ?? null],
    ctx.dbIdentifier
  );
  if (!row) return null;

  if (row.desktop_id && row.job_type === "create_desktop") {
    // Reconciler already counts 'pending' as in-flight, so this is purely a
    // visibility advance — it can never cause a double-create.
    await query(
      `UPDATE vdi_desktops
          SET lifecycle_state = 'cloning',
              provider_data = provider_data || ${lifecycleStamp("claim")},
              updated_at = now()
        WHERE id = $1 AND workspace = $2 AND lifecycle_state = 'pending'`,
      [row.desktop_id, ctx.workspace],
      ctx.dbIdentifier
    );
  }

  const payload = parseJsonbColumn<Record<string, unknown>>(row.payload, {});

  // For VM-action jobs (admin power commands + recycle/delete) the target VM GUID
  // rides in the payload; surface it top-level so the agent can act on it.
  const vmId =
    VM_ACTION_JOB_TYPES.includes(row.job_type) && typeof payload.vmId === "string"
      ? (payload.vmId as string)
      : undefined;

  const vmName =
    VM_ACTION_JOB_TYPES.includes(row.job_type) && typeof payload.vmName === "string"
      ? (payload.vmName as string)
      : undefined;

  // refresh_state carries the GUIDs to report current state for (in payload.vmIds).
  const vmIds =
    row.job_type === "refresh_state" && Array.isArray(payload.vmIds)
      ? (payload.vmIds as unknown[]).filter((v): v is string => typeof v === "string" && !!v)
      : undefined;

  // Resolve the full clone spec for create_desktop (join pool → golden → djoin
  // account). The agent gets a local goldenPath + domain/OU only — never a secret.
  //
  // MULTI-CLUSTER golden path: CSV storage is cluster-local, so the parent VHDX must be
  // resolved for the POOL's cluster. LEFT JOIN a 'ready' per-cluster replica keyed on the
  // pool's cluster_id and prefer it; fall back to the base image's path when there's no
  // replica — which is exactly the HOME/single-cluster case (no replicas → unchanged).
  // A pool on a NEW cluster with no ready replica falls back to the base (home-cluster)
  // path, which won't exist on its CSV → the agent's Test-Path check fails the clone LOUD
  // ("Golden image not found") instead of silently cloning garbage. Register a replica.
  let spec: DesktopCloneSpec | ProxmoxCloneSpec | MorpheusCloneSpec | undefined;
  if (row.job_type === "create_desktop" && row.pool_id) {
    // Proxmox or Morpheus pool? The clone source lives ON the pool (template vmid+node, or
    // the Morpheus provision context) — no golden join. One round trip for both.
    const px = await queryOne<{
      proxmox_template_vmid: number | null;
      proxmox_node: string | null;
      proxmox_full: number;
      morpheus_config: unknown;
      vm_spec: unknown;
    }>(
      `SELECT proxmox_template_vmid, proxmox_node, proxmox_full::int AS proxmox_full, morpheus_config, vm_spec
         FROM vdi_pools WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL LIMIT 1`,
      [row.pool_id, ctx.workspace],
      ctx.dbIdentifier
    );
    const morpheusCfg =
      px && px.morpheus_config != null
        ? parseJsonbColumn<MorpheusPoolConfig | null>(px.morpheus_config, null)
        : null;
    if (px && px.morpheus_config != null && !morpheusCfg) {
      // A Morpheus pool whose stored config doesn't parse is a broken row. Same as a Hyper-V
      // pool with no resolvable golden: no spec, so the agent fails the job LOUD through
      // job-result (throwing here would strand the already-claimed job in 'running').
      console.error(`[API CALL] claimNextJob: pool ${row.pool_id} has an unreadable morpheus_config — sending no spec`);
    } else if (px && morpheusCfg) {
      const mSpec = parseJsonbColumn<{ cpu?: number; memoryMb?: number }>(px.vm_spec, {});
      spec = {
        provider: "morpheus",
        name: String(payload.vmName ?? ""),
        zoneId: morpheusCfg.zoneId,
        siteId: morpheusCfg.siteId,
        layoutId: morpheusCfg.layoutId,
        planId: morpheusCfg.planId,
        imageId: morpheusCfg.imageId,
        networkId: morpheusCfg.networkId,
        datastoreId: morpheusCfg.datastoreId,
        storageTypeId: morpheusCfg.storageTypeId ?? null,
        rootVolumeGb: morpheusCfg.rootVolumeGb,
        resourcePoolId: morpheusCfg.resourcePoolId ?? null,
        uefi: morpheusCfg.uefi,
        secureBoot: morpheusCfg.secureBoot,
        tpm: morpheusCfg.tpm,
        cores: mSpec.cpu ?? 0,
        memoryMb: mSpec.memoryMb ?? 0,
      };
      console.log(`[API CALL] claimNextJob: morpheus clone spec resolved for pool ${row.pool_id}`);
    } else if (px && px.proxmox_template_vmid != null) {
      // Pool sizing lives in vm_spec JSONB (cpu / memoryMb). Pass it so the clone gets the
      // configured size instead of inheriting the template's hardware. 0 = agent leaves the
      // template's value (skips the resize).
      const pxSpec = parseJsonbColumn<{ cpu?: number; memoryMb?: number }>(px.vm_spec, {});
      spec = {
        templateId: px.proxmox_template_vmid,
        name: String(payload.vmName ?? ""),
        full: px.proxmox_full !== 0,
        node: px.proxmox_node ?? "",
        cores: pxSpec.cpu ?? 0,
        memoryMb: pxSpec.memoryMb ?? 0,
      };
    } else {
    const r = await queryOne<{
      golden_path: string;
      replica_path: string | null;
      ou_override: string | null;
      vm_spec: unknown;
      vlan_id: number;
      domain: string | null;
      default_ou: string | null;
    }>(
      `SELECT g.base_vhdx_path AS golden_path, r.base_vhdx_path AS replica_path,
              p.ou_override, p.vm_spec, p.vlan_id, d.domain, d.default_ou
         FROM vdi_pools p
         JOIN vdi_golden_images g
           ON g.id = p.golden_image_id AND g.workspace = p.workspace AND g.deleted_at IS NULL
         LEFT JOIN vdi_golden_image_replicas r
           ON r.golden_image_id = p.golden_image_id AND r.workspace = p.workspace
          AND r.cluster_id = p.cluster_id AND r.status = 'ready' AND r.deleted_at IS NULL
         LEFT JOIN vdi_domain_join_accounts d
           ON d.id = p.domain_join_account_id AND d.workspace = p.workspace AND d.deleted_at IS NULL
        WHERE p.id = $1 AND p.workspace = $2 AND p.deleted_at IS NULL
        LIMIT 1`,
      [row.pool_id, ctx.workspace],
      ctx.dbIdentifier
    );
    if (r) {
      const vmSpec = parseJsonbColumn<{ cpu?: number; memoryMb?: number; generation?: number }>(r.vm_spec, {});
      spec = {
        goldenPath: r.replica_path ?? r.golden_path, // per-cluster replica wins; base is the home fallback
        vmName: String(payload.vmName ?? ""),
        domain: r.domain,
        machineOu: r.ou_override ?? r.default_ou,
        cpu: vmSpec.cpu ?? 2,
        memoryMb: vmSpec.memoryMb ?? 4096,
        generation: vmSpec.generation ?? 2,
        vlanId: r.vlan_id ?? 0, // resolved from the pool (0 = untagged / switch default)
      };
    }
    }
  }

  // AD jobs carry their spec straight in the payload (baked at enqueue) — surface it
  // top-level so the agent reads job.adUser / job.adGroup / job.adMember directly.
  const asObj = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const adUser =
    row.job_type === "create_ad_user" || row.job_type === "disable_ad_user"
      ? asObj(payload.adUser)
      : undefined;
  const adGroup = row.job_type === "create_ad_group" ? asObj(payload.adGroup) : undefined;
  const adMember =
    row.job_type === "add_ad_group_member" || row.job_type === "remove_ad_group_member"
      ? asObj(payload.adMember)
      : undefined;
  // replicate_golden carries { replicaId, sourcePath, targetPath } in the payload.
  const replicate = row.job_type === "replicate_golden" ? asObj(payload.replicate) : undefined;

  console.log(`[API CALL] claimNextJob workspace=${ctx.workspace} job=${row.id} type=${row.job_type}`);
  return {
    jobId: row.id,
    jobType: row.job_type,
    poolId: row.pool_id,
    desktopId: row.desktop_id,
    hostId: row.host_id,
    payload,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    vmId,
    vmName,
    vmIds,
    spec,
    adUser,
    adGroup,
    adMember,
    replicate,
  };
}

export interface JobResultInput {
  jobId: string;
  success: boolean;
  /** On a successful create — the provisioned VM's handle + live IP. On a power
   *  action — the VM's resulting powerState so we can stamp it immediately. */
  desktop?: { vmId?: string; ipAddress?: string; hostId?: string; powerState?: string };
  /** On a refresh_state job — the current state of the requested VMs (patched into the snapshot). */
  vms?: PartialVm[];
  /** On a successful create_ad_user — the new user's sam + distinguishedName (NO password). */
  adUser?: { sam?: string; dn?: string };
  /** On a successful create_ad_group — the new group's name + distinguishedName. */
  adGroup?: { name?: string; dn?: string };
  error?: string;
}

/** Power-action job types that carry a resulting powerState to stamp. */
const POWER_JOB_TYPES = ["start_vm", "stop_vm", "force_stop_vm", "restart_vm"];

/**
 * Enqueue a tiny post-action state refresh for a few VM GUIDs. The agent reports just
 * those VMs' current state and we patch them into the live snapshot (applyPartialSnapshot)
 * — so a create/delete/power reflects in seconds, not on the next full cluster sweep.
 * HIGH priority, single attempt (the full sweep is the backstop). Routed to the VM's
 * cluster. HIDDEN from the Activity tab (GET /api/jobs filters out job_type='refresh_state').
 */
async function enqueueRefreshState(
  ctx: JobContext,
  clusterId: string | null,
  vmIds: string[],
  keySuffix: string
): Promise<void> {
  const ids = [...new Set(vmIds.filter((v) => typeof v === "string" && v))];
  if (ids.length === 0) return;
  await enqueueJob(ctx, {
    jobType: "refresh_state",
    clusterId,
    payload: { vmIds: ids },
    priority: VDI_JOB_PRIORITY_ADMIN,
    maxAttempts: 1,
    idempotencyKey: `refresh_state:${ids.slice().sort().join(",")}:${keySuffix}`,
  });
}

/**
 * Record a job's outcome and advance the desktop lifecycle.
 *  - success + create_desktop -> desktop 'available' (vm_id / ip / host set)
 *  - success + delete_desktop -> desktop row soft-deleted
 *  - failure -> requeued with a 30s backoff until max_attempts, then 'failed'
 *    and the desktop is marked 'error'
 * Only acts on a job currently 'running' in this workspace (ignores replays).
 */
export async function completeJob(ctx: JobContext, input: JobResultInput): Promise<void> {
  const job = await queryOne<{
    job_type: string;
    desktop_id: string | null;
    pool_id: string | null;
    cluster_id: string | null;
    payload: unknown;
    attempts: number;
    max_attempts: number;
  }>(
    `SELECT job_type, desktop_id, pool_id, cluster_id, payload, attempts, max_attempts
       FROM vdi_provisioning_jobs
      WHERE id = $1 AND workspace = $2 AND state = 'running'
      LIMIT 1`,
    [input.jobId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!job) {
    console.warn(`[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} not running (ignored)`);
    return;
  }

  if (input.success) {
    await query(
      `UPDATE vdi_provisioning_jobs
          SET state = 'succeeded', finished_at = now(), updated_at = now()
        WHERE id = $1 AND workspace = $2`,
      [input.jobId, ctx.workspace],
      ctx.dbIdentifier
    );

    // A refresh_state job just reports the CURRENT state of a few VMs (post-action fast
    // feedback). Patch them straight into the live snapshot both tabs read — it never
    // touches desktop lifecycle. requestedIds come from the job payload (so we can DROP the
    // ones the agent no longer found). These jobs are hidden from the Activity tab.
    if (job.job_type === "refresh_state") {
      // Best-effort: a patch hiccup must never fail the job-result (the full sweep backstops).
      try {
        const requested = parseJsonbColumn<{ vmIds?: string[] }>(job.payload, {}).vmIds ?? [];
        await applyPartialSnapshot(ctx, job.cluster_id, input.vms ?? [], requested);
      } catch (e) {
        console.error(`[API CALL] completeJob refresh_state patch failed (non-fatal): ${String(e)}`);
      }
      console.log(`[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} type=refresh_state SUCCEEDED`);
      return;
    }

    // A replicate_golden copy finished: the golden VHDX now exists on the target cluster's
    // storage. Flip the replica 'ready' so clones on that cluster resolve it (claimNextJob
    // only uses 'ready' replicas). replicaId rides in the job payload.
    if (job.job_type === "replicate_golden") {
      const replicaId = parseJsonbColumn<{ replicate?: { replicaId?: string } }>(job.payload, {})
        .replicate?.replicaId;
      if (replicaId) await setReplicaStatus(ctx, replicaId, "ready");
      console.log(`[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} type=replicate_golden SUCCEEDED replica=${replicaId ?? "?"}`);
      return;
    }

    // reap_orphans is RETIRED — nothing enqueues it any more. A pattern-matched sweep
    // destroyed VMs on the strength of "we have no row for it", which is a description of
    // our own bugs, not of debris. Only a human-pointed delete may destroy a VM now.
    // Kept as a no-op so a job still sitting in a queue from before can complete instead
    // of failing forever.
    if (job.job_type === "reap_orphans") {
      console.warn(
        `[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} type=reap_orphans IGNORED — the reap sweep is retired`
      );
      return;
    }

    // AD provisioning results — update OUR action log (vdi_ad_users) / pool config
    // (grant_group_dn) and REDACT the create_ad_user password from the stored payload.
    // These jobs never touch desktop lifecycle or the snapshot; handle + return early.
    if (
      job.job_type === "create_ad_user" ||
      job.job_type === "disable_ad_user" ||
      job.job_type === "create_ad_group" ||
      job.job_type === "add_ad_group_member" ||
      job.job_type === "remove_ad_group_member"
    ) {
      if (job.job_type === "create_ad_user") {
        const sam =
          input.adUser?.sam ??
          parseJsonbColumn<{ adUser?: { sam?: string } }>(job.payload, {}).adUser?.sam ??
          "";
        if (sam) {
          await query(
            `UPDATE vdi_ad_users
                SET status = 'provisioned', user_dn = COALESCE($3::text, user_dn), updated_at = now()
              WHERE workspace = $1::text AND sam = $2::text AND deleted_at IS NULL`,
            [ctx.workspace, sam, input.adUser?.dn ?? null],
            ctx.dbIdentifier
          );
        }
        await redactAdUserPassword(ctx, input.jobId);
      } else if (job.job_type === "disable_ad_user") {
        const sam = parseJsonbColumn<{ adUser?: { sam?: string } }>(job.payload, {}).adUser?.sam ?? "";
        if (sam) {
          await query(
            `UPDATE vdi_ad_users SET status = 'disabled', updated_at = now()
              WHERE workspace = $1::text AND sam = $2::text AND deleted_at IS NULL`,
            [ctx.workspace, sam],
            ctx.dbIdentifier
          );
        }
      } else if (job.job_type === "create_ad_group" && job.pool_id && input.adGroup?.dn) {
        // Stamp the new group's DN onto the pool — now users can be added to it.
        await query(
          `UPDATE vdi_pools SET grant_group_dn = $3::text, updated_at = now()
            WHERE workspace = $1::text AND id = $2::uuid AND deleted_at IS NULL`,
          [ctx.workspace, job.pool_id, input.adGroup.dn],
          ctx.dbIdentifier
        );
      }
      // add/remove_ad_group_member: nothing to persist (entitlement is the source of truth).
      console.log(`[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} type=${job.job_type} SUCCEEDED`);
      return;
    }

    if (job.desktop_id && job.job_type === "create_desktop") {
      const updated = await query<{ id: string }>(
        `UPDATE vdi_desktops
            SET lifecycle_state = 'available',
                vm_id = COALESCE($3, vm_id),
                ip_address = COALESCE($4, ip_address),
                host_id = COALESCE($5, host_id),
                provider_data = provider_data || ${lifecycleStamp("job-complete")},
                updated_at = now()
          WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
          RETURNING id`,
        [
          job.desktop_id,
          ctx.workspace,
          input.desktop?.vmId ?? null,
          input.desktop?.ipAddress ?? null,
          input.desktop?.hostId ?? null,
        ],
        ctx.dbIdentifier
      );
      // 0 rows = the desktop row vanished (purged/soft-deleted) while its clone was in
      // flight, so a real VM is now running that NOTHING owns. Log it loud — silence
      // here is how orphans accumulate unnoticed.
      if (updated.length === 0) {
        console.error(
          `[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} ORPHAN RISK: create succeeded (vmId=${input.desktop?.vmId ?? "?"}) but desktop ${job.desktop_id} is gone — the VM is unmanaged on the host.`
        );
      }
    } else if (job.job_type === "delete_desktop" || job.job_type === "delete_vm") {
      // Soft-delete the managed desktop row so a removed VM stops lingering as a stale
      // "Running" row. Match by the job's desktop_id when present (delete_desktop), OR
      // by the removed VM's GUID (delete_vm — e.g. a Cluster-tab delete of a MANAGED
      // desktop, which carries no desktop_id). A truly unmanaged raw VM matches nothing.
      //
      // SAME statement: drop the VM from the cached inventory (hyperv_cluster_state.vms).
      // The agent just reported the VM REMOVED, so we know it's gone — leaving it in the
      // last snapshot made the Desktops page show it as a lingering "unmanaged" VM until
      // the next full sweep while Activity said "Delete succeeded". Matched by GUID (job
      // result / enqueue payload / the retired row) or by the retired row's name, scoped
      // to the job's cluster. vms_synced_at is untouched (this isn't a full gather).
      const deletedPayloadVmId = parseJsonbColumn<{ vmId?: string }>(job.payload, {}).vmId;
      // The agent's snapshot is stored once per LINKED workspace (host + its guest
      // workspaces — see lib/workspace-links.ts), so prune it in all of them, not just the
      // workspace that ran the delete. Both lookups are cached. If the link lookup fails
      // we still retire the desktop and prune THIS workspace (logged loudly) — the other
      // copies self-heal on the next full check-in, so a failed lookup never fails the job.
      let familyWorkspaces: string[] = [ctx.workspace];
      try {
        const host = (await getClusterHostWorkspace(ctx.workspace)) ?? ctx.workspace;
        familyWorkspaces = (await linkedContexts({ dbIdentifier: ctx.dbIdentifier, workspace: host })).map(
          (c) => c.workspace
        );
        if (!familyWorkspaces.includes(ctx.workspace)) familyWorkspaces.push(ctx.workspace);
      } catch (e) {
        console.error(
          `[API CALL] completeJob workspace=${ctx.workspace} linked-workspace lookup failed — pruning this workspace only: ${String(e)}`
        );
      }
      const pruned = await query<{ cluster_id: string }>(
        `WITH gone AS (
           UPDATE vdi_desktops
              SET deleted_at = now(),
                  provider_data = provider_data
                                  || jsonb_build_object('retiredBy', 'job-complete')
                                  || ${lifecycleStamp("job-complete")},
                  updated_at = now()
            WHERE workspace = $1::text AND deleted_at IS NULL
              AND (id = $2::uuid OR vm_id = $3::text)
            RETURNING vm_id, vm_name
         ),
         ids AS (
           SELECT vm_id AS v FROM gone WHERE vm_id IS NOT NULL
           UNION SELECT $3::text WHERE $3::text IS NOT NULL
           UNION SELECT $4::text WHERE $4::text IS NOT NULL
         ),
         names AS (
           SELECT vm_name AS n FROM gone WHERE vm_name IS NOT NULL
         )
         UPDATE hyperv_cluster_state cs
            SET vms = (
                  SELECT COALESCE(jsonb_agg(e), '[]'::jsonb)
                    FROM jsonb_array_elements(cs.vms) e
                   WHERE NOT (e->>'vmId' IN (SELECT v FROM ids) OR e->>'name' IN (SELECT n FROM names))
                )
          WHERE cs.workspace IN (SELECT jsonb_array_elements_text($6::jsonb))
            AND ($5::text IS NULL OR cs.cluster_id = $5::text)
            AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(cs.vms) e
                   WHERE e->>'vmId' IN (SELECT v FROM ids) OR e->>'name' IN (SELECT n FROM names)
                )
          RETURNING cs.cluster_id`,
        [
          ctx.workspace,
          job.desktop_id,
          input.desktop?.vmId ?? null,
          typeof deletedPayloadVmId === "string" ? deletedPayloadVmId : null,
          job.cluster_id ?? null,
          JSON.stringify(familyWorkspaces),
        ],
        ctx.dbIdentifier
      );
      console.log(
        `[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} ${job.job_type}: desktop retired, inventory pruned rows written=${pruned.length} (workspaces=${familyWorkspaces.length})`
      );
    } else if (
      job.desktop_id &&
      POWER_JOB_TYPES.includes(job.job_type) &&
      input.desktop?.powerState
    ) {
      // Power-state freshness: stamp the VM's resulting state onto the row NOW so
      // the UI reflects start/stop immediately, instead of waiting for the next
      // reconcile snapshot. Merged into provider_data (same field the snapshot writes).
      //
      // Deliberately does NOT touch last_seen_at. That column means "a host report named
      // this VM", and it is the clock the snapshot's retire grace runs off. A power result
      // is us reporting our OWN action, not the host confirming the VM exists — stamping it
      // here reset that clock on every action, so a phantom row could never age out. This
      // is the single write that gave last_seen_at two meanings.
      await query(
        `UPDATE vdi_desktops
            SET provider_data = provider_data || jsonb_build_object('powerState', $3::text),
                updated_at = now()
          WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL`,
        [job.desktop_id, ctx.workspace, input.desktop.powerState],
        ctx.dbIdentifier
      );
    }

    // Fast feedback: after the action, ask the agent for JUST these VMs' current state and
    // patch them into the snapshot NOW (seconds) rather than waiting for the next full
    // cluster sweep. A tiny high-priority refresh_state job, HIDDEN from the Activity tab.
    //
    // The target GUID usually comes back on input.desktop.vmId (create/power), but a raw
    // delete_vm of an UNMANAGED VM reports no desktop handle — so fall back to the vmId the
    // job was enqueued with. Without this the deleted VM lingers in the snapshot until the
    // next full sweep (the "still there after succeeded" bug).
    const payloadVmId = parseJsonbColumn<{ vmId?: string }>(job.payload, {}).vmId;
    const refreshVmId =
      input.desktop?.vmId ??
      (VM_ACTION_JOB_TYPES.includes(job.job_type) && typeof payloadVmId === "string"
        ? payloadVmId
        : undefined);
    if (
      refreshVmId &&
      (job.job_type === "create_desktop" ||
        job.job_type === "delete_desktop" ||
        job.job_type === "delete_vm" ||
        POWER_JOB_TYPES.includes(job.job_type))
    ) {
      // Best-effort: never let the fast-refresh enqueue break the job-result.
      try {
        await enqueueRefreshState(ctx, job.cluster_id, [refreshVmId], input.jobId);
      } catch (e) {
        console.error(`[API CALL] completeJob enqueue refresh_state failed (non-fatal): ${String(e)}`);
      }
    }

    console.log(`[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} type=${job.job_type} SUCCEEDED`);
    return;
  }

  // Failure → retry with backoff, or give up after max_attempts.
  const willRetry = job.attempts < job.max_attempts;
  const nextState = willRetry ? "queued" : "failed";
  // $3 is cast to ::text in EVERY occurrence: asyncpg (the Python DB gateway)
  // deduces a parameter's type per-use and rejects a mismatch — `state = $3`
  // wants varchar while `$3 = 'queued'` wants text → AmbiguousParameterError.
  // The explicit cast pins it to one type (text → varchar assign is implicit).
  await query(
    `UPDATE vdi_provisioning_jobs
        SET state = $3::text,
            last_error = $4,
            scheduled_at = CASE WHEN $3::text = 'queued' THEN now() + make_interval(secs => 30) ELSE scheduled_at END,
            finished_at = CASE WHEN $3::text = 'failed' THEN now() ELSE finished_at END,
            updated_at = now()
      WHERE id = $1 AND workspace = $2`,
    [input.jobId, ctx.workspace, nextState, (input.error ?? "unknown error").slice(0, 2000)],
    ctx.dbIdentifier
  );
  // On a terminal failure, surface it on the desktop row so the UI stops showing
  // an in-progress state forever. For a create that's 'error'; for a delete we
  // ALSO drop back to 'error' (not 'deleting') — the row is broken but visible,
  // and the deleteDesktop state-guard (`lifecycle_state <> 'deleting'`) lets the
  // user re-trigger the teardown from 'error'.
  if (!willRetry && job.desktop_id && (job.job_type === "create_desktop" || job.job_type === "delete_desktop")) {
    await query(
      `UPDATE vdi_desktops
          SET lifecycle_state = 'error',
              error_message = $3,
              provider_data = provider_data || ${lifecycleStamp("job-failed")},
              updated_at = now()
        WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL`,
      [job.desktop_id, ctx.workspace, (input.error ?? "job failed").slice(0, 2000)],
      ctx.dbIdentifier
    );
  }
  // replicate_golden terminal failure → mark the replica 'error' so the UI shows the copy
  // failed (and clones on that cluster keep falling back to the base path / staying short)
  // instead of leaving it stuck 'replicating' forever.
  if (!willRetry && job.job_type === "replicate_golden") {
    const replicaId = parseJsonbColumn<{ replicate?: { replicaId?: string } }>(job.payload, {})
      .replicate?.replicaId;
    if (replicaId) await setReplicaStatus(ctx, replicaId, "error");
  }
  // create_ad_user terminal failure → stamp OUR action log 'error' + redact the
  // now-moot password so a failed create never leaves a secret in the payload.
  if (!willRetry && job.job_type === "create_ad_user") {
    const sam = parseJsonbColumn<{ adUser?: { sam?: string } }>(job.payload, {}).adUser?.sam ?? "";
    if (sam) {
      await query(
        `UPDATE vdi_ad_users SET status = 'error', error_message = $3::text, updated_at = now()
          WHERE workspace = $1::text AND sam = $2::text AND deleted_at IS NULL`,
        [ctx.workspace, sam, (input.error ?? "provisioning failed").slice(0, 2000)],
        ctx.dbIdentifier
      );
    }
    await redactAdUserPassword(ctx, input.jobId);
  }
  console.log(`[API CALL] completeJob workspace=${ctx.workspace} job=${input.jobId} FAILED retry=${willRetry}`);
}

/**
 * Strip the initial password from a create_ad_user job's stored payload once the job is
 * terminal (created or failed) — the account exists (or won't) and the temp password is
 * moot (must-change-at-next-logon). The password only ever lives in the row for the brief
 * in-flight window; this closes it. Best-effort: a redaction miss must not fail the job
 * result, but we log LOUD because it means a secret lingered.
 */
async function redactAdUserPassword(ctx: JobContext, jobId: string): Promise<void> {
  try {
    await query(
      `UPDATE vdi_provisioning_jobs
          SET payload = payload #- '{adUser,password}'::text[], updated_at = now()
        WHERE id = $1::uuid AND workspace = $2::text`,
      [jobId, ctx.workspace],
      ctx.dbIdentifier
    );
  } catch (e) {
    console.error(`[API CALL] redactAdUserPassword FAILED job=${jobId}: ${String(e)}`);
  }
}

/**
 * Dead-letter stale INTERACTIVE jobs. A power/refresh job that has sat 'queued' (never
 * claimed) longer than VDI_JOB_STALE_MINUTES is EXPIRED — moved to the terminal 'expired'
 * state so a returning agent never replays hours-old intent (the "agent was down, user
 * kept clicking, then a flood of stale starts fired on reconnect" case). Flipping it out
 * of 'queued' also clears the desktop's `busy` lock (busy = has a queued/running job), so
 * a row stuck "Working…" behind a dead agent unsticks itself.
 *
 * SCOPE — deliberately ONLY power + refresh_state jobs:
 *   - create_desktop is owned by the reconciler (desired-state; it re-enqueues the real
 *     gap) + a stable idempotency key, so it can't flood; expiring it would strand its
 *     'pending' desktop row with no job to advance it.
 *   - delete_desktop is idempotent (a replayed stale delete is a harmless no-op) and its
 *     row already reads 'deleting' — let it complete/retry.
 * So we only reap jobs whose INTENT is meaningless once stale. Cluster-scoped like
 * claim/reconcile, and called BEFORE the claim on each reconcile check-in — so on an
 * agent's reconnect, stale intent is cleared, not executed. ONE set-based UPDATE.
 * Returns the number expired.
 */
export async function expireStaleJobs(ctx: JobContext, clusterId?: string | null): Promise<number> {
  const expired = await executeCounted(
    `UPDATE vdi_provisioning_jobs
        SET state = 'expired', finished_at = now(), updated_at = now(),
            last_error = 'expired: queued > ' || $2::int || ' min without agent pickup'
      WHERE workspace = $1::text
        AND state = 'queued'
        AND job_type IN ('start_vm','stop_vm','force_stop_vm','restart_vm','refresh_state')
        AND scheduled_at < now() - make_interval(mins => $2::int)
        AND ($3::text IS NULL OR cluster_id IS NULL OR cluster_id = $3::text)
      RETURNING id`,
    [ctx.workspace, VDI_JOB_STALE_MINUTES, clusterId ?? null],
    ctx.dbIdentifier
  );
  if (expired > 0) {
    console.log(`[API CALL] expireStaleJobs workspace=${ctx.workspace} cluster=${clusterId ?? "-"} expired=${expired}`);
  }
  return expired;
}

/**
 * Dead-letter IMMORTAL jobs: stuck 'running' past VDI_JOB_ZOMBIE_MINUTES with
 * attempts >= max_attempts, so nothing can ever reclaim or expire them —
 * claimNextJob's visibility-timeout reclaim requires attempts < max_attempts, and
 * expireStaleJobs only looks at 'queued'.
 *
 * Why it matters beyond tidiness: a create_desktop zombie leaves its desktop row in an
 * in-flight state, and the reconciler counts those against VDI_POOL_MAX_INFLIGHT_CLONES.
 * Four zombies = that pool never provisions again, with no error anywhere. So this also
 * flips the abandoned row to 'error', which frees the in-flight slot and surfaces it in
 * "Purge errored". The row stays counted in `total` (deliberate — that's what stops a
 * runaway from spawning fresh slots every tick).
 *
 * ONE statement: the job UPDATE feeds the desktop UPDATE via its RETURNING (reading a
 * data-modifying CTE's output is well-defined; only cross-CTE VISIBILITY is not, and
 * these touch different tables). Cluster-scoped like claim/reconcile. Returns counts.
 */
export async function expireZombieJobs(
  ctx: JobContext,
  clusterId?: string | null
): Promise<{ jobs: number; desktops: number }> {
  const rows = await query<{ jobs: number; desktops: number }>(
    `WITH dead AS (
       UPDATE vdi_provisioning_jobs
          SET state = 'failed', finished_at = now(), updated_at = now(),
              last_error = 'abandoned: stuck running > ' || $2::int
                           || ' min at max attempts (agent never reported a result)'
        WHERE workspace = $1::text
          AND state = 'running'
          AND attempts >= max_attempts
          AND started_at < now() - make_interval(mins => $2::int)
          AND ($3::text IS NULL OR cluster_id IS NULL OR cluster_id = $3::text)
        RETURNING desktop_id
     ),
     stuck AS (
       UPDATE vdi_desktops
          SET lifecycle_state = 'error',
              provider_data = provider_data || ${lifecycleStamp("zombie-sweep")},
              error_message = 'Provisioning job was abandoned (no result after '
                              || $2::int || ' min) — this row was holding an in-flight '
                              || 'slot. Purge it to free the pool.',
              updated_at = now()
        WHERE workspace = $1::text
          AND deleted_at IS NULL
          AND lifecycle_state IN ('pending','cloning','specializing','joining','preparing')
          AND id IN (SELECT desktop_id FROM dead WHERE desktop_id IS NOT NULL)
        RETURNING 1
     )
     SELECT (SELECT COUNT(*)::int FROM dead)  AS jobs,
            (SELECT COUNT(*)::int FROM stuck) AS desktops`,
    [ctx.workspace, VDI_JOB_ZOMBIE_MINUTES, clusterId ?? null],
    ctx.dbIdentifier
  );
  const out = { jobs: rows[0]?.jobs ?? 0, desktops: rows[0]?.desktops ?? 0 };
  if (out.jobs > 0) {
    // error level: a zombie means an agent died mid-job or a result was rejected —
    // both worth noticing, and each freed desktop was starving its pool.
    console.error(
      `[API CALL] expireZombieJobs workspace=${ctx.workspace} cluster=${clusterId ?? "-"} dead-lettered=${out.jobs} job(s), freed=${out.desktops} stuck desktop row(s) from in-flight`
    );
  }
  return out;
}

export interface EnqueueJobInput {
  jobType: string;
  poolId?: string | null;
  desktopId?: string | null;
  hostId?: string | null;
  /** Which cluster's agent must run this. Only that cluster claims it + gets woken. */
  clusterId?: string | null;
  payload?: Record<string, unknown>;
  priority?: number;
  /** Retry budget. Admin commands pass 1 (don't reboot a VM 3x on a transient miss). */
  maxAttempts?: number;
  /** Dedupe key — a double-click / retry with the same key never enqueues twice. */
  idempotencyKey: string;
}

/**
 * Insert a job into the queue. Used by the admin command routes (power on/off/
 * reboot/delete) — the agent picks it up on its next check-in, HIGHEST PRIORITY
 * FIRST, so an interactive command isn't stuck behind a slow clone. ON CONFLICT
 * makes a repeated idempotency_key a no-op.
 */
export async function enqueueJob(ctx: JobContext, input: EnqueueJobInput): Promise<void> {
  await query(
    `INSERT INTO vdi_provisioning_jobs
        (workspace, job_type, cluster_id, pool_id, desktop_id, host_id, idempotency_key, payload, priority, max_attempts)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     ON CONFLICT (workspace, idempotency_key) DO NOTHING`,
    [
      ctx.workspace,
      input.jobType,
      input.clusterId ?? null,
      input.poolId ?? null,
      input.desktopId ?? null,
      input.hostId ?? null,
      input.idempotencyKey,
      JSON.stringify(input.payload ?? {}),
      input.priority ?? 0,
      input.maxAttempts ?? 3,
    ],
    ctx.dbIdentifier
  );
  console.log(
    `[API CALL] enqueueJob workspace=${ctx.workspace} cluster=${input.clusterId ?? "-"} type=${input.jobType} priority=${input.priority ?? 0}`
  );
  // Ring THIS cluster's wake doorbell so its agent drains NOW instead of on its next
  // poll. Best-effort (never throws) — the agent's poll loop is the backstop.
  await sendWake(input.clusterId ?? null, `job:${input.jobType}`);
}

export type PurgeResult = {
  /** rows soft-deleted — the agent reports no VM by that name */
  purgedRows: number;
  /** rows deliberately LEFT ALONE because their VM is alive on the host */
  keptWithVm: number;
  /** true when we have no trusted inventory for this cluster, so nothing was purged */
  noInventory: boolean;
  /** the pool's cluster — so the caller can reconcile/wake without re-querying */
  clusterId: string | null;
};

/**
 * Purge a pool's dead rows. DATABASE ONLY — this NEVER issues a delete to the host.
 *
 * Why it can't: the old version destroyed VMs it judged "orphans", where orphan meant
 * "matches the pool's naming pattern and we have no row for it". That is deleting on the
 * strength of our own ignorance — and every failure mode we have (a lost vm_id stamp, a
 * recycled VMID, a partial snapshot) manufactures exactly that condition. So the reap
 * sweep is gone, and a VM is destroyed only when a human points at a specific one (the
 * desktop trash button or the Cluster tab).
 *
 * What it does now, ONE rule: soft-delete the rows the agent's live inventory says have
 * no VM. Rows whose VM IS alive are left alone — purging those would leave the VM running
 * and unmanaged while the reconciler clones a duplicate to replace the row we just
 * deleted, which is how one click silently doubles your VM count.
 *
 * That makes this the same decision the snapshot sync already makes; the button is just an
 * on-demand trigger for it, and needs no agent round-trip.
 *
 * ONE set-based statement (no loop, no N+1). Soft-delete only, recoverable via deleted_at.
 */
export async function purgePoolDesktops(ctx: JobContext, poolId: string): Promise<PurgeResult> {
  // The pool's cluster tells us WHICH inventory is authoritative for its desktops.
  const pool = await queryOne<{ cluster_id: string | null }>(
    `SELECT cluster_id FROM vdi_pools
      WHERE id = $1::uuid AND workspace = $2::text AND deleted_at IS NULL LIMIT 1`,
    [poolId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!pool) throw new Error("Pool not found");

  // No cluster / no snapshot = no ground truth, so nothing is purged. "We don't know"
  // must never round down to "delete it".
  const rows = await query<{ purged: string | null; kept: number; have_inventory: number }>(
    `WITH inv AS (
       SELECT cs.vms
         FROM hyperv_cluster_state cs
        WHERE cs.workspace = $1::text AND cs.cluster_id = $2::text
        LIMIT 1
     ),
     live AS (
       SELECT e->>'name' AS vm_name, e->>'vmId' AS vm_id
         FROM inv, jsonb_array_elements(inv.vms) e
     ),
     -- An empty inventory is a failed gather, never an empty cluster.
     ok AS (SELECT (SELECT COUNT(*) FROM live) > 0 AS have_inventory),
     doomed AS (
       SELECT d.id, d.vm_name
         FROM vdi_desktops d
        WHERE d.workspace = $1::text
          AND d.pool_id = $3::uuid
          AND d.deleted_at IS NULL
          AND d.lifecycle_state <> 'deleting'
          AND (SELECT have_inventory FROM ok)
          -- NAME only. No "unless its vm_id is still in the list" escape hatch: a row
          -- holding a STALE id (one the hypervisor recycled onto another row's VM) matched
          -- by id and so could never be purged — the phantom-row bug. Name is identity.
          AND NOT EXISTS (SELECT 1 FROM live l WHERE l.vm_name = d.vm_name)
          -- Something is actively working on it; its job owns the row, not this button.
          AND NOT EXISTS (
            SELECT 1 FROM vdi_provisioning_jobs j
             WHERE j.workspace = d.workspace AND j.desktop_id = d.id
               AND j.state IN ('queued','running')
          )
     ),
     del AS (
       UPDATE vdi_desktops
          SET deleted_at = now(),
              updated_at = now(),
              error_message = 'Purged: the agent reports no VM by this name in the cluster',
              provider_data = provider_data
                              || jsonb_build_object('retiredBy', 'purge')
                              || ${lifecycleStamp("purge")}
        WHERE workspace = $1::text
          AND id IN (SELECT id FROM doomed)
       RETURNING vm_name
     )
     SELECT (SELECT string_agg(vm_name, ',' ORDER BY vm_name) FROM del) AS purged,
            (SELECT COUNT(*)::int
               FROM vdi_desktops d
              WHERE d.workspace = $1::text AND d.pool_id = $3::uuid
                AND d.deleted_at IS NULL AND d.vm_id IS NOT NULL) AS kept,
            (SELECT have_inventory::int FROM ok) AS have_inventory`,
    [ctx.workspace, pool.cluster_id, poolId],
    ctx.dbIdentifier
  );

  const purged = rows[0]?.purged ?? "";
  const purgedRows = purged ? purged.split(",").length : 0;
  const keptWithVm = rows[0]?.kept ?? 0;
  const noInventory = (rows[0]?.have_inventory ?? 0) === 0;
  const clusterId = pool.cluster_id ?? null;

  if (noInventory) {
    console.error(
      `[API CALL] purgePoolDesktops workspace=${ctx.workspace} pool=${poolId} REFUSED — no trusted VM inventory for cluster=${pool.cluster_id ?? "-"} (the agent has not reported one yet). Nothing purged.`
    );
  } else {
    console.log(
      `[API CALL] purgePoolDesktops workspace=${ctx.workspace} pool=${poolId} purgedRows=${purgedRows} keptWithVm=${keptWithVm} (DB only — no VM was touched)` +
        (purged ? ` purged=[${purged}]` : "")
    );
  }
  return { purgedRows, keptWithVm, noInventory, clusterId };
}
