// ============================================================================
// Host snapshot ingestion — the READ half of web-first Hyper-V admin.
//
// The on-prem agent can't be reached inbound (it's in the DMZ), so it PUSHES a
// read-only host snapshot (live VM power state + health) on each check-in. We
// stamp that live state onto the matching vdi_desktops rows so the control-plane
// UI shows truthful on/off + a heartbeat — without ever reaching into the DMZ.
//
// SERVER-SIDE ONLY. Workspace-scoped. One SET-BASED update — never a per-VM loop.
// ============================================================================

import { query } from "@/lib/db";
import { INFLIGHT_STATES_SQL, lifecycleStamp } from "./lifecycle";

export interface SnapshotNode {
  name?: string;
  state?: string; // Up | Down | Paused | ...
  // Per-node health (null when the node was unreachable for the health fan-out).
  cpuPercent?: number | null;
  totalMemMB?: number | null;
  freeMemMB?: number | null;
  totalDiskGB?: number | null;
  freeDiskGB?: number | null;
}

export interface SnapshotVm {
  vmId?: string;
  name?: string;
  state?: string; // Running | Off | Saved | Paused | ...
  node?: string;  // the cluster node currently hosting it
  // Enriched fields the agent projects from Get-VM (cheap/eager) + bulk IP lookup.
  ipAddress?: string | null;
  memStartupMB?: number | null;
  processorCount?: number | null;
  generation?: number | null;
  version?: string | null;
  creationTime?: string | null;
  // Guest OS the agent read host-side from Integration Services KVP (null =
  // unknown: off VM / no IS / Linux without the KVP daemon). This is the source
  // for RAW (unmanaged) Cluster-view VMs. MANAGED desktops instead take their OS
  // from their pool's golden image (vdi_golden_images.os_type) — always known,
  // even when off — so "unknown" here never means "assume Linux".
  os?: string | null;
}

export interface SnapshotVolume {
  name?: string;    // CSV name or drive letter
  path?: string;    // friendly mount path
  freeGB?: number;
  sizeGB?: number;
  pctFree?: number;
}

export interface HostSnapshot {
  hostname?: string;
  cpuPercent?: number;
  totalMemMB?: number;
  freeMemMB?: number;
  totalDiskGB?: number;
  freeDiskGB?: number;
  nodes?: SnapshotNode[];
  vms?: SnapshotVm[];
  volumes?: SnapshotVolume[];
  /**
   * Set by the agent when `vms` hit its own list cap and is therefore INCOMPLETE.
   * A truncated list must never be stored as the cluster inventory: every desktop past
   * the cap would look vanished and drop out of the desktops list.
   *
   * NOTE: no shipping agent truncates any more (the Proxmox cap that set this was
   * removed). Kept because the guard must stay wire-compatible with an older agent
   * still in the field — a flag we stop honoring is a flag that stops protecting.
   */
  vmsTruncated?: boolean;
  /**
   * Set by the agent when the per-node VM fan-out did not complete for every UP node
   * (a node blew its budget / was unreachable). The node itself still reports 'Up',
   * so `nodesAllUp` CANNOT catch this — without the flag, a partial list reads as
   * ground truth and every desktop on the missing node looks vanished.
   */
  vmsPartial?: boolean;
  /** Nodes whose VM gather actually completed — names WHICH node went missing. */
  vmNodes?: string[];
  /**
   * The agent's POSITIVE assertion that `vms` covers the whole cluster — every VM on
   * every node, whatever state those nodes are in.
   *
   * `nodesAllUp` below is an INFERENCE built for Hyper-V, whose gather fans WinRM out per
   * node: there, a Down node really does contribute no VMs, so its desktops would look
   * vanished and refusing the list is correct. Proxmox has no fan-out — /cluster/resources
   * is ONE cluster-wide read that includes VMs on offline nodes — so the same inference is
   * a false positive that permanently distrusts that cluster's report the moment any
   * node goes offline. This flag lets an agent whose gather is genuinely atomic say so.
   *
   * Deliberately narrow: it overrides ONLY the node-state inference. vmsTruncated,
   * vmsPartial and a zero-length list are the agent's own admissions that the list is
   * short, and they still reject the snapshot — an agent cannot launder a bad list into
   * ground truth with this. Absent/false on an older agent = the previous behavior.
   */
  vmsComplete?: boolean;
}

