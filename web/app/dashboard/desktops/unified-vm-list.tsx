"use client";

import { useMemo, useState } from "react";
import {
  Trash2,
  Cpu,
  MemoryStick,
  Server,
  Clock,
  Play,
  Square,
  Monitor,
  Search,
} from "lucide-react";
import { StatusBadge } from "../components/status-badge";
import { DataTable, type Column } from "../components/data-table";
import { ConfirmDialog } from "../components/confirm-dialog";
import { ConnectDialog } from "./connect-dialog";
import { useDeleteClusterVm, type ClusterVm } from "@/lib/hooks/use-cluster";
import type { VdiJob } from "@/lib/hooks/use-jobs";
import type { Desktop } from "@/lib/providers/types";
import { overlayFinishedJobs } from "./job-overrides";

// Stable default so the rows memo doesn't recompute every render when no jobs are passed.
const EMPTY_JOBS: VdiJob[] = [];
import {
  DESKTOP_LIST_FILTER_MAX_LENGTH,
  VDI_IDLE_RECYCLE_MINUTES,
  VDI_LEASE_ACTIVATION_MINUTES,
} from "@/lib/vdi-broker-limits";
import { cn } from "@/lib/utils";

// ============================================================================
// UnifiedVmList — ONE list for every VM on the cluster. Managed VDI desktops
// (rich lifecycle: connect / start / stop / delete, lease holder) and the
// unmanaged infra VMs sharing the hosts (AD/CA/DHCP/backup…) live in a single
// table, separated only by a "Type" tag + filter, not two disjoint sections.
// Whether a row carries a desktop record decides which actions it gets; nothing
// is duplicated because the snapshot is the list and each VM appears in it once.
// ============================================================================

// Preferred display order for the status filter chips; anything unseen sorts last.
const STATUS_ORDER = [
  "running",
  "provisioning",
  "starting",
  "stopping",
  "deleting",
  "paused",
  "maintenance",
  "critical",
  "stopped",
  "off",
  "saved",
  "error",
  "terminated",
  "unknown",
];

// ---------------------------------------------------------------------------
// Field accessors (managed desktops carry their live bits on providerData)
// ---------------------------------------------------------------------------

/**
 * Who holds this desktop — as a WINDOWS account, which is the only identity that means anything
 * here. The OAuth email exists to gate the API and the web app; it has no relationship to AD, is
 * not who signs into Windows, and is not what pool entitlement is granted to. Showing it in a
 * column headed "Assigned user" states the wrong fact confidently.
 *
 * GATED ON THE LEASE, deliberately. A non-null answer here is what makes the row render as
 * occupied, so it must mean "this desktop is leased" and nothing else. Reading a guest username
 * first would resurrect the "someone is on it but nobody leased it" state we removed: a stale
 * logged_on_user on an unleased box (an old row, an admin console login) would present an
 * available desktop as taken. No lease → Available, full stop.
 *
 * Within a lease, most specific Windows account wins:
 *   1. the account the lease was taken for (assigned_os_username, stamped at claim)
 *   2. what the guest reports signed in (ground truth, once they are actually in)
 *   3. the username typed on a manual connect form (Direct/relay admin paths)
 *   4. the OAuth email — last resort, so an older row that predates assigned_os_username
 *      still shows something rather than going blank
 */
function getAssignedUser(row: Desktop): string | null {
  const pd = row.providerData as
    | {
        assignedUserEmail?: unknown;
        assignedOsUsername?: unknown;
        loggedOnUser?: unknown;
        sessionOsUser?: unknown;
        sessionUser?: unknown;
      }
    | undefined;
  const email = typeof pd?.assignedUserEmail === "string" ? pd.assignedUserEmail : "";
  if (!email) return null; // not leased
  for (const v of [pd?.assignedOsUsername, pd?.loggedOnUser, pd?.sessionOsUser, pd?.sessionUser]) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return email;
}

/**
 * Workspace maintenance overlay — stamped by GET /api/desktops onto the rows the switch
 * actually affects (pool desktops sitting 'available'), never stored on the row itself.
 */
function isInMaintenance(row: Desktop): boolean {
  return (row.providerData as { maintenance?: unknown } | undefined)?.maintenance === true;
}

