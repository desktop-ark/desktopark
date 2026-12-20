// ============================================================================
// VDI golden-image data access — Layer 1 management (SERVER-SIDE ONLY)
//
// A golden image is a versioned, generalized parent VHDX that pools clone from.
// This module is the CRUD over vdi_golden_images that the admin API routes call.
// "Register" points the control plane at an ALREADY-prepared VHDX (prep_status
// 'ready'); the separate prep workflow (generalize a source VM -> image) is what
// builds one from scratch and sets prep_status itself.
//
// All ops are workspace-scoped (row-level isolation). Deletes are SOFT
// (deleted_at) per policy — never a hard DELETE.
// ============================================================================

import { query, queryOne, parseJsonbColumn } from "@/lib/db";
import { sendWake } from "@/lib/servicebus";
import {
  VDI_REPLICATE_JOB_PRIORITY,
  VDI_REPLICATE_MAX_ATTEMPTS,
} from "@/lib/vdi-broker-limits";

export interface ImageContext {
  dbIdentifier: string;
  workspace: string;
}

export interface ImageSpecDefaults {
  cpu?: number;
  memoryMb?: number;
  generation?: number;
  vhdSizeGb?: number;
}

export interface GoldenImageSummary {
  id: string;
  name: string;
  description: string;
  osType: string;
  hostId: string | null;
  baseVhdxPath: string;
  version: number;
  generalized: boolean;
  fslogixBaked: boolean;
  agentBaked: boolean;
  prepStatus: string;
  sourceVmName: string | null;
  specDefaults: ImageSpecDefaults;
  createdAt: string;
}

export interface ImageRegisterInput {
  name: string;
  description: string;
  osType: string;
  hostId: string | null;
  baseVhdxPath: string;
  sourceVmName: string | null;
  fslogixBaked: boolean;
  agentBaked: boolean;
  cpu: number;
  memoryMb: number;
  generation: number;
  vhdSizeGb?: number;
}

export interface ImageUpdateInput {
  name: string;
  description: string;
  fslogixBaked: boolean;
  agentBaked: boolean;
}

// Booleans cast to int in SQL so we don't depend on the DB gateway's boolean
// serialization; spec_defaults is JSONB → comes back as a string, parsed below.
interface ImageRow {
  id: string;
  name: string;
  description: string;
  os_type: string;
  host_id: string | null;
  base_vhdx_path: string;
  version: number;
  generalized_int: number;
  fslogix_baked_int: number;
  agent_baked_int: number;
  prep_status: string;
  source_vm_name: string | null;
  spec_defaults: unknown;
  created_at: string;
}

const SELECT_COLS = `id, name, description, os_type, host_id, base_vhdx_path, version,
  generalized::int AS generalized_int, fslogix_baked::int AS fslogix_baked_int,
  agent_baked::int AS agent_baked_int, prep_status, source_vm_name, spec_defaults, created_at`;

function mapRow(row: ImageRow): GoldenImageSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    osType: row.os_type,
    hostId: row.host_id,
    baseVhdxPath: row.base_vhdx_path,
    version: row.version,
    generalized: row.generalized_int === 1,
    fslogixBaked: row.fslogix_baked_int === 1,
    agentBaked: row.agent_baked_int === 1,
    prepStatus: row.prep_status,
    sourceVmName: row.source_vm_name,
    specDefaults: parseJsonbColumn<ImageSpecDefaults>(row.spec_defaults, {}),
    createdAt: row.created_at,
  };
}

export async function listGoldenImages(ctx: ImageContext, limit: number): Promise<GoldenImageSummary[]> {
  const rows = await query<ImageRow>(
    `SELECT ${SELECT_COLS}
       FROM vdi_golden_images
      WHERE workspace = $1 AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT $2`,
    [ctx.workspace, limit],
    ctx.dbIdentifier
  );
  return rows.map(mapRow);
}

export async function getGoldenImage(ctx: ImageContext, id: string): Promise<GoldenImageSummary | null> {
  const row = await queryOne<ImageRow>(
    `SELECT ${SELECT_COLS}
       FROM vdi_golden_images
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      LIMIT 1`,
    [id, ctx.workspace],
    ctx.dbIdentifier
  );
  return row ? mapRow(row) : null;
}