/**
 * Outcome of ingesting one snapshot. `accepted` is false when the agent reported an
 * INCOMPLETE VM list: we still stamp the live state we did receive (additive, always
 * safe), but the list is refused as ground truth — no inventory overwrite, no repair.
 * The check-in surfaces this so a degraded gather reads as FAILED, not as a smaller
 * cluster.
 */
export interface SnapshotResult {
  accepted: boolean;
  reason?: string;
}

interface SnapshotContext {
  dbIdentifier: string;
  workspace: string;
}

/**
 * Stamp each reported VM's live power state + heartbeat onto its desktop row.
 * Matches by Hyper-V GUID (vdi_desktops.vm_id). Single jsonb_to_recordset UPDATE
 * so the cost is one query regardless of how many VMs the host reports.
 */
export async function applyHostSnapshot(
  ctx: SnapshotContext,
  snapshot: HostSnapshot,
  clusterId?: string | null
): Promise<SnapshotResult> {
  const vms = Array.isArray(snapshot?.vms) ? snapshot.vms : [];
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const volumes = Array.isArray(snapshot?.volumes) ? snapshot.volumes : [];

  // ── Is this VM list ground truth? Decide ONCE, up front ────────────────────
  // Since the retire pass was removed, NOTHING here deletes on the strength of this
  // flag. It now governs only how much of the report we believe: whether to overwrite
  // the stored inventory, whether to run the repair, and what the check-in reports back
  // to the operator. Each condition still fails closed — the cost of disbelieving a good
  // report is one stale tick, and it self-corrects on the next one.
  // Node state is a PROXY for "did the per-node VM fan-out cover everything" — true for
  // Hyper-V, false for any provider that reads the cluster in one shot. An agent that
  // asserts vmsComplete has told us the list is whole, so the proxy is not consulted.
  const nodesAllUp =
    snapshot?.vmsComplete === true ||
    (nodes.length > 0 &&
      nodes.every((n) => String(n?.state ?? "").toLowerCase() === "up"));
  // Only VMs carrying a GUID can be matched or missed, so they are the list that
  // decides completeness — an entry with no vmId tells us nothing either way.
  const vmsWithId = vms.filter((v): v is SnapshotVm & { vmId: string } =>
    typeof v?.vmId === "string" && v.vmId !== ""
  );
  const incompleteReason = snapshot?.vmsTruncated
    ? "agent reported a TRUNCATED VM list (hit its own list cap)"
    : snapshot?.vmsPartial
      ? `agent reported a PARTIAL VM list — the per-node gather completed for only ${
          Array.isArray(snapshot.vmNodes) ? snapshot.vmNodes.length : 0
        } node(s) [${(snapshot?.vmNodes ?? []).join(", ") || "none"}]; a node timed out or was unreachable`
      : vmsWithId.length === 0
        ? "snapshot reported ZERO VMs (overwhelmingly a failed gather, not an empty cluster)"
        : !nodesAllUp
          ? "not every node reported Up (partial cluster view)"
          : null;
  const vmListComplete = incompleteReason === null;

  // Two different trust levels, on purpose:
  //   vmListComplete      — gates the REPAIR. Strictest: any doubt, refresh nothing.
  //   inventoryUnknowable — gates the INVENTORY OVERWRITE. Only the cases where we
  //                         cannot know WHAT is missing (truncated / partial / zero).
  // A genuinely Down node is a KNOWN, attributable gap, so it keeps refreshing the
  // inventory exactly as before. A partial gather is not: the node swears it is Up while
  // contributing nothing — and listDesktops shows a managed desktop ONLY if its GUID is
  // in this column, so overwriting on a partial gather makes live desktops vanish from
  // the user's list instantly.
  const inventoryUnknowable =
    snapshot?.vmsTruncated === true || snapshot?.vmsPartial === true || vmsWithId.length === 0;

  // A snapshot is only meaningful attributed to a REAL cluster. A missing/blank
  // cluster_id (only ever a pre-upgrade agent) must NOT be persisted: an empty key
  // can't be overwritten by the real key, so it strands as an orphan row that
  // resurrects deleted desktops. Require a real id or skip the cluster_state write.
  const cid = typeof clusterId === "string" && clusterId.trim() ? clusterId.trim() : null;

  // The three writes below touch THREE DISTINCT tables (hyperv_cluster_state,
  // vdi_desktops, hyperv_hosts) with no shared rows, so we fire them concurrently
  // instead of serially — the handler's critical path drops from 4 round-trips to 2.
  // allSettled (not all): each is independent + best-effort, so one failing must NOT
  // abort the others; we log any rejection individually and never throw from here
  // (the caller already treats a snapshot hiccup as non-fatal).

  // 1) Store the FULL inventory (all nodes + every VM, managed AND unmanaged) + the
  //    storage volumes — ONE CURRENT row PER cluster, overwritten each snapshot. That
  //    upsert makes the row the single most-recent truth, so the reads are a plain
  //    SELECT (no history, no cross-row dedupe). Powers the Cluster view + the
  //    reconciler's per-cluster free-space gate.
  const writes: Array<{ label: string; run: Promise<unknown> }> = [];
  if (cid) {
    writes.push({
      label: "cluster_state",
      // When the gather is UNKNOWABLY short the `vms` column keeps its previous value.
      // nodes + volumes are still whole (they come from Get-ClusterNode /
      // Get-ClusterSharedVolume, not the per-node fan-out), so they always refresh.
      run: query(
        // vms_synced_at moves ONLY when `vms` is overwritten by a trustworthy gather —
        // it's what settledSinceInventorySql compares a fresh clone's settle time to.
        `INSERT INTO hyperv_cluster_state (workspace, cluster_id, nodes, vms, volumes, updated_at, vms_synced_at)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, now(), CASE WHEN $6::boolean THEN now() END)
       ON CONFLICT (workspace, cluster_id) DO UPDATE
         SET nodes = EXCLUDED.nodes,
             vms = CASE WHEN $6::boolean THEN EXCLUDED.vms ELSE hyperv_cluster_state.vms END,
             vms_synced_at = CASE WHEN $6::boolean THEN now() ELSE hyperv_cluster_state.vms_synced_at END,
             volumes = EXCLUDED.volumes,
             updated_at = now()`,
        [
          ctx.workspace,
          cid,
          JSON.stringify(nodes),
          JSON.stringify(vms),
          JSON.stringify(volumes),
          !inventoryUnknowable,
        ],
        ctx.dbIdentifier
      ),
    });
  } else {
    console.warn(
      `[API CALL] applyHostSnapshot workspace=${ctx.workspace} — snapshot has NO cluster_id; skipping cluster_state write (pre-upgrade agent?)`
    );
  }

  // 2) Stamp live power-state onto the MANAGED desktops, matched by NAME. One set-based
  //    UPDATE — never a per-VM loop.
  //
  //    Purely ADDITIVE (power + ip + heartbeat — no identity, no lifecycle), so unlike
  //    step 4 it runs even on a snapshot we refuse to trust as ground truth: a degraded
  //    gather still keeps the on/off column honest for the VMs it DID report.
  //
  //    Matched by NAME, not vm_id, for the same reason everything else is: this used to
  //    join on vm_id, so a row holding a stale id got the live state of whatever VM now
  //    owns that id — which is how two rows ended up both showing Running with the same
  //    IP and node while only one VM existed. A stamp keyed on a recycled number is a
  //    stamp on the wrong desktop.
  //
  //    Ambiguous names (two VMs, one name — legal in both Hyper-V and Proxmox) are
  //    EXCLUDED rather than guessed: n = 1.
  const rows = vmsWithId
    .filter((v) => String(v.name ?? "") !== "")
    .map((v) => ({
      vm_name: String(v.name),
      state: String(v.state ?? ""),
      ip: typeof v.ipAddress === "string" ? v.ipAddress : "",
    }));
  if (rows.length > 0) {
    // Self-heal ip_address from the live snapshot (fixes DHCP drift for connects,
    // which dial the stored IP in this topology). COALESCE(NULLIF(...)) so an off
    // VM reporting no IP never WIPES the last-known one.
    writes.push({
      label: "desktop_powerstate",
      run: query(
        `WITH live AS (
           SELECT s.vm_name, MIN(s.state) AS state, MIN(s.ip) AS ip, COUNT(*)::int AS n
             FROM jsonb_to_recordset($1::jsonb) AS s(vm_name text, state text, ip text)
            GROUP BY s.vm_name
         )
         UPDATE vdi_desktops d
            SET last_seen_at  = now(),
                ip_address    = COALESCE(NULLIF(l.ip, ''), d.ip_address),
                provider_data = d.provider_data || jsonb_build_object('powerState', l.state),
                updated_at    = now()
           FROM live l
          WHERE d.workspace = $2::text AND d.deleted_at IS NULL
            AND d.vm_name = l.vm_name AND l.n = 1`,
        [JSON.stringify(rows), ctx.workspace],
        ctx.dbIdentifier
      ),
    });
  }

  // 3) Auto-register discovered cluster nodes as MANAGED hosts, and retire nodes that
  //    vanished. Turns the read-only node list into managed records (per-node max_vms
  //    cap + admin enable/disable for draining + status) with ZERO manual setup: a node
  //    joins the cluster → it's immediately a placement candidate; a node leaves → it's
  //    marked offline. Names come from the agent's live Get-ClusterNode discovery — never
  //    hardcoded. Set-based (one upsert for all nodes, one retire) — no per-node loop.
  //    The upsert + retire touch the SAME table so they stay ordered within this task.
  const nodeRows = nodes
    .filter((n) => typeof n?.name === "string" && n.name)
    .map((n) => ({
      name: n.name as string,
      state: String(n.state ?? ""),
      cpuPercent: n.cpuPercent ?? null,
      totalMemMB: n.totalMemMB ?? null,
      freeMemMB: n.freeMemMB ?? null,
      freeDiskGB: n.freeDiskGB ?? null,
    }));
  if (cid && nodeRows.length > 0) {
    // Informational storage path for the host record (the agent's own
    // AGENT_VHD_BASE_PATH is authoritative for actual clone paths).
    const storagePath =
      volumes.find((v) => typeof v?.path === "string" && v.path)?.path || "C:\\ClusterStorage";
    writes.push({
      label: "hosts_sync",
      run: (async () => {
        // Upsert each present node. On conflict we refresh status/health only — NEVER
        // overwrite the admin's max_vms or enabled (their drain/cap settings are sticky).
        await query(
          `INSERT INTO hyperv_hosts
          (workspace, cluster_id, hostname, display_name, status, health, last_health_at, vm_storage_path, created_by, updated_at)
       SELECT $2::text, $3::text, n.name, n.name,
              CASE WHEN n.state = 'Up' THEN 'online' WHEN n.state = 'Down' THEN 'offline' ELSE 'degraded' END,
              jsonb_build_object('cpuPercent', n.cpuPercent, 'totalMemMB', n.totalMemMB, 'freeMemMB', n.freeMemMB, 'freeDiskGB', n.freeDiskGB),
              now(), $4::text, 'system', now()
         FROM jsonb_to_recordset($1::jsonb)
              AS n(name text, state text, cpuPercent numeric, totalMemMB numeric, freeMemMB numeric, freeDiskGB numeric)
       ON CONFLICT (workspace, hostname) WHERE deleted_at IS NULL
       DO UPDATE SET status = EXCLUDED.status,
                     health = EXCLUDED.health,
                     cluster_id = EXCLUDED.cluster_id,
                     last_health_at = now(),
                     updated_at = now()`,
          [JSON.stringify(nodeRows), ctx.workspace, cid, storagePath],
          ctx.dbIdentifier
        );
        // Retire hosts in THIS cluster that are no longer in the live node list → offline
        // (kept, not deleted, so the admin's cap/enable settings survive a node rejoining).
        await query(
          `UPDATE hyperv_hosts h
          SET status = 'offline', updated_at = now()
        WHERE h.workspace = $1::text AND h.cluster_id = $2::text AND h.deleted_at IS NULL
          AND h.status <> 'offline'
          AND h.hostname NOT IN (SELECT jsonb_array_elements_text($3::jsonb))`,
          [ctx.workspace, cid, JSON.stringify(nodeRows.map((n) => n.name))],
          ctx.dbIdentifier
        );
      })(),
    });
  }

  // 4) GROUND TRUTH — reconcile our rows against the agent's report, keyed by NAME.
  //
  //    ONE rule, two directions, no inference:
  //      · a name the agent reports  → REPAIR the row from the report (vm_id, power, ip)
  //      · a name it does not report → RETIRE the row (soft delete); the pool re-clones
  //
  //    NAME, not vm_id, because vm_id is NOT an identity. Proxmox hands out the lowest
  //    free VMID, so ours gets recycled onto a different guest; a stale id then made the
  //    row look like a ghost while its VM ran fine. Names are OURS — we generate them,
  //    they are unique per workspace, and they never move. So vm_id is a derived
  //    attribute refreshed from every report, and identity is the name.
  //
  //    NOTHING HERE DELETES A VM. It only ever writes our own rows. The single VM the
  //    control plane may destroy is one a human explicitly points at.
  const nameRows = vmsWithId.map((v) => ({
    vm_id: v.vmId,
    vm_name: String(v.name ?? ""),
    state: String(v.state ?? ""),
    ip: typeof v.ipAddress === "string" ? v.ipAddress : "",
  }));
  if (cid && vmListComplete) {
    const liveJson = JSON.stringify(nameRows);
    writes.push({
      label: "desktop_ground_truth",
      run: (async () => {
        // (a) REPAIR — the report is the truth about every row it names.
        //
        //     lifecycle only advances to 'available' when the create job actually
        //     SUCCEEDED. This is the one piece of job state that has to survive: a clone
        //     whose specialize failed still EXISTS on the host, but it carries the golden
        //     image's hostname and no domain join. Marking it available would hand it to a
        //     real user. So a VM whose provisioning failed keeps its 'error' row (and gets
        //     surfaced as needs-attention in the UI) instead of being silently leased out.
        const repaired = await query<{ refreshed: number }>(
          `WITH live AS (
             SELECT s.vm_name,
                    MIN(s.vm_id)   AS vm_id,
                    MIN(s.state)   AS state,
                    MIN(s.ip)      AS ip,
                    COUNT(*)::int  AS n
               FROM jsonb_to_recordset($1::jsonb)
                    AS s(vm_id text, vm_name text, state text, ip text)
              WHERE s.vm_name <> ''
              GROUP BY s.vm_name
           ),
           upd AS (
             UPDATE vdi_desktops d
                SET vm_id         = l.vm_id,
                    ip_address    = COALESCE(NULLIF(l.ip, ''), d.ip_address),
                    -- The provenance stamp is CONDITIONAL: this statement runs against every
                    -- reported desktop on every tick, but only ADVANCES the ones whose clone
                    -- finished. Stamping unconditionally would name this sweep as the last
                    -- mover of every healthy row and bury whoever really transitioned it —
                    -- the same mistake that made the old ADOPTED log fire every tick.
                    provider_data = d.provider_data
                                    || jsonb_build_object('powerState', l.state)
                                    || CASE
                                         WHEN d.lifecycle_state IN (${INFLIGHT_STATES_SQL})
                                          AND EXISTS (
                                                SELECT 1 FROM vdi_provisioning_jobs j
                                                 WHERE j.workspace = d.workspace
                                                   AND j.desktop_id = d.id
                                                   AND j.job_type = 'create_desktop'
                                                   AND j.state = 'succeeded'
                                              )
                                         THEN ${lifecycleStamp("snapshot-sync")}
                                         ELSE '{}'::jsonb
                                       END,
                    -- Display heartbeat only ("updated Nm ago"). Nothing DECIDES on this
                    -- column any more: the retire used to time a grace window off it, which
                    -- made every writer of it load-bearing. Removing that window is what let
                    -- it go back to being a harmless timestamp.
                    last_seen_at  = now(),
                    -- Attribute an unattributed row to the cluster that just reported it, so
                    -- the cluster-scoped sweeps can see it from now on.
                    cluster_id    = COALESCE(d.cluster_id, $3::text),
                    lifecycle_state = CASE
                      WHEN d.lifecycle_state IN (${INFLIGHT_STATES_SQL})
                       AND EXISTS (
                             SELECT 1 FROM vdi_provisioning_jobs j
                              WHERE j.workspace = d.workspace AND j.desktop_id = d.id
                                AND j.job_type = 'create_desktop' AND j.state = 'succeeded'
                           )
                      THEN 'available'
                      ELSE d.lifecycle_state
                    END,
                    error_message = CASE
                      WHEN d.lifecycle_state IN (${INFLIGHT_STATES_SQL})
                       AND EXISTS (
                             SELECT 1 FROM vdi_provisioning_jobs j
                              WHERE j.workspace = d.workspace AND j.desktop_id = d.id
                                AND j.job_type = 'create_desktop' AND j.state = 'succeeded'
                           )
                      THEN NULL
                      ELSE d.error_message
                    END,
                    updated_at = now()
               FROM live l
              WHERE d.workspace = $2::text
                -- NULL cluster_id included on purpose: a legacy row predating the column is
                -- invisible to a strict equality check, and the check-in's backfill only
                -- adopts such rows in a SINGLE-cluster workspace — so in a 2-cluster
                -- workspace they were unreachable by every sweep, forever. Names are
                -- workspace-unique, so matching one here is proof enough of ownership.
                AND (d.cluster_id = $3::text OR d.cluster_id IS NULL)
                AND d.deleted_at IS NULL
                AND d.vm_name = l.vm_name
                -- Two VMs sharing a name: decide nothing rather than guess which is ours.
                AND l.n = 1
                -- 'deleting' is mid-teardown; its delete job owns the row.
                AND d.lifecycle_state <> 'deleting'
             RETURNING d.vm_name
           )
           SELECT COUNT(*)::int AS refreshed FROM upd`,
          [liveJson, ctx.workspace, cid],
          ctx.dbIdentifier
        );

        // REMOVED 2026-07-27 — the RETIRE pass.
        //
        //     It soft-deleted every desktop row the report did not name, on the reasoning
        //     that a COMPLETE report which omits a VM proves the VM is gone. The premise
        //     was wrong: an agent can assert completeness and still be short. One did, and
        //     19 running desktops were deleted in a single tick — their VMs kept running,
        //     the pool counted itself short, and it re-cloned on top of them until the CSV
        //     filled. Every guard around this statement (a trust flag, a 25-row cap) was a
        //     patch on a premise that does not hold.
        //
        //     Nothing replaced it, because nothing needs to: a VM missing from the snapshot
        //     ALREADY disappears from the desktops list (listDesktops requires the name to
        //     be present in hyperv_cluster_state.vms), and capacity now counts the
        //     snapshot's own VM total. So a short report makes those desktops temporarily
        //     unavailable and the next good report brings them back — which is the correct
        //     answer to "I cannot see it right now", and it costs zero lines.
        //
        //     A VM deleted OUT OF BAND (removed in Hyper-V Manager) leaves a row behind.
        //     That is deliberate: Purge already clears rows with no VM, a human triggers
        //     it, and we do not destroy by inference. VDI_SNAPSHOT_MAX_PRUNE went with it.
        //
        //     vmListComplete still gates the REPAIR below. It no longer strictly has to —
        //     repair is additive, and running it on a short list simply updates fewer rows
        //     — but loosening that is a separate decision, so the gate stays until someone
        //     makes it deliberately.

        const refreshed = repaired[0]?.refreshed ?? 0;
        // ONE line for the normal case. There used to be an extra error-level "ADOPTED"
        // line here, which fired on every tick for every healthy desktop — a synthesized
        // label that needed its own CTE to be accurate. Counts say the same thing without
        // the machinery.
        console.log(
          `[API CALL] applyHostSnapshot workspace=${ctx.workspace} cluster=${cid} ground-truth: refreshed=${refreshed}`
        );
      })(),
    });
  } else if (cid && !vmListComplete) {
    // A degraded gather is a FAILED check-in, not a smaller cluster. ERROR (not warn):
    // this is the state where the estate is invisible to us, and it must never pass
    // quietly as "nothing to do".
    console.error(
      `[API CALL] applyHostSnapshot workspace=${ctx.workspace} cluster=${cid} SNAPSHOT REJECTED as ground truth — ${incompleteReason}. ` +
        `Live state was still stamped for the ${vms.length} VM(s) reported; the identity repair was skipped` +
        (inventoryUnknowable ? " and the cluster inventory was left at its last good value." : ".")
    );
  }

  if (writes.length > 0) {
    const results = await Promise.allSettled(writes.map((w) => w.run));
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        console.error(
          `[API CALL] applyHostSnapshot workspace=${ctx.workspace} write=${writes[i].label} failed: ${String(r.reason)}`
        );
      }
    });
  }

  console.log(
    `[API CALL] applyHostSnapshot workspace=${ctx.workspace} nodes=${nodes.length} vms=${vms.length} managed-stamped=${rows.length} hosts-synced=${nodeRows.length} accepted=${vmListComplete}`
  );

  return vmListComplete
    ? { accepted: true }
    : { accepted: false, reason: incompleteReason ?? "incomplete snapshot" };
}