/** The guest session's state ('Active' | 'Disc' | …) from the prober, or null. */
function getGuestSessionState(row: Desktop): string | null {
  const s = (row.providerData as { sessionState?: unknown } | undefined)?.sessionState;
  return typeof s === "string" && s.length > 0 ? s : null;
}

/**
 * Is the guest DISCONNECTED — a live Windows logon with no RDP attached? The user closed
 * their window; their apps are still running and the box is still theirs to resume.
 *
 * REPLACED isReservedHolder(), which read a 'reserved' session status written by the DMZ
 * relay's close callback. That only ever fired for REMOTE users, so a LAN user who closed
 * their desktop looked identical to one actively working. This asks the guest, which answers
 * the same way regardless of how the user connected.
 */
function isDisconnected(row: Desktop): boolean {
  const s = getGuestSessionState(row);
  return !!s && s.toLowerCase().startsWith("disc");
}

/**
 * Has anyone actually signed in on this lease? NULL = still a reservation: the desktop is held
 * for its user but Windows has never reported a session on it. That distinction is the whole
 * lease model — an unconfirmed lease lapses back to the pool, a confirmed one is recycled.
 */
function isLoginConfirmed(row: Desktop): boolean {
  const t = (row.providerData as { loginConfirmedAt?: unknown } | undefined)?.loginConfirmedAt;
  return typeof t === "string" && t.length > 0;
}

/** Minutes the guest session has been idle (time-since-disconnect on a Disc session). */
function getIdleMinutes(row: Desktop): number | null {
  const m = (row.providerData as { sessionIdleMinutes?: unknown } | undefined)?.sessionIdleMinutes;
  return typeof m === "number" && Number.isFinite(m) && m >= 0 ? m : null;
}

/** Compact minutes → "45m" / "22h" / "3d". */
function formatMinutes(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * The idle sub-label — "idle 45m" / "idle 4d".
 *
 * Shown for EVERY session state now, not just disconnected. Idle time is the SOLE recycle
 * trigger (recycle-sweep.ts no longer looks at Active vs Disc), so hiding it on Active sessions
 * hid the one number that decides whether a desktop is about to be destroyed — which is exactly
 * how a box sits "in use" for four days with nothing on screen explaining why it never frees.
 * The raw minute count lives in the tooltip (idleTitle), not inline.
 */
function idleLabel(mins: number): string {
  return `idle ${formatMinutes(mins)}`;
}

/** Tooltip for the idle label: where this desktop sits against the recycle window. */
function idleTitle(mins: number): string {
  const left = VDI_IDLE_RECYCLE_MINUTES - mins;
  return left <= 0
    ? `Idle ${mins} min — past the ${VDI_IDLE_RECYCLE_MINUTES} min recycle window. This desktop is due to be deleted and re-cloned on the next sweep.`
    : `Idle ${mins} min — recycled (deleted + re-cloned) after ${VDI_IDLE_RECYCLE_MINUTES} min idle. ${formatMinutes(left)} left.`;
}

/** Past the recycle window → the idle number is a warning, not a detail. */
function idleIsCritical(mins: number): boolean {
  return mins >= VDI_IDLE_RECYCLE_MINUTES;
}

/** Live IP from the agent's last snapshot (may lag reality by one check-in cycle). */
function getIpAddress(row: Desktop): string | null {
  const ip = (row.providerData as { ipAddress?: unknown } | undefined)?.ipAddress;
  return typeof ip === "string" && ip.length > 0 ? ip : null;
}

/** When the agent last reported this row — the IP is only as fresh as this. */
function getLastSeen(row: Desktop): string | null {
  const ls = (row.providerData as { lastSeenAt?: unknown } | undefined)?.lastSeenAt;
  return typeof ls === "string" && ls.length > 0 ? ls : null;
}

/** When WE provisioned this desktop (DB created_at) — the Age fallback for managed rows,
 *  since the Proxmox snapshot carries no VM creation time (Hyper-V's snapshot does). */
function getCreatedAt(row: Desktop): string | null {
  const c = (row.providerData as { createdAt?: unknown } | undefined)?.createdAt;
  return typeof c === "string" && c.length > 0 ? c : null;
}

/**
 * "This row is being torn down." ONE rendering, used by both paths that can show it: a
 * desktop whose lifecycle_state is 'deleting' (server-confirmed) and a raw VM whose
 * delete we just fired (client-side optimistic, until the snapshot catches up). The two
 * used to look different — a static badge vs a spinner — which read as two different
 * things happening when it is one thing with two sources.
 */
function DeletingIndicator() {
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className="ark-spinner" />
      Deleting…
    </div>
  );
}

