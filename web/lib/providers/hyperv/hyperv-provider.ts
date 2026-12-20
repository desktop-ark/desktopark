// ============================================================================
// Hyper-V VDI Provider — SERVER-SIDE ONLY
//
// A thin, DB-ONLY provider over the vdi_desktops table. It surfaces provisioned
// VMs so the existing desktop list + connect UI work for Hyper-V, and exposes
// each VM's STABLE GUID (vm_id) in providerData. It makes NO Hyper-V network
// calls — live IP resolution happens INSIDE the DMZ (relay → agent) at connect
// time, never from here. Power/provisioning are owned by the inside control
// plane, so they are capability-gated off and throw if ever reached.
// ============================================================================

import { getDbClient, parseJsonbColumn } from "@/lib/db";
import { enqueueJob } from "./jobs";
import { lifecycleStamp, inAgentInventorySql } from "./lifecycle";
import type {
  DesktopProvider,
  ProviderType,
  Desktop,
  DesktopStatus,
  DesktopSession,
  ProviderApp,
  ProviderMetrics,
  ProviderCapabilities,
  CreateDesktopParams,
} from "../types";

/** Max desktops to return from list operations (always capped). */
const MAX_LIST_DESKTOPS = 500;

const PROVIDER_DISPLAY_NAME = "Hyper-V VDI";

/** Scalar columns we read from vdi_desktops (no JSONB parsing needed). */
interface VdiDesktopRow {
  id: string;
  vm_id: string | null;
  vm_name: string;
  lifecycle_state: string;
  host_id: string | null;
  pool_id: string | null;
  cluster_id: string | null;
  assigned_user_email: string | null;
  /** WINDOWS account the lease was taken for — the identity a human should see. */
  assigned_os_username: string | null;
  ip_address: string | null;
  last_seen_at: string | null;
  created_at: string | null; // when WE provisioned it → the "Age" source (Proxmox snapshot has no VM ctime)
  provider_data: unknown; // JSONB — holds live powerState stamped by the agent snapshot
  busy?: boolean; // true when a job (create/delete/power) is queued/running for this desktop
  // Ground-truth session presence (the read-only prober feed) — who is ACTUALLY signed in,
  // vs assigned_user_email which is only the broker's lease intent. Display/audit only.
  logged_on_user: string | null;
  session_state: string | null;
  session_checked_at: string | null;
  /** Minutes idle per quser — on a 'Disc' session this is time-since-disconnect. */
  session_idle_minutes: number | null;
  /** When the guest first showed a session on this lease. NULL = reserved but never signed into. */
  login_confirmed_at: string | null;
}

/**
 * vdi_desktops.lifecycle_state → normalized DesktopStatus.
 * 'available'/'assigned' are the connectable states → 'running'. Whether the VM
 * is actually powered on is the relay's concern: it resolves the live IP and
 * fails the connect gracefully if the VM is unreachable.
 */
