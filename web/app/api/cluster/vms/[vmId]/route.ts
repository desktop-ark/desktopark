import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  requireWorkspace,
  requireAdminFromDb,
  logActivity,
} from "@/app/api/auth/dostuff";
import { validateUuid } from "@/lib/validation";
import { query, parseJsonbColumn } from "@/lib/db";
import { enqueueJob } from "@/lib/providers/hyperv/jobs";
import {
  CLUSTER_VM_DELETE_MAX_ATTEMPTS,
  VDI_JOB_PRIORITY_ADMIN,
} from "@/lib/vdi-broker-limits";

// ============================================================================
// DELETE /api/cluster/vms/:vmId — raw host-VM teardown from the Cluster view.
//
// The agent can remove ANY VM by GUID, so this deletes managed AND unmanaged VMs
// (used to reclaim orphaned clones + free CSV space). It ENQUEUES a delete_vm
// job; the agent runs hardDeleteVm (Stop-VM + Remove-VM + delete attached disks)
// on its next check-in. Irreversible by design (reclaiming disk requires it) — so
// it is gated: workspace-scoped auth, a server-side PROVENANCE check (only VMs WE
// cloned — a vdi_desktops row for the GUID; the UI hides the button for the rest), a
// confirm dialog, an audit-log row, and the target must exist in the last inventory.
// ============================================================================

interface RawVm {
  vmId?: string;
  name?: string;
  node?: string;
}

interface ClusterStateRow {
  cluster_id: string | null;
  vms: unknown;
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ vmId: string }> }
) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  // Admin-only: tearing down a host VM is irreversible. Re-checked against the
  // DB here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const actor = userid ?? "unknown";
  const ts = new Date().toISOString();

  const { vmId } = await params;
  if (!validateUuid(vmId).valid) {
    return NextResponse.json({ error: "Invalid VM ID" }, { status: 400 });
  }

  try {
    // Bound the target to what the agent actually reported, and capture WHICH
    // cluster it lives in — the delete job must carry that cluster_id so the
    // post-delete snapshot refresh patches the right cluster's inventory (a null
    // cluster makes applyPartialSnapshot skip the prune → the row lingers). One
    // query for all of the workspace's cluster-state rows (one per cluster, so a
    // handful at most); the VM lookup is an in-memory scan, never a per-VM query.
    const stateRows = await query<ClusterStateRow>(
      `SELECT cluster_id, vms FROM hyperv_cluster_state WHERE workspace = $1`,
      [workspace],
      dbIdentifier
    );
    let target: RawVm | undefined;
    let clusterId: string | null = null;
    for (const row of stateRows) {
      const found = parseJsonbColumn<RawVm[]>(row.vms, []).find((v) => v.vmId === vmId);
      if (found) {
        target = found;
        clusterId = row.cluster_id;
        break;
      }
    }
    if (!target) {
      return NextResponse.json(
        { error: "VM not found in inventory" },
        { status: 404 }
      );
    }

    // SERVER-SIDE guard by PROVENANCE (double-checks the UI, which hides the button):
    // a VM is deletable ONLY if WE provisioned it — a vdi_desktops row exists for this
    // GUID (live OR soft-deleted, so an orphaned clone still qualifies). A VM we didn't
    // clone (server / infra) is refused. Rename-proof + fail-closed, never a name prefix.
    const name = target.name ?? "";
    const ours = await query<{ id: string }>(
      `SELECT id FROM vdi_desktops
        WHERE workspace = $1 AND vm_id = $2 AND pool_id IS NOT NULL
        LIMIT 1`,
      [workspace, vmId],
      dbIdentifier
    );
    if (ours.length === 0) {
      console.warn(
        `[API CALL] ${ts} cluster delete BLOCKED (not provisioned by us) vm=${name} vmId=${vmId} by ${actor}`
      );
      return NextResponse.json(
        { error: "This VM is protected from deletion" },
        { status: 403 }
      );
    }

    // Stable idempotency key → a double-click / concurrent request dedupes to one
    // job (ON CONFLICT DO NOTHING). host_id stays null: the agent resolves the VM
    // cluster-aware by GUID, so it finds the owning node itself.
    await enqueueJob(
      { dbIdentifier, workspace },
      {
        jobType: "delete_vm",
        clusterId, // route the job + its post-delete refresh to the VM's own cluster
        // vmName lets the Activity tab show the target (no desktop row to join for a
        // raw VM) — /api/jobs falls back to payload->>'vmName'.
        payload: { vmId, vmName: name },
        priority: VDI_JOB_PRIORITY_ADMIN,
        maxAttempts: CLUSTER_VM_DELETE_MAX_ATTEMPTS,
        idempotencyKey: `delete_vm:${vmId}`,
      }
    );

    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    await logActivity(
      dbIdentifier,
      workspace,
      actor,
      "cluster_vm_deleted",
      "vm",
      vmId,
      { name, node: target.node ?? null },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} cluster delete ENQUEUED vm=${name} (${vmId}) node=${target.node ?? "?"} by ${actor}`
    );
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} cluster delete error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