// REMOVED 2026-07-27: getVmInfo(desktop, vmByGuid) — the GUID lookup that paired a desktop
// row to its snapshot VM. buildRows joins on the NAME now, which is the key both sides
// already agree is identity; vm_id is a handle the hypervisor recycles, and matching on it
// is what let a desktop show up as its own "Other" row.

/** Compact relative age, e.g. "12s ago" / "3m ago" — communicates snapshot freshness. */
function timeAgo(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

/** Compact age from an ISO timestamp, e.g. "12m" / "5h" / "3d". */
function formatAge(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** MB → compact GB label, e.g. 8192 → "8 GB", 6144 → "6 GB". */
function formatRam(mb: number): string {
  const gb = Math.round((mb / 1024) * 10) / 10;
  return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
}

// ---------------------------------------------------------------------------
// Unified row model — flat fields so the shared DataTable can sort on them.
// ---------------------------------------------------------------------------

interface VmRow {
  id: string;
  name: string;
  description: string | null;
  status: string; // value shown by the badge + basis for the status filter
  ipAddress: string | null;
  lastSeenAt: string | null; // snapshot freshness — from the desktop row, else the cluster snapshot
  node: string | null;
  processorCount: number | null;
  memStartupMB: number | null;
  creationTime: string | null;
  assignedUser: string | null;
  /** THE distinction, and the only one: a VM we hold a desktop row for gets lifecycle
   *  controls and the entitled connect path; one we don't gets raw-IP connect and a
   *  provenance-gated delete. There used to be a `kind: "managed" | "other"` field
   *  alongside this, set to exactly `desktop ? "managed" : "other"` and read by every
   *  branch that could just as well have read `desktop` — a second name for one fact. */
  desktop: Desktop | null;
  vm: ClusterVm | null; // the snapshot VM (drives delete)
}

/**
 * Build the rows from ONE source of truth: the cluster snapshot IS the inventory, and a
 * desktop row is an ATTRIBUTE of the VM it describes — joined on the name.
 *
 * This used to concatenate two independently-computed lists: listDesktops() (matched to
 * the snapshot by NAME) and the cluster VM feed (tagged `managed` by GUID). Two queries,
 * two identity rules, so they could disagree — and did. A desktop whose stored GUID
 * drifted from the live one appeared in BOTH lists; a desktop whose row was retired while
 * its VM kept running appeared in neither as a desktop, only as an anonymous "Other".
 * Joining once, on the one key both sides agree is identity, makes that class of
 * disagreement structurally impossible: there is one list and one key.
 *
 * The server no longer sends a `managed` flag at all — this join IS the answer, and there
 * is nowhere else for a second one to come from.
 */
function buildRows(desktops: Desktop[], snapshotVms: ClusterVm[], jobs: VdiJob[]): VmRow[] {
  // Optimistic: finished jobs newer than the snapshot win until the snapshot catches up.
  const { vms: clusterVms, pendingCreates } = overlayFinishedJobs(snapshotVms, jobs);
  const unclaimed = new Map<string, Desktop>();
  for (const d of desktops) unclaimed.set(d.name, d);

  const rows: VmRow[] = clusterVms.map((vm) => {
    const d = unclaimed.get(vm.name) ?? null;
    if (d) unclaimed.delete(vm.name);
    return {
      id: d?.id ?? vm.vmId ?? vm.name,
      name: vm.name,
      description: d?.description ?? null,
      // Desktop status carries lifecycle (provisioning/error); a bare VM has only power.
      status: d ? d.status : vm.state,
      ipAddress: (d ? getIpAddress(d) : null) ?? vm.ipAddress,
      lastSeenAt: d ? getLastSeen(d) : vm.updatedAt,
      node: vm.node,
      processorCount: vm.processorCount,
      memStartupMB: vm.memStartupMB,
      // Snapshot VM ctime (Hyper-V) if present, else when WE provisioned it (Proxmox has no ctime).
      creationTime: vm.creationTime ?? (d ? getCreatedAt(d) : null),
      assignedUser: d ? getAssignedUser(d) : null,
      desktop: d,
      vm,
    };
  });

  // Desktops the snapshot did not name. Expected to be empty — listDesktops only returns
  // rows whose name IS in the snapshot — so a leftover means the two reads raced across a
  // check-in. Render them anyway: silently dropping a desktop from this list is the exact
  // failure this rewrite exists to prevent, and an extra row is a far cheaper mistake.
  for (const d of unclaimed.values()) {
    rows.push({
      id: d.id,
      name: d.name,
      description: d.description ?? null,
      status: d.status,
      ipAddress: getIpAddress(d),
      lastSeenAt: getLastSeen(d),
      node: null,
      processorCount: null,
      memStartupMB: null,
      creationTime: getCreatedAt(d),
      assignedUser: getAssignedUser(d),
      desktop: d,
      vm: null,
    });
  }

  // Created (job succeeded) but not in a snapshot yet — placeholder, no actions.
  for (const p of pendingCreates) {
    if (rows.some((r) => r.name === p.name)) continue;
    rows.push({
      id: `pending-${p.name}`,
      name: p.name,
      description: "Created — waiting for the host to report it",
      status: "provisioning",
      ipAddress: null,
      lastSeenAt: null,
      node: null,
      processorCount: null,
      memStartupMB: null,
      creationTime: p.finishedAt,
      assignedUser: null,
      desktop: null,
      vm: null,
    });
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface UnifiedVmListProps {
  desktops: Desktop[];
  clusterVms: ClusterVm[];
  /** Recent jobs — finished create/delete newer than the snapshot are overlaid (display only). */
  jobs?: VdiJob[];
  canStartStop: boolean;
  onConnect: (desktop: Desktop) => void;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onDeleteDesktop: (desktop: Desktop) => void;
}

export function UnifiedVmList({
  desktops,
  clusterVms,
  jobs = EMPTY_JOBS,
  canStartStop,
  onConnect,
  onStart,
  onStop,
  onDeleteDesktop,
}: UnifiedVmListProps) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  // Raw-host connect (the "other" rows): the shared ConnectDialog collects creds
  // and spawns the session tab — same dialog + new-page flow as managed desktops.
  const [connectHost, setConnectHost] = useState<string | null>(null);

  // Raw cluster-VM delete (the "other" rows) is owned here, mirroring the old
  // OtherVmsSection: local in-flight tracking + a guarded confirm dialog.
  const deleteVm = useDeleteClusterVm();
  const [deleteVmTarget, setDeleteVmTarget] = useState<ClusterVm | null>(null);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());

  const rows = useMemo(() => buildRows(desktops, clusterVms, jobs), [desktops, clusterVms, jobs]);

  // REMOVED: the Managed/Other type filter + badge, and the server-side `managed` flag
  // behind them. Every VM on the cluster is one row in one list; whether we hold a desktop
  // record for it is an attribute of the row, not a category the list is split by.

  // Status chips from whatever statuses are actually present (stable across the
  // type filter so a selected chip never disappears mid-interaction).
  const statusOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      const key = r.status.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const present = [...counts.keys()].sort((a, b) => {
      const ai = STATUS_ORDER.indexOf(a);
      const bi = STATUS_ORDER.indexOf(b);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
    return [
      { value: "all", label: "All", count: rows.length },
      ...present.map((s) => ({ value: s, label: s, count: counts.get(s) ?? 0 })),
    ];
  }, [rows]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter !== "all" && r.status.toLowerCase() !== statusFilter) return false;
      if (q) {
        const hay = `${r.name} ${r.ipAddress ?? ""} ${r.node ?? ""} ${r.assignedUser ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, statusFilter, search]);

  const filtered = statusFilter !== "all" || search.trim().length > 0;

  const columns: Column<VmRow>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      render: (row) => (
        <div>
          <span className="font-medium">{row.name}</span>
          {row.description && (
            <p className="text-xs text-muted-foreground">{row.description}</p>
          )}
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      sortable: true,
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: "ipAddress",
      header: "IP Address",
      sortable: true,
      render: (row) => (
        <div>
          <span className="font-mono text-xs text-foreground">{row.ipAddress ?? "—"}</span>
          {row.lastSeenAt && (
            <p
              className="text-[11px] text-muted-foreground"
              title={`Last agent snapshot: ${new Date(row.lastSeenAt).toLocaleString()}`}
            >
              updated {timeAgo(row.lastSeenAt)}
            </p>
          )}
        </div>
      ),
    },
    {
      key: "node",
      header: "Node",
      className: "hidden sm:table-cell",
      render: (row) =>
        row.node ? (
          <div className="flex items-center gap-1.5">
            <Server className="h-3 w-3 text-muted-foreground" />
            <span className="text-xs">{row.node}</span>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
    {
      key: "spec",
      header: "Spec",
      className: "hidden md:table-cell",
      render: (row) => {
        const cores = row.processorCount;
        const ram = row.memStartupMB;
        if (cores == null && ram == null) {
          return <span className="text-xs text-muted-foreground">—</span>;
        }
        return (
          <div className="flex items-center gap-1.5 text-xs">
            <Cpu className="h-3 w-3 text-muted-foreground" />
            <span>{cores != null ? `${cores} vCPU` : "—"}</span>
            <span className="text-muted-foreground/50">·</span>
            <MemoryStick className="h-3 w-3 text-muted-foreground" />
            <span>{ram != null && ram > 0 ? formatRam(ram) : "—"}</span>
          </div>
        );
      },
    },
    {
      // Keyed to the FIELD, not to "age": DataTable's comparator reads row[key], so the
      // old decorative "age" key sorted nothing at all (row.age is undefined) even though
      // the header looked clickable. creationTime is ISO-8601, which sorts correctly as a
      // plain string — no date parsing in the comparator.
      key: "creationTime",
      header: "Age",
      sortable: true,
      className: "hidden lg:table-cell",
      render: (row) =>
        row.creationTime ? (
          <div className="flex items-center gap-1.5">
            <Clock className="h-3 w-3 text-muted-foreground" />
            <span
              className="text-xs"
              title={`Created ${new Date(row.creationTime).toLocaleString()}`}
            >
              {formatAge(row.creationTime)}
            </span>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
    {
      key: "assignedUser",
      header: "Assigned User",
      // Tint the whole cell for lease state instead of a floating pill: slate while the lease
      // is still just a reservation, emerald once someone is signed in, amber once the guest
      // reports them disconnected (still theirs to resume). Reads on both light + dark and
      // stays visible under the row hover. No lease = no tint; it is simply available.
      cellClassName: (row) => {
        if (!row.desktop) return undefined;
        if (!row.assignedUser) {
          // Unleased + workspace maintenance on → amber tint to match the chip below.
          return isInMaintenance(row.desktop)
            ? "bg-amber-500/[0.09] dark:bg-amber-400/[0.07]"
            : undefined;
        }
        if (!isLoginConfirmed(row.desktop)) return "bg-slate-500/[0.07] dark:bg-slate-400/[0.07]";
        return isDisconnected(row.desktop)
          ? "bg-amber-500/[0.09] dark:bg-amber-400/[0.07]"
          : "bg-emerald-500/[0.09] dark:bg-emerald-400/[0.07]";
      },
      render: (row) => {
        // A VM with no desktop row has no LEASE to hold, so it can't be "Available" —
        // that word means "free for the broker to hand out", and nothing here can hand out
        // a VM we have no row for. It is deliberately NOT collapsed into "Available":
        // labelling the customer's domain controller as an available desktop would be a
        // lie with consequences.
        //
        // Right now this dash is also the tell for an ORPHAN — a pool VM whose row was
        // retired while the VM kept running. Once those rows are restored the dash means
        // only what it says: not a pool desktop.
        if (!row.desktop) {
          return (
            <span
              className="text-xs text-muted-foreground"
              title="No desktop record for this VM — it isn't leasable (infrastructure VM, or a pool clone whose record was retired)"
            >
              —
            </span>
          );
        }
        const user = row.assignedUser;
        if (!user) {
          // WORKSPACE MAINTENANCE overrides the "Available" label (server-stamped, see
          // GET /api/desktops): while the switch is on the broker refuses to hand this box
          // out, so calling it Available would be false. Leased rows below are untouched —
          // maintenance never disturbs a session in progress.
          if (isInMaintenance(row.desktop)) {
            return (
              <span
                className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400"
                title="Workspace maintenance mode is on — this desktop is not being handed out until it's turned off"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                Maintenance
              </span>
            );
          }
          // NO LEASE = AVAILABLE, full stop. The "in use · no lease" state this used to render
          // is gone with the occupancy veto (2026-07-31): a desktop that was signed into is
          // deleted when its lease ends rather than returned to the pool, so an unleased box is
          // clean by construction and the broker will hand it out. Out-of-band logins
          // (direct-to-IP, Proxmox console) are deliberately outside this system — they are not
          // probed, not counted, and not swept up automatically.
          return (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />
              Available
            </span>
          );
        }
        // LEASED. Two distinct states, and conflating them is what made a stuck connect look
        // identical to a working desktop:
        //   RESERVED — leased, but the guest has not shown a session yet. The user is still
        //              connecting (or never will). Slate dot, and it lapses back to the pool
        //              after the activation window.
        //   IN USE   — login confirmed. Pulsing emerald = attached now, amber = disconnected.
        // Both read from the guest, so a LAN user and a relay user look the same.
        const confirmed = isLoginConfirmed(row.desktop);
        const disconnected = isDisconnected(row.desktop);
        const idle = getIdleMinutes(row.desktop);
        return (
          <div className="flex flex-col items-start gap-0.5">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 text-xs font-medium",
                !confirmed
                  ? "text-slate-600 dark:text-slate-300"
                  : disconnected
                    ? "text-amber-700 dark:text-amber-300"
                    : "text-emerald-700 dark:text-emerald-300"
              )}
              title={
                // "Signed in now" alone was misleading on an Active session nobody had touched
                // in a day: attached is not the same as present, and idle is what decides
                // whether the box is about to be recycled.
                !confirmed
                  ? `Reserved for this user — no Windows session yet. Returns to the pool if nobody signs in within ${VDI_LEASE_ACTIVATION_MINUTES} min.`
                  : disconnected
                    ? "Disconnected — their session is still running, box held for resume"
                    : idle !== null && idleIsCritical(idle)
                      ? "Session attached but idle past the recycle window — due to be recycled"
                      : "Signed in (session attached)"
              }
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  !confirmed
                    ? "bg-slate-400"
                    : disconnected
                      ? "bg-amber-500"
                      : "bg-emerald-500 animate-pulse"
                )}
              />
              {user}
            </span>
            {(!confirmed || disconnected || idle !== null) && (
              <span
                className={cn(
                  "pl-3 text-[10px] leading-tight",
                  confirmed && idle !== null && idleIsCritical(idle)
                    ? "font-medium text-rose-700 dark:text-rose-300"
                    : "text-muted-foreground"
                )}
                title={confirmed && idle !== null ? idleTitle(idle) : undefined}
              >
                {!confirmed
                  ? "reserved · waiting for sign-in"
                  : [disconnected ? "disconnected" : null, idle !== null ? idleLabel(idle) : null]
                      .filter(Boolean)
                      .join(" · ")}
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: "actions",
      header: "",
      className: "w-24",
      render: (row) => {
        // --- Has a desktop row: full lifecycle controls ---
        if (row.desktop) {
          const d = row.desktop;
          if (d.status === "deleting") return <DeletingIndicator />;
          if (d.busy) {
            return (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="ark-spinner" />
                Working…
              </div>
            );
          }
          return (
            <div className="flex items-center justify-end gap-1">
              {d.status === "running" && (
                <button
                  className="rounded p-1.5 text-muted-foreground hover:text-teal hover:bg-teal/10 transition-colors"
                  title="Connect to desktop"
                  onClick={() => onConnect(d)}
                >
                  <Monitor className="h-3.5 w-3.5" />
                </button>
              )}
              {canStartStop && d.status === "stopped" && (
                <button
                  className="rounded p-1.5 text-muted-foreground hover:text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 transition-colors"
                  title="Start desktop"
                  onClick={() => onStart(d.id)}
                >
                  <Play className="h-3.5 w-3.5" />
                </button>
              )}
              {canStartStop && d.status === "running" && (
                <button
                  className="rounded p-1.5 text-muted-foreground hover:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-500/10 transition-colors"
                  title="Stop desktop"
                  onClick={() => onStop(d.id)}
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                className="rounded p-1.5 text-muted-foreground hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                title="Delete desktop"
                onClick={() => onDeleteDesktop(d)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        }

        // --- No desktop record: connect (by IP) + guarded delete ---
        const vm = row.vm;
        if (!vm) return null;
        // Same in-progress treatment as the teardown above. These were two different
        // renderings of one state — a StatusBadge here, a spinner there — purely because
        // the two row kinds were built by two different code paths. One list, one way of
        // saying "this is being deleted".
        if (deletingIds.has(vm.vmId)) return <DeletingIndicator />;
        // Delete is offered ONLY for VMs WE cloned (provisioned) — a VM we didn't create
        // (server / infra) shows NO delete button at all. Provenance from the snapshot,
        // never a name. The server enforces the same rule as a double-check.
        // Connecting is just a raw-IP RDP/VNC session (same path Quick Connect
        // uses) — no desktop row required. Offer it whenever the VM is running
        // and the snapshot has an IP; the Quick Connect tab collects credentials
        // and lets the user switch RDP↔VNC (we don't yet know the guest OS).
        const canConnect =
          vm.state.toLowerCase() === "running" && !!vm.ipAddress;
        return (
          <div className="flex items-center justify-end gap-1">
            {canConnect && (
              <button
                className="rounded p-1.5 text-muted-foreground hover:text-teal hover:bg-teal/10 transition-colors"
                title={`Connect to ${vm.ipAddress} (RDP — switch to VNC in the dialog if it's Linux)`}
                onClick={() => setConnectHost(vm.ipAddress ?? null)}
              >
                <Monitor className="h-3.5 w-3.5" />
              </button>
            )}
            {vm.provisioned && (
              <button
                className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-500/10"
                title="Delete VM (removes the VM + its disks, frees storage)"
                onClick={() => setDeleteVmTarget(vm)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <section className="space-y-3">
      {/* Filters: search + type + status */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[200px] max-w-xs flex-1">
          <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background py-2 pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="Search name, IP, node, user…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={DESKTOP_LIST_FILTER_MAX_LENGTH}
          />
        </div>

        {/* REMOVED 2026-07-27: the Managed/Other Type filter. One list, one key. */}
        <label className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Status
          <select
            className="rounded-lg border border-input bg-background px-3 py-2 text-sm font-normal normal-case text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            {statusOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label.charAt(0).toUpperCase() + o.label.slice(1)} ({o.count})
              </option>
            ))}
          </select>
        </label>

        {filtered && (
          <span className="text-xs text-muted-foreground">
            {visible.length} of {rows.length}
          </span>
        )}
      </div>

      <div className="max-h-[600px] overflow-y-auto">
        <DataTable
          columns={columns}
          data={visible}
          keyExtractor={(r) => r.id}
          emptyMessage="No VMs match these filters"
          // Newest first. The thing an admin is looking for on this screen is almost
          // always what just changed — a clone that landed, a VM someone added — and
          // that is the newest row, not the alphabetically first one.
          defaultSortKey="creationTime"
          defaultSortDir="desc"
          rowClassName={(r) =>
            r.vm && deletingIds.has(r.vm.vmId) ? "opacity-50 pointer-events-none" : undefined
          }
        />
      </div>

      <ConfirmDialog
        open={!!deleteVmTarget}
        onOpenChange={(o) => !o && setDeleteVmTarget(null)}
        title="Delete VM"
        description={`Permanently delete "${deleteVmTarget?.name}" and its virtual disks from ${deleteVmTarget?.node || "the host"}? This removes the VM and reclaims its storage — it cannot be undone.`}
        confirmLabel="Delete VM"
        variant="destructive"
        onConfirm={() => {
          const vm = deleteVmTarget;
          setDeleteVmTarget(null);
          if (!vm) return;
          setDeletingIds((prev) => new Set(prev).add(vm.vmId));
          deleteVm.mutate(vm.vmId, {
            onError: () =>
              setDeletingIds((prev) => {
                const next = new Set(prev);
                next.delete(vm.vmId);
                return next;
              }),
          });
        }}
      />

      {/* Raw-host connect for the "other" VMs — same dialog managed desktops use,
          just targeting a bare IP (host set → no desktop row needed). */}
      <ConnectDialog
        open={!!connectHost}
        desktopId={null}
        host={connectHost}
        onClose={() => setConnectHost(null)}
      />
    </section>
  );
}