/** One VM's state as reported by a TARGETED refresh (same shape as a snapshot vm). */
export type PartialVm = SnapshotVm;

/**
 * Patch a FEW VMs into the live cluster snapshot (hyperv_cluster_state.vms) — the same
 * source both the Desktops and Cluster tabs read. Used by the tiny post-action
 * refresh_state job so a create/delete/power reflects in seconds instead of waiting for
 * the next full cluster sweep. This is NOT a second inventory: it just accelerates the
 * affected rows of the existing snapshot; the periodic full sweep stays the backstop, so
 * a lost patch self-heals on the next sweep.
 *
 * `requestedIds` is the full set the agent was asked about; `vms` is the subset it still
 * found. We drop every requested id from the array then re-append the found ones, so:
 * existing → updated, deleted → removed, new → added. One atomic UPDATE, no read-modify-write.
 */
export async function applyPartialSnapshot(
  ctx: SnapshotContext,
  clusterId: string | null,
  vms: PartialVm[],
  requestedIds: string[]
): Promise<void> {
  const cluster = typeof clusterId === "string" && clusterId.trim() ? clusterId.trim() : null;
  const requested = [...new Set((requestedIds ?? []).filter((v) => typeof v === "string" && v))];
  if (requested.length === 0) return;

  const reported = (Array.isArray(vms) ? vms : [])
    .filter((v) => typeof v?.vmId === "string" && v.vmId)
    .map((v) => ({
      vmId: v.vmId as string,
      name: v.name ?? "",
      state: String(v.state ?? ""),
      node: v.node ?? "",
      // Preserve the enriched fields so patching a VM into the snapshot doesn't
      // strip its IP / specs (the refresh job now reports them too).
      ipAddress: v.ipAddress ?? null,
      memStartupMB: v.memStartupMB ?? null,
      processorCount: v.processorCount ?? null,
      generation: v.generation ?? null,
      version: v.version ?? null,
      creationTime: v.creationTime ?? null,
      // Preserve os on the post-action patch too — else a refresh_state would strip
      // it from the Cluster view until the next full sweep.
      os: v.os ?? null,
    }));

  // 1) Patch the affected VMs into the snapshot both tabs read (only for a real
  //    cluster — no blank-key rows, same invariant as the full snapshot).
  if (cluster) {
    await query(
      `UPDATE hyperv_cluster_state
          SET vms = (
                SELECT COALESCE(jsonb_agg(e), '[]'::jsonb)
                  FROM jsonb_array_elements(vms) e
                 WHERE e->>'vmId' NOT IN (SELECT jsonb_array_elements_text($3::jsonb))
              ) || $4::jsonb
        WHERE workspace = $1::text AND cluster_id = $2::text`,
      [ctx.workspace, cluster, JSON.stringify(requested), JSON.stringify(reported)],
      ctx.dbIdentifier
    );
  }

  // 2) Stamp live power onto the matching MANAGED desktops (same as the full snapshot's
  //    step 2) so the Desktops tab's power column is fresh too. Keyed on NAME for the same
  //    reason: on vm_id, a row with a stale id received another VM's state.
  if (reported.length > 0) {
    const rows = reported
      .filter((v) => String(v.name ?? "") !== "")
      .map((v) => ({
        vm_name: String(v.name),
        state: v.state,
        ip: typeof v.ipAddress === "string" ? v.ipAddress : "",
      }));
    if (rows.length > 0) {
      await query(
        `WITH live AS (
           SELECT s.vm_name, MIN(s.state) AS state, MIN(s.ip) AS ip, COUNT(*)::int AS n
             FROM jsonb_to_recordset($1::jsonb) AS s(vm_name text, state text, ip text)
            GROUP BY s.vm_name
         )
         UPDATE vdi_desktops d
            SET last_seen_at  = now(),
                ip_address    = COALESCE(NULLIF(l.ip, ''), d.ip_address),
                provider_data = d.provider_data || jsonb_build_object('powerState', l.state),
                updated_at    = now()
           FROM live l
          WHERE d.workspace = $2::text AND d.deleted_at IS NULL
            AND d.vm_name = l.vm_name AND l.n = 1`,
        [JSON.stringify(rows), ctx.workspace],
        ctx.dbIdentifier
      );
    }
  }

  console.log(
    `[API CALL] applyPartialSnapshot workspace=${ctx.workspace} cluster=${cluster} requested=${requested.length} reported=${reported.length}`
  );
}