function mapLifecycleStatus(state: string): DesktopStatus {
  switch (state) {
    case "available":
    case "assigned":
      return "running";
    case "pending":
    case "cloning":
    case "specializing":
    case "joining":
    case "preparing":
      return "provisioning";
    case "draining":
    case "recycling":
      return "stopping";
    case "deleting":
      return "deleting";
    case "maintenance":
      return "maintenance";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function mapRowToDesktop(row: VdiDesktopRow): Desktop {
  const pd = parseJsonbColumn<{ powerState?: string }>(row.provider_data, {});
  const lifecycle = row.lifecycle_state;
  // lifecycle_state is the PROVISIONING state; the agent snapshot stamps the live
  // POWER state into provider_data. Once a desktop is provisioned (available/
  // assigned), prefer the live power state so the console shows on/off truthfully.
  let status = mapLifecycleStatus(lifecycle);
  if ((lifecycle === "available" || lifecycle === "assigned") && pd.powerState) {
    // Map the LIVE Hyper-V power state faithfully instead of collapsing everything
    // that isn't "Running" to "stopped". A *Critical state (PausedCritical etc.) is
    // a real problem — almost always storage — so it surfaces as 'critical' (red),
    // never a bland "Stopped" that hides it.
    const ps = pd.powerState;
    if (ps === "Running") status = "running";
    else if (ps.includes("Critical")) status = "critical";
    else if (ps === "Paused") status = "paused";
    else if (ps === "Starting" || ps === "Resuming") status = "starting";
    else if (ps === "Stopping" || ps === "Saving" || ps === "Pausing") status = "stopping";
    else status = "stopped"; // Off / Saved / etc.
  }

  // MISSING-COLUMN TRIPWIRE. Two SELECTs feed this mapper (listDesktops and getDesktop) and
  // both cast their rows to VdiDesktopRow, so a column left out of one is NOT a type error —
  // it silently arrives as `undefined` and every consumer reads it as "no value".
  //
  // For the LEASE fields that is indistinguishable from a real answer with the opposite
  // meaning: `undefined` means "we didn't ask the database", `null` means "the database says
  // nobody". ensureManagedAssignment reads assigned_os_username as the lease HOLDER, so an
  // unselected column presented every pool desktop as held-by-nobody and refused each user
  // their own freshly-leased box with BUSY — a total pool outage from a missing column name.
  //
  // hasOwnProperty (not `in`) distinguishes the two without narrowing the row type to `never`:
  // an absent key means the query never returned the column.
  const holderColumnSelected = Object.prototype.hasOwnProperty.call(row, "assigned_os_username");
  if (lifecycle === "assigned" && !holderColumnSelected) {
    console.error(
      `[API CALL] mapRowToDesktop: assigned_os_username NOT SELECTED for desktop ${row.id} — ` +
        `the lease holder will read as NULL and connects will be refused as BUSY. ` +
        `Add the column to this query (listDesktops and getDesktop must match).`
    );
  }

  return {
    id: row.id,
    name: row.vm_name,
    description: "",
    status,
    enabled: lifecycle !== "deleting" && lifecycle !== "error",
    cpuLoad: null,
    memoryUsage: null,
    diskUsage: null,
    activeSessions: row.assigned_user_email ? 1 : 0,
    maxSessions: 1,
    os: null,
    // A command is in flight → the UI locks the row (buttons disabled) instead of
    // optimistically guessing the result. Status stays the last OBSERVED value.
    busy: row.busy ?? false,
    providerData: {
      // The stable handle the mint route bakes into the tunnel token; the relay
      // resolves it to a live IP at connect time. May be undefined until cloned.
      vmId: row.vm_id ?? undefined,
      vmName: row.vm_name,
      hostId: row.host_id ?? undefined,
      poolId: row.pool_id ?? undefined,
      clusterId: row.cluster_id ?? undefined,
      lifecycleState: lifecycle,
      assignedUserEmail: row.assigned_user_email ?? undefined,
      // The Windows account the lease is for. Preferred over the email everywhere a person
      // reads it: the OAuth identity only gates the API and has no relationship to AD.
      assignedOsUsername: row.assigned_os_username ?? undefined,
      ipAddress: row.ip_address ?? undefined,
      powerState: pd.powerState ?? undefined,
      lastSeenAt: row.last_seen_at ?? undefined,
      // When we provisioned it → drives the Age column when the snapshot carries no VM
      // creation time (Proxmox's /cluster/resources doesn't expose ctime; Hyper-V does).
      createdAt: row.created_at ?? undefined,
      // Ground-truth presence (prober feed) — distinct from the lease's assignedUserEmail.
      loggedOnUser: row.logged_on_user ?? undefined,
      sessionState: row.session_state ?? undefined,
      sessionCheckedAt: row.session_checked_at ?? undefined,
      sessionIdleMinutes: row.session_idle_minutes ?? undefined,
      // NULL here on a leased desktop = reserved but nobody has signed in yet, which is what
      // the activation window is counting down on.
      loginConfirmedAt: row.login_confirmed_at ?? undefined,
    },
  };
}

interface HyperVProviderContext {
  dbIdentifier: string;
  workspace: string;
}

export class HyperVProvider implements DesktopProvider {
  readonly providerType: ProviderType = "hyperv";

  private readonly dbIdentifier: string;
  private readonly workspace: string;

  constructor(ctx: HyperVProviderContext) {
    this.dbIdentifier = ctx.dbIdentifier;
    this.workspace = ctx.workspace;
  }

  async testConnection(): Promise<boolean> {
    // DB-only provider — a successful scoped query proves the tenant DB is reachable.
    const dbClient = getDbClient();
    await dbClient.query(
      `SELECT 1 FROM vdi_desktops WHERE workspace = $1 AND deleted_at IS NULL LIMIT 1`,
      [this.workspace],
      { database: this.dbIdentifier }
    );
    return true;
  }

  async listDesktops(): Promise<Desktop[]> {
    const dbClient = getDbClient();
    const result = await dbClient.query<VdiDesktopRow>(
      // The Desktops tab lists MANAGED desktops whose VM ACTUALLY EXISTS in the agent's
      // latest cluster snapshot. The snapshot is the single source of truth for what's on
      // the cluster, so a deleted / out-of-band-removed VM simply stops appearing — no
      // grace window, no optimistic rows, no ghosts. A still-provisioning clone lives in
      // the Activity/jobs view until it shows up in a snapshot.
      //  - pool_id IS NOT NULL → managed desktops only (raw cluster VMs live on the Cluster tab).
      //  - EXISTS in hyperv_cluster_state.vms → the VM is really on the cluster right now.
      // Snapshot vms are JSONB [{ vmId, ... }] (camelCase key → quoted "vmId").
      // busy = has an in-flight job; LEFT JOIN on the small active-job set (no N+1).
      `SELECT d.id, d.vm_id, d.vm_name, d.lifecycle_state, d.host_id, d.pool_id, d.cluster_id,
              d.assigned_user_email, d.assigned_os_username,
              d.ip_address, d.last_seen_at, d.created_at, d.provider_data,
              d.logged_on_user, d.session_state, d.session_checked_at, d.session_idle_minutes,
              d.login_confirmed_at,
              (aj.desktop_id IS NOT NULL) AS busy
       FROM vdi_desktops d
       LEFT JOIN (
         SELECT DISTINCT desktop_id FROM vdi_provisioning_jobs
          WHERE workspace = $1::text AND desktop_id IS NOT NULL AND state IN ('queued','running')
       ) aj ON aj.desktop_id = d.id
       WHERE d.workspace = $1::text AND d.deleted_at IS NULL
         AND d.pool_id IS NOT NULL
         AND d.vm_id IS NOT NULL
         -- Show a managed desktop only if the agent's inventory names it. Matched on
         -- NAME, not vm_id (a recycled vm_id rendered a phantom second row). Shared
         -- predicate — pool counts and the broker use the identical test.
         AND ${inAgentInventorySql("d")}
       ORDER BY d.vm_name
       LIMIT $2`,
      [this.workspace, MAX_LIST_DESKTOPS],
      { database: this.dbIdentifier }
    );
    const rows = result.recordset ?? [];
    console.log(
      `[API CALL] HyperVProvider.listDesktops returned ${rows.length} row(s) for workspace ${this.workspace}`
    );
    return rows.map(mapRowToDesktop);
  }

  async getDesktop(id: string): Promise<Desktop> {
    const dbClient = getDbClient();
    const result = await dbClient.query<VdiDesktopRow>(
      // Column list MUST stay in step with listDesktops above — both feed mapRowToDesktop, and a
      // column missing here is not a type error, it is silently `undefined` in providerData.
      // assigned_os_username was missing and cost an afternoon: ensureManagedAssignment reads it
      // as the lease HOLDER, so every pool connect saw holder=NULL, matched nobody, and refused
      // the user their own freshly-leased desktop with BUSY.
      `SELECT id, vm_id, vm_name, lifecycle_state, host_id, pool_id, cluster_id,
              assigned_user_email, assigned_os_username, login_confirmed_at,
              logged_on_user, session_state, session_checked_at, session_idle_minutes,
              ip_address, last_seen_at, created_at, provider_data
       FROM vdi_desktops
       WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
       LIMIT 1`,
      [id, this.workspace],
      { database: this.dbIdentifier }
    );
    const rows = result.recordset ?? [];
    console.log(
      `[API CALL] HyperVProvider.getDesktop(${id}) returned ${rows.length} row(s) for workspace ${this.workspace}`
    );
    if (rows.length === 0) {
      throw new Error("Desktop not found");
    }
    return mapRowToDesktop(rows[0]);
  }

  // --- Provisioning / power (web-first admin): the actions ride the OUTBOUND job
  //     queue — we ENQUEUE a job here, the on-prem agent claims + executes it on
  //     its next check-in, and the live result shows up via the host snapshot. No
  //     inbound DMZ reach. Manual create stays pool-driven (the reconciler enqueues
  //     create jobs from min_ready), so direct createDesktop is intentionally off.
  async createDesktop(_params: CreateDesktopParams): Promise<Desktop> {
    throw new Error("Create desktops via a pool (the reconciler provisions them), not directly");
  }

  async deleteDesktop(id: string): Promise<void> {
    // Idempotent: look up the target directly (NOT via resolveVmTarget, which throws
    // on not-found). Deleting an already-gone desktop is a SUCCESS — the end state is
    // "deleted" and it already is — so double-clicks / stale UI are a no-op, not a 500.
    const dbClient = getDbClient();
    const result = await dbClient.query<{ vm_id: string | null; vm_name: string; host_id: string | null; cluster_id: string | null }>(
      // vm_name rides along so the DESTROY can be name-verified on the agent: a VMID is
      // recycled by the hypervisor, so acting on the id alone can hit an unrelated guest.
      `SELECT vm_id, vm_name, host_id, cluster_id FROM vdi_desktops
        WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
        LIMIT 1`,
      [id, this.workspace],
      { database: this.dbIdentifier }
    );
    const rows = result.recordset ?? [];
    if (rows.length === 0) {
      console.log(`[API CALL] HyperVProvider.deleteDesktop ${id} already gone — no-op (idempotent)`);
      return; // already deleted → success
    }
    const { vm_id: vmId, vm_name: vmName, host_id: hostId, cluster_id: clusterId } = rows[0];
    if (!vmId) {
      // Never cloned — nothing on the host to remove; soft-delete the row directly.
      await dbClient.query(
        `UPDATE vdi_desktops
            SET deleted_at = now(),
                provider_data = provider_data
                                || jsonb_build_object('retiredBy', 'admin-delete')
                                || ${lifecycleStamp("admin-delete")},
                updated_at = now()
          WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL`,
        [id, this.workspace],
        { database: this.dbIdentifier }
      );
      console.log(`[API CALL] HyperVProvider.deleteDesktop ${id} had no VM — row soft-deleted (1 row)`);
      return;
    }
    // Atomically flip to 'deleting' BEFORE enqueuing. Two wins in one UPDATE:
    //  1. The row PERSISTS as "deleting" across a list refetch (instead of the UI
    //     dropping it optimistically and it reappearing until the agent finishes).
    //  2. `lifecycle_state <> 'deleting'` guards the enqueue — a rapid double-click
    //     (or error→retry) flips exactly once; a second concurrent click gets zero
    //     rows back and no-ops, so we never enqueue two delete jobs that race on
    //     Remove-VM (the "object is in its current state" host error).
    const guard = await dbClient.query<{ id: string }>(
      `UPDATE vdi_desktops
          SET lifecycle_state = 'deleting',
              provider_data = provider_data || ${lifecycleStamp("admin-delete")},
              updated_at = now()
        WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL AND lifecycle_state <> 'deleting'
        RETURNING id`,
      [id, this.workspace],
      { database: this.dbIdentifier }
    );
    if ((guard.recordset ?? []).length === 0) {
      console.log(`[API CALL] HyperVProvider.deleteDesktop ${id} already deleting — no-op (0 rows)`);
      return;
    }
    await enqueueJob(this.jobCtx(), {
      jobType: "delete_desktop",
      desktopId: id,
      hostId,
      clusterId, // route to the cluster this desktop lives on
      // vmName is a SAFETY precondition, not a label: the agent refuses to destroy a VM
      // whose live name doesn't match it. Stale vm_id then fails loud instead of taking
      // out whatever guest inherited that id.
      payload: { vmId, vmName },
      priority: 5,
      idempotencyKey: `delete_desktop:${id}:${Date.now()}`,
    });
  }

  async startDesktop(id: string): Promise<void> {
    await this.enqueueVmAction(id, "start_vm");
  }

  async stopDesktop(id: string): Promise<void> {
    await this.enqueueVmAction(id, "stop_vm");
  }

  /**
   * Shared resolve-then-enqueue for interactive power actions (high priority).
   *
   * Deliberately does NOT write any status — we never DEDUCE state from "a command was
   * issued". The row becomes `busy` (it now has a queued job), which locks it in the UI;
   * the desktop's status only ever changes from an OBSERVATION (the agent's post-action
   * Get-VM on job-result, or the periodic snapshot).
   */
  private async enqueueVmAction(id: string, jobType: "start_vm" | "stop_vm" | "force_stop_vm" | "restart_vm"): Promise<void> {
    const dbClient = getDbClient();
    const result = await dbClient.query<{ vm_id: string | null; vm_name: string; host_id: string | null; cluster_id: string | null }>(
      // vm_name rides along so the DESTROY can be name-verified on the agent: a VMID is
      // recycled by the hypervisor, so acting on the id alone can hit an unrelated guest.
      `SELECT vm_id, vm_name, host_id, cluster_id FROM vdi_desktops
        WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
        LIMIT 1`,
      [id, this.workspace],
      { database: this.dbIdentifier }
    );
    const rows = result.recordset ?? [];
    if (rows.length === 0) throw new Error("Desktop not found");
    const { vm_id: vmId, vm_name: vmName, host_id: hostId, cluster_id: clusterId } = rows[0];
    if (!vmId) throw new Error("Desktop is not provisioned yet");
    await enqueueJob(this.jobCtx(), {
      jobType,
      desktopId: id,
      hostId,
      clusterId, // route to the cluster this desktop lives on
      // vmName so the agent can check the id still points at the VM we mean. A power
      // action is reversible where a delete is not, but rebooting a stranger's VM on a
      // recycled id is still an outage we should refuse rather than cause.
      payload: { vmId, vmName },
      priority: 10, // interactive — jump ahead of slow clones
      idempotencyKey: `${jobType}:${id}:${Date.now()}`,
    });
  }

  private jobCtx() {
    return { dbIdentifier: this.dbIdentifier, workspace: this.workspace };
  }

  async listSessions(): Promise<DesktopSession[]> {
    return [];
  }

  async listApps(): Promise<ProviderApp[]> {
    return [];
  }

  async getMetrics(): Promise<ProviderMetrics> {
    const desktops = await this.listDesktops();
    const online = desktops.filter((d) => d.status === "running").length;
    return {
      totalDesktops: desktops.length,
      onlineDesktops: online,
      totalSessions: 0,
      activeSessions: 0,
      publishedApps: 0,
      providerDisplayName: PROVIDER_DISPLAY_NAME,
    };
  }

  getCapabilities(): ProviderCapabilities {
    return {
      providerType: "hyperv",
      providerDisplayName: PROVIDER_DISPLAY_NAME,
      canStartStop: true, // power ops ride the outbound job queue (web-first admin)
      canPublishApps: false,
      canManageGateways: false,
      canManageBrokers: false,
      canManageLicensing: false,
      canManageHostPools: false,
      canManageBundles: false,
      canManageImages: false,
      supportsMultiSession: false,
      canViewSessions: false,
      requiresApplySettings: false,
      adminSections: [],
    };
  }

  async applySettings(): Promise<void> {
    // No commit model.
  }
}
