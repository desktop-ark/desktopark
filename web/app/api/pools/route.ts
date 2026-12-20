import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  sanitizeInput,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import {
  validatePoolInput,
  validateMorpheusConfig,
  VDI_POOL_LIMITS,
  type PoolInputFields,
} from "@/lib/validation";
import type { MorpheusPoolConfig } from "@/lib/providers/morpheus/morpheus-config";
import {
  listPools,
  createPool,
  countActivePools,
  poolDesktopCounts,
  clusterCapacityByCluster,
  capacityForCluster,
  EMPTY_POOL_COUNTS,
} from "@/lib/providers/hyperv/pools";
import { decideProvision } from "@/lib/vdi-provision-decision";
import { sendWake } from "@/lib/servicebus";
import type { AssignmentModel } from "@/lib/providers/hyperv/broker";

// ============================================================================
// VDI pool management (Layer 1) — list + create. Pools are pure DB policy rows;
// creating one runs no PowerShell. Workspace-scoped, soft-delete only.
//
//   GET  /api/pools  -> list pools in the workspace
//   POST /api/pools  -> create a pool (validated; pins to image's current version)
// ============================================================================

export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);

  try {
    const ctx = { dbIdentifier, workspace };
    // Three flat set-based queries (pools + aggregate counts + per-cluster capacity) —
    // never a per-pool loop.
    const [pools, counts, capByCluster] = await Promise.all([
      listPools(ctx, VDI_POOL_LIMITS.maxPoolsPerWorkspace),
      poolDesktopCounts(ctx),
      clusterCapacityByCluster(ctx),
    ]);
    const enriched = pools.map((p) => {
      // THIS pool's cluster, resolved by the SAME rule the reconciler uses (capacityForCluster)
      // — an inline `.get(clusterId ?? "")` here is what let the dashboard show "Cloning" while
      // the reconciler was paused: it silently found nothing for an untagged pool and dropped
      // the gate, while the reconciler fell back to an arbitrary cluster's snapshot.
      const cap = capacityForCluster(capByCluster, p.clusterId);
      const freeGb = cap?.storageFreeGb ?? null;
      const stats = counts.get(p.id) ?? EMPTY_POOL_COUNTS;
      // WHY this pool is / isn't cloning — the same function the reconciler uses, now
      // genuinely fed the SAME inputs. It used to receive storageFreeGb and nothing else,
      // leaving the per-cluster floors and the memory reading undefined
      // here but defined there: one pure function, two different answers. The badge could
      // read "Target met" while the reconciler was actually paused.
      // Pure computation — cap came from the set read above.
      const provision = decideProvision({
        enabled: p.enabled,
        inflight: stats.creating,
        total: stats.total,
        targetSize: p.targetSize ?? 0,
        storageFreeGb: freeGb,
        storageVolumeName: cap?.storageVolumeName ?? null,
        storageFloorGb: cap?.storageFloorGb ?? null,
        memoryFreeMb: cap?.memoryFreeMb ?? null,
        memoryFloorMb: cap?.memoryFloorMb ?? null,
        // In-flight rows with no live job behind them. Never changes the math — it
        // stops a pool held short by a dead row from reporting a cheerful "Target met".
        stalled: stats.stalled,
        // Desktops the agent no longer sees — same input the reconciler passes.
        missing: stats.missing,
      });
      return {
        ...p,
        stats,
        // DERIVED, not recomputed. This used to be its own `freeGb < VDI_STORAGE_FREE_FLOOR_GB`
        // test against the GLOBAL constant, ignoring the cluster's configured floor — a
        // second answer to a question decideProvision had already answered correctly.
        storagePaused: provision.reason === "low_storage",
        storageFreeGb: freeGb,
        provision,
      };
    });
    console.log(
      `[API CALL] GET /api/pools returned ${pools.length} pool(s) for workspace=${workspace}`
    );
    return NextResponse.json(enriched);
  } catch (error) {
    console.error(`[API CALL] GET /api/pools error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  // Admin-only write: re-checked here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    let body: PoolInputFields;
    try {
      body = (await req.json()) as PoolInputFields;
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    // Centralized input validation — field errors are user-actionable.
    const valid = validatePoolInput(body);
    if (!valid.valid) {
      return NextResponse.json({ error: valid.error }, { status: 400 });
    }

    // Morpheus pool? Store the NORMALIZED config (known keys, exact types) — never the raw
    // body object. validatePoolInput already rejected a malformed one; re-run to get `value`.
    let morpheusConfig: MorpheusPoolConfig | null = null;
    if (body.morpheusConfig !== undefined && body.morpheusConfig !== null) {
      const m = validateMorpheusConfig(body.morpheusConfig);
      if (!m.valid) {
        return NextResponse.json({ error: m.error }, { status: 400 });
      }
      morpheusConfig = {
        ...m.value,
        networkId: sanitizeInput(m.value.networkId),
        resourcePoolId: m.value.resourcePoolId === null ? null : sanitizeInput(m.value.resourcePoolId),
      };
    }

    const maxPools = VDI_POOL_LIMITS.maxPoolsPerWorkspace;

    // Cap + image-existence + version-pin + insert happen in ONE atomic statement
    // (see createPool). null = guard not met; diagnose below for the right message.
    const pool = await createPool(
      ctx,
      {
        name: sanitizeInput(String(body.name)),
        description: typeof body.description === "string" ? sanitizeInput(body.description) : "",
        assignmentModel: String(body.assignmentModel) as AssignmentModel,
        goldenImageId: String(body.goldenImageId),
        minReady: Number(body.minReady),
        vlanId: Number(body.vlanId ?? 0),
        // Which cluster provisions this pool. Optional (null = legacy/single-cluster);
        // required for correct routing once a workspace has more than one cluster.
        clusterId:
          typeof (body as Record<string, unknown>).clusterId === "string" &&
          (body as Record<string, unknown>).clusterId
            ? String((body as Record<string, unknown>).clusterId)
            : null,
        cpu: Number(body.cpu),
        memoryMb: Number(body.memoryMb),
        // Proxmox: clone off a template (vmid+node) instead of a golden image.
        proxmoxTemplateVmid:
          (body as Record<string, unknown>).proxmoxTemplateVmid != null &&
          (body as Record<string, unknown>).proxmoxTemplateVmid !== "" &&
          Number((body as Record<string, unknown>).proxmoxTemplateVmid) > 0
            ? Number((body as Record<string, unknown>).proxmoxTemplateVmid)
            : null,
        proxmoxNode:
          typeof (body as Record<string, unknown>).proxmoxNode === "string"
            ? sanitizeInput(String((body as Record<string, unknown>).proxmoxNode))
            : null,
        proxmoxFull: (body as Record<string, unknown>).proxmoxFull !== false,
        // Morpheus: provision context (validated + normalized above); null = not a Morpheus pool.
        morpheusConfig,
      },
      maxPools,
      userid
    );

    if (!pool) {
      // Rare failure path only — one query to tell cap-hit from bad-image.
      const existing = await countActivePools(ctx);
      if (existing >= maxPools) {
        return NextResponse.json(
          { error: `Maximum ${maxPools} pools per workspace` },
          { status: 400 }
        );
      }
      if (morpheusConfig) {
        // A Morpheus insert has no image join, so only the cap guard can null it (a race
        // with another create). Generic — there is no field to point at.
        return NextResponse.json({ error: "Pool could not be created. Please try again." }, { status: 400 });
      }
      return NextResponse.json({ error: "Invalid golden image selection" }, { status: 400 });
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_pool_created",
      "vdi_pool",
      pool.id,
      { name: pool.name, assignmentModel: pool.assignmentModel }
    );

    // Ring the cluster's wake doorbell so the agent reconciles NOW and starts the
    // first clone, instead of waiting for its next scheduled reconcile tick.
    await sendWake(pool.clusterId, "pool_created");

    return NextResponse.json(pool, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] POST /api/pools error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
