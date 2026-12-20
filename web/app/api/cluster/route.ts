import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, requireWorkspace } from "@/app/api/auth/dostuff";
import { query, parseJsonbColumn } from "@/lib/db";
import { isClusterIsolatedWorkspace } from "@/lib/workspace-links";

// ============================================================================
// GET /api/cluster — read-only cluster view.
//
// Returns the agent's latest self-discovered state: every cluster node (up/down)
// and the FULL VM inventory, each VM tagged `provisioned` (we cloned it, so it is
// ours to delete). Source is hyperv_cluster_state (pushed on check-in) — NOT
// authoritative for provisioning, purely observational.
//
// It does NOT tag VMs "managed" any more. That flag was a SECOND server-side answer to
// "does this VM have a desktop row?", computed here on one identity rule while
// listDesktops computed it on another — so the two lists disagreed and a desktop could
// render twice. The client now answers it once, by joining the two lists on the name.
// ============================================================================

interface ClusterStateRow {
  nodes: unknown;
  vms: unknown;
  volumes: unknown;
  updated_at: string;
}

interface RawNode {
  name?: string;
  state?: string;
  cpuPercent?: number | null;
  totalMemMB?: number | null;
  freeMemMB?: number | null;
  totalDiskGB?: number | null;
  freeDiskGB?: number | null;
}
interface RawVm {
  vmId?: string;
  name?: string;
  state?: string;
  node?: string;
  // Enriched snapshot fields (cheap/eager specs from Get-VM; IP via Get-VMNetworkAdapter).
  ipAddress?: string | null;
  memStartupMB?: number | null;
  processorCount?: number | null;
  generation?: number | null;
  version?: string | null;
  creationTime?: string | null;
}
interface RawVolume {
  name?: string;
  path?: string;
  freeGB?: number;
  sizeGB?: number;
  pctFree?: number;
}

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
    // ONE current row per cluster (the snapshot writer upserts per cluster_id and
    // never writes a blank key), so there's nothing to reconcile: read the rows and
    // flatten them. The blank-key filter is belt-and-braces against any legacy orphan.
    const states = await query<ClusterStateRow & { cluster_id: string }>(
      `SELECT cluster_id, nodes, vms, volumes, updated_at FROM hyperv_cluster_state
        WHERE workspace = $1 AND COALESCE(cluster_id, '') <> ''
        ORDER BY cluster_id LIMIT 200`,
      [workspace],
      dbIdentifier
    );

    // ONE fact from ONE set-based query (never a per-VM lookup):
    //  - provisioned = this VM's GUID maps to a desktop we cloned, INCLUDING soft-deleted
    //                  ones (an orphaned clone still counts) → the DELETE provenance.
    // pool_id IS NOT NULL scopes to desktops WE actually cloned.
    //
    // KEYED ON THE GUID, deliberately. The VM name is a friendly LABEL, not an identity —
    // identity is the hypervisor's own handle (the GUID on Hyper-V). Keying deletability
    // on a label means a renamed VM, or any VM that happens to carry a name we once used,
    // inherits a Delete button. The GUID says "this is the exact object we created".
    //
    // NOT capped: this is a ground-truth membership set. A LIMIT here would silently make
    // real clones look un-deletable.
    const provisioned = await query<{ vm_id: string }>(
      `SELECT DISTINCT vm_id FROM vdi_desktops
        WHERE workspace = $1 AND pool_id IS NOT NULL AND vm_id IS NOT NULL`,
      [workspace],
      dbIdentifier
    );
    const provisionedIds = new Set(provisioned.map((d) => d.vm_id));

    // A GUEST workspace (lib/workspace-links.ts) shares its host's cluster, so the
    // snapshot holds the HOST's VMs too. Show a guest only VMs its own pools cloned —
    // the host's desktops and infra VMs never reach a guest browser.
    const isolated = await isClusterIsolatedWorkspace(workspace);

    const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

    // One current row per cluster → nothing to reconcile. Flatten each cluster's row
    // into the combined lists, tagged by cluster. No sort, no dedupe — the row is the
    // truth. (VMs/nodes/volumes never span clusters, so a plain concat is correct.)
    const nodes: unknown[] = [];
    const vms: unknown[] = [];
    const volumes: unknown[] = [];
    let updatedAt: string | null = null;

    for (const s of states) {
      const cluster = s.cluster_id || "";
      for (const n of parseJsonbColumn<RawNode[]>(s.nodes, [])) {
        if (!n.name) continue;
        nodes.push({
          cluster,
          name: n.name,
          state: n.state ?? "Unknown",
          cpuPercent: num(n.cpuPercent),
          totalMemMB: num(n.totalMemMB),
          freeMemMB: num(n.freeMemMB),
          totalDiskGB: num(n.totalDiskGB),
          freeDiskGB: num(n.freeDiskGB),
        });
      }
      for (const v of parseJsonbColumn<RawVm[]>(s.vms, [])) {
        const vmId = v.vmId ?? "";
        if (isolated && !(vmId && provisionedIds.has(vmId))) continue;
        vms.push({
          cluster,
          vmId,
          name: v.name ?? "",
          state: v.state ?? "",
          node: v.node ?? "",
          provisioned: vmId ? provisionedIds.has(vmId) : false, // DB provenance → deletable
          ipAddress: typeof v.ipAddress === "string" ? v.ipAddress : null,
          memStartupMB: num(v.memStartupMB),
          processorCount: num(v.processorCount),
          creationTime: typeof v.creationTime === "string" ? v.creationTime : null,
          updatedAt: s.updated_at, // this cluster's snapshot time — the freshness of EVERY VM in it (managed or not)
        });
      }
      for (const vol of parseJsonbColumn<RawVolume[]>(s.volumes, [])) {
        volumes.push({
          cluster,
          name: vol.name ?? "",
          path: vol.path ?? "",
          freeGB: typeof vol.freeGB === "number" ? vol.freeGB : 0,
          sizeGB: typeof vol.sizeGB === "number" ? vol.sizeGB : 0,
          pctFree: typeof vol.pctFree === "number" ? vol.pctFree : 0,
        });
      }
      if (!updatedAt || (s.updated_at && s.updated_at > updatedAt)) updatedAt = s.updated_at;
    }

    console.log(
      `[API CALL] GET /api/cluster workspace=${workspace} isolated=${isolated} clusters=${states.length} nodes=${nodes.length} vms=${vms.length} volumes=${volumes.length} (deduped)`
    );
    return NextResponse.json({ nodes, vms, volumes, updatedAt });
  } catch (error) {
    console.error(`[API CALL] GET /api/cluster error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