export async function countActiveGoldenImages(ctx: ImageContext): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM vdi_golden_images WHERE workspace = $1 AND deleted_at IS NULL`,
    [ctx.workspace],
    ctx.dbIdentifier
  );
  return row?.cnt ?? 0;
}

/** Count active pools pinned to this image — guards delete of an in-use image. */
export async function countPoolsUsingImage(ctx: ImageContext, imageId: string): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM vdi_pools
      WHERE workspace = $1 AND golden_image_id = $2 AND deleted_at IS NULL`,
    [ctx.workspace, imageId],
    ctx.dbIdentifier
  );
  return row?.cnt ?? 0;
}

/**
 * Register an EXISTING, already-prepared golden VHDX: prep_status='ready',
 * generalized=true, version 1. (The prep workflow is what creates an image from
 * scratch by generalizing a source VM and advances prep_status itself.)
 */
export async function registerGoldenImage(
  ctx: ImageContext,
  input: ImageRegisterInput,
  createdBy: string
): Promise<GoldenImageSummary> {
  const spec = JSON.stringify({
    cpu: input.cpu,
    memoryMb: input.memoryMb,
    generation: input.generation,
    ...(input.vhdSizeGb !== undefined ? { vhdSizeGb: input.vhdSizeGb } : {}),
  });
  const row = await queryOne<ImageRow>(
    `INSERT INTO vdi_golden_images
       (workspace, name, description, os_type, host_id, base_vhdx_path, version,
        generalized, fslogix_baked, agent_baked, prep_status, source_vm_name,
        spec_defaults, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 1, true, $7, $8, 'ready', $9, $10::jsonb, $11)
     RETURNING ${SELECT_COLS}`,
    [
      ctx.workspace,
      input.name,
      input.description,
      input.osType,
      input.hostId,
      input.baseVhdxPath,
      input.fslogixBaked,
      input.agentBaked,
      input.sourceVmName,
      spec,
      createdBy,
    ],
    ctx.dbIdentifier
  );
  if (!row) {
    // RETURNING on a successful INSERT always yields a row; null means the write
    // silently produced nothing — surface it rather than fake success.
    throw new Error("Golden image insert returned no row");
  }
  console.log(`[API CALL] registerGoldenImage workspace=${ctx.workspace} image=${row.id}`);
  return mapRow(row);
}

/**
 * Update the MUTABLE metadata of an image (name/description/feature flags).
 * base_vhdx_path and version are intentionally NOT updatable here — changing the
 * disk is a re-register / re-capture, not an edit. Returns null if not found.
 */
export async function updateGoldenImage(
  ctx: ImageContext,
  id: string,
  input: ImageUpdateInput
): Promise<GoldenImageSummary | null> {
  const row = await queryOne<ImageRow>(
    `UPDATE vdi_golden_images
        SET name = $3,
            description = $4,
            fslogix_baked = $5,
            agent_baked = $6,
            updated_at = now()
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      RETURNING ${SELECT_COLS}`,
    [id, ctx.workspace, input.name, input.description, input.fslogixBaked, input.agentBaked],
    ctx.dbIdentifier
  );
  if (row) {
    console.log(`[API CALL] updateGoldenImage workspace=${ctx.workspace} image=${id}`);
  }
  return row ? mapRow(row) : null;
}

/** Soft-delete an image (deleted_at). Returns true if a row was marked. */
export async function softDeleteGoldenImage(ctx: ImageContext, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE vdi_golden_images
        SET deleted_at = now(), updated_at = now()
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      RETURNING id`,
    [id, ctx.workspace],
    ctx.dbIdentifier
  );
  console.log(`[API CALL] softDeleteGoldenImage workspace=${ctx.workspace} image=${id} deleted=${rows.length > 0}`);
  return rows.length > 0;
}

// ============================================================================
// Per-cluster golden replicas — map one logical golden to its per-cluster VHDX
// path (CSV is cluster-local). The clone spec resolves the path by the pool's
// cluster_id (see claimNextJob), so a golden must have a 'ready' replica on every
// cluster whose pools clone from it — except the home cluster, which falls back to
// the base image path. Workspace-scoped, soft-delete only.
// ============================================================================

export interface GoldenImageReplica {
  id: string;
  goldenImageId: string;
  clusterId: string;
  baseVhdxPath: string;
  status: string;
  notes: string;
  createdAt: string;
}

interface ReplicaRow {
  id: string;
  golden_image_id: string;
  cluster_id: string;
  base_vhdx_path: string;
  status: string;
  notes: string;
  created_at: string;
}

const REPLICA_COLS = `id, golden_image_id, cluster_id, base_vhdx_path, status, notes, created_at`;

function mapReplica(row: ReplicaRow): GoldenImageReplica {
  return {
    id: row.id,
    goldenImageId: row.golden_image_id,
    clusterId: row.cluster_id,
    baseVhdxPath: row.base_vhdx_path,
    status: row.status,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

/** List the per-cluster replicas registered for one golden image. */
export async function listGoldenReplicas(
  ctx: ImageContext,
  goldenImageId: string,
  limit: number
): Promise<GoldenImageReplica[]> {
  const rows = await query<ReplicaRow>(
    `SELECT ${REPLICA_COLS}
       FROM vdi_golden_image_replicas
      WHERE workspace = $1 AND golden_image_id = $2 AND deleted_at IS NULL
      ORDER BY cluster_id ASC
      LIMIT $3`,
    [ctx.workspace, goldenImageId, limit],
    ctx.dbIdentifier
  );
  return rows.map(mapReplica);
}

export interface ReplicaRegisterInput {
  goldenImageId: string;
  clusterId: string;
  baseVhdxPath: string;
  status?: string; // defaults to 'ready' (an already-copied disk); use 'replicating' while a copy runs
  notes?: string;
}

/**
 * Register (or re-point) the per-cluster replica of a golden. Fails LOUD if the image
 * doesn't exist or the target cluster isn't a registered cluster — we never want a
 * replica pointing at a cluster the agent will never check in for (a silent dead path).
 * Idempotent per (image, cluster): re-registering updates the path/status in place.
 */
export async function registerGoldenReplica(
  ctx: ImageContext,
  input: ReplicaRegisterInput,
  createdBy: string
): Promise<GoldenImageReplica> {
  // Guard 1: the image exists in this workspace.
  const img = await queryOne<{ id: string }>(
    `SELECT id FROM vdi_golden_images WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL LIMIT 1`,
    [input.goldenImageId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!img) throw new Error("Golden image not found");

  // Guard 2: the cluster is actually registered (an agent has checked in for it). Stops a
  // typo'd cluster_id from creating a replica no clone will ever resolve.
  const cluster = await queryOne<{ cluster_id: string }>(
    `SELECT cluster_id FROM hyperv_clusters WHERE workspace = $1 AND cluster_id = $2 LIMIT 1`,
    [ctx.workspace, input.clusterId],
    ctx.dbIdentifier
  );
  if (!cluster) throw new Error("Cluster not registered — deploy its agent first");

  const status = input.status ?? "ready";
  // Upsert on the (workspace, image, cluster) unique index → re-register updates in place.
  const row = await queryOne<ReplicaRow>(
    `INSERT INTO vdi_golden_image_replicas
        (workspace, golden_image_id, cluster_id, base_vhdx_path, status, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (workspace, golden_image_id, cluster_id) WHERE deleted_at IS NULL
       DO UPDATE SET base_vhdx_path = EXCLUDED.base_vhdx_path, status = EXCLUDED.status,
                     notes = EXCLUDED.notes, updated_at = now()
     RETURNING ${REPLICA_COLS}`,
    [
      ctx.workspace,
      input.goldenImageId,
      input.clusterId,
      input.baseVhdxPath,
      status,
      input.notes ?? "",
      createdBy,
    ],
    ctx.dbIdentifier
  );
  if (!row) throw new Error("Golden replica upsert returned no row");
  console.log(
    `[API CALL] registerGoldenReplica workspace=${ctx.workspace} image=${input.goldenImageId} cluster=${input.clusterId} status=${status}`
  );
  return mapReplica(row);
}

export interface ReplicateInput {
  goldenImageId: string;
  clusterId: string;
  targetPath: string; // where the copy lands on the target cluster's CSV (the future parent)
  sourcePath: string; // where to copy FROM (UNC/share reachable from the target cluster)
  notes?: string;
}

/**
 * Automate a replica: upsert the replica row as 'replicating' (so clones won't touch the
 * half-copied file — claimNextJob only resolves 'ready' replicas) and enqueue a
 * replicate_golden job to the TARGET cluster's agent, which robocopies source → target and
 * reports back (completeJob flips the row 'ready'/'error'). Same guards as register. The
 * job is RE-ARMED on the (workspace, key) unique index so re-triggering a failed copy isn't
 * a silent no-op (the deadlock lesson) — a still-running copy is left alone.
 */
export async function replicateGoldenReplica(
  ctx: ImageContext,
  input: ReplicateInput,
  createdBy: string
): Promise<GoldenImageReplica> {
  const img = await queryOne<{ id: string }>(
    `SELECT id FROM vdi_golden_images WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL LIMIT 1`,
    [input.goldenImageId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!img) throw new Error("Golden image not found");

  const cluster = await queryOne<{ cluster_id: string }>(
    `SELECT cluster_id FROM hyperv_clusters WHERE workspace = $1 AND cluster_id = $2 LIMIT 1`,
    [ctx.workspace, input.clusterId],
    ctx.dbIdentifier
  );
  if (!cluster) throw new Error("Cluster not registered — deploy its agent first");

  // Upsert the replica row as 'replicating' with the TARGET path (the future parent).
  const replica = await queryOne<ReplicaRow>(
    `INSERT INTO vdi_golden_image_replicas
        (workspace, golden_image_id, cluster_id, base_vhdx_path, status, notes, created_by)
     VALUES ($1, $2, $3, $4, 'replicating', $5, $6)
     ON CONFLICT (workspace, golden_image_id, cluster_id) WHERE deleted_at IS NULL
       DO UPDATE SET base_vhdx_path = EXCLUDED.base_vhdx_path, status = 'replicating',
                     notes = EXCLUDED.notes, updated_at = now()
     RETURNING ${REPLICA_COLS}`,
    [ctx.workspace, input.goldenImageId, input.clusterId, input.targetPath, input.notes ?? "", createdBy],
    ctx.dbIdentifier
  );
  if (!replica) throw new Error("Golden replica upsert returned no row");

  // Enqueue the copy job, routed to the TARGET cluster's agent. RE-ARM on conflict so a
  // re-triggered copy after a failure actually re-queues (never a silent no-op); a copy
  // that's already queued/running is left alone.
  await query(
    `INSERT INTO vdi_provisioning_jobs
        (workspace, job_type, cluster_id, idempotency_key, payload, priority, max_attempts)
     VALUES ($1::text, 'replicate_golden', $2::text, $3::text, $4::jsonb, $5::int, $6::int)
     ON CONFLICT (workspace, idempotency_key) DO UPDATE
        SET state = 'queued', attempts = 0, scheduled_at = now(),
            started_at = NULL, finished_at = NULL, last_error = NULL,
            payload = EXCLUDED.payload, priority = EXCLUDED.priority,
            max_attempts = EXCLUDED.max_attempts, updated_at = now()
      WHERE vdi_provisioning_jobs.state NOT IN ('queued','running')`,
    [
      ctx.workspace,
      input.clusterId,
      `replicate_golden:${replica.id}`,
      JSON.stringify({
        replicate: { replicaId: replica.id, sourcePath: input.sourcePath, targetPath: input.targetPath },
      }),
      VDI_REPLICATE_JOB_PRIORITY,
      VDI_REPLICATE_MAX_ATTEMPTS,
    ],
    ctx.dbIdentifier
  );
  // Wake the target cluster's agent so the copy starts on the next check-in, not the next poll.
  await sendWake(input.clusterId, "replicate_golden");

  console.log(
    `[API CALL] replicateGoldenReplica workspace=${ctx.workspace} image=${input.goldenImageId} cluster=${input.clusterId} replica=${replica.id}`
  );
  return mapReplica(replica);
}

/** Flip a replica's status (used by completeJob when a replicate_golden job finishes). */
export async function setReplicaStatus(
  ctx: ImageContext,
  replicaId: string,
  status: "ready" | "error"
): Promise<void> {
  await query(
    `UPDATE vdi_golden_image_replicas SET status = $3::text, updated_at = now()
      WHERE workspace = $1::text AND id = $2::uuid AND deleted_at IS NULL`,
    [ctx.workspace, replicaId, status],
    ctx.dbIdentifier
  );
  console.log(`[API CALL] setReplicaStatus workspace=${ctx.workspace} replica=${replicaId} status=${status}`);
}

/** Soft-delete a replica (by its own id). Returns true if a row was marked. */
export async function softDeleteGoldenReplica(ctx: ImageContext, replicaId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE vdi_golden_image_replicas
        SET deleted_at = now(), updated_at = now()
      WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
      RETURNING id`,
    [replicaId, ctx.workspace],
    ctx.dbIdentifier
  );
  console.log(`[API CALL] softDeleteGoldenReplica workspace=${ctx.workspace} replica=${replicaId} deleted=${rows.length > 0}`);
  return rows.length > 0;
}
