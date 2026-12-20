"use client";

import { useState } from "react";
import { Plus, Trash2, Monitor, Eraser } from "lucide-react";
import { StatusBadge } from "@/app/dashboard/components/status-badge";
import { ConfirmDialog } from "@/app/dashboard/components/confirm-dialog";
import { useDesktops, useDeleteDesktop } from "@/lib/hooks/use-desktops";
import { useAddPoolDesktop, usePurgePool, type VdiPool } from "@/lib/hooks/use-vdi-pools";
import type { Desktop } from "@/lib/providers/types";
import { VDI_IDLE_RECYCLE_MINUTES } from "@/lib/vdi-broker-limits";

/**
 * Show + manage the desktops in a VDI pool: list them (filtered from the desktop
 * list by poolId), add one (enqueues a clone), or delete one (enqueues teardown).
 * Wired to POST /api/pools/:id/desktops and DELETE /api/desktops/:id.
 */
export function VdiPoolDesktopsDialog({
  open,
  onOpenChange,
  pool,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pool: VdiPool | null;
}) {
  const { data: allDesktops = [], isLoading } = useDesktops();
  const addDesktop = useAddPoolDesktop();
  const deleteDesktop = useDeleteDesktop();
  const purgePool = usePurgePool();

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Desktop | null>(null);
  const [confirmPurge, setConfirmPurge] = useState(false);

  if (!open || !pool) return null;

  const desktops = allDesktops.filter(
    (d) => (d.providerData as { poolId?: string } | undefined)?.poolId === pool.id
  );

  // Errored desktops the server can clean up right now (live per-pool count). Stuck
  // provisioning ghosts are also purged server-side, so we still allow purge at 0.
  const erroredCount = pool.stats?.error ?? 0;

  const close = () => {
    setError(null);
    setNotice(null);
    onOpenChange(false);
  };

  const handleAdd = () => {
    setError(null);
    setNotice(null);
    addDesktop.mutate(pool.id, {
      onError: (e: unknown) =>
        setError(e instanceof Error ? e.message : "Failed to add desktop"),
    });
  };

  const handlePurge = () => {
    setError(null);
    setNotice(null);
    purgePool.mutate(pool.id, {
      onSuccess: (r) => {
        // Purge is DB-only now, so the message says exactly what happened to ROWS and
        // makes the no-VM-was-touched part explicit — the old wording promised host
        // cleanup, which is precisely the behaviour we removed.
        if (r.noInventory) {
          setNotice(
            "Nothing purged — no live VM inventory for this pool's cluster yet, so there is no way to tell a dead row from a working desktop. Wait for the agent's next check-in."
          );
          return;
        }
        if (r.purgedRows === 0) {
          setNotice(
            r.keptWithVm > 0
              ? `Nothing to purge — all ${r.keptWithVm} desktop${r.keptWithVm === 1 ? "" : "s"} still ${r.keptWithVm === 1 ? "has" : "have"} a live VM on the host.`
              : "Nothing to purge — no dead rows."
          );
          return;
        }
        setNotice(
          `Removed ${r.purgedRows} row${r.purgedRows === 1 ? "" : "s"} with no VM on the host. No VM was deleted.`
        );
      },
      onError: (e: unknown) =>
        setError(e instanceof Error ? e.message : "Failed to purge desktops"),
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-2xl rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[85vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-lg font-semibold text-card-foreground">
              Desktops in {pool.name}
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {desktops.length} desktop(s) · target {pool.targetSize > 0 ? pool.targetSize : "—"}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-medium text-muted-foreground hover:text-red-600 hover:border-red-500/40 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors disabled:opacity-50"
              onClick={() => setConfirmPurge(true)}
              disabled={purgePool.isPending}
              title="Remove errored desktops and stuck ghost rows"
            >
              <Eraser className="h-3.5 w-3.5" />
              {purgePool.isPending
                ? "Purging…"
                : `Purge errored${erroredCount > 0 ? ` (${erroredCount})` : ""}`}
            </button>
            <button
              className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
              onClick={handleAdd}
              // Disabled pool = nothing gets created, by any route (the server
              // rejects it too). Keeps "disabled" meaning exactly one thing.
              // Low storage is the same deal: the reconciler pauses, so the manual
              // button must not be a way around it. Re-checked server-side in
              // provisionExtraDesktop — this only saves the round-trip and says why.
              disabled={addDesktop.isPending || !pool.enabled || pool.storagePaused}
              title={
                !pool.enabled
                  ? "Pool is disabled — enable it first"
                  : pool.storagePaused
                    ? `Storage is below the safe free-space floor${
                        pool.storageFreeGb != null
                          ? ` (${Math.round(pool.storageFreeGb * 10) / 10} GB free)`
                          : ""
                      } — free space and it resumes automatically`
                    : "Add one desktop"
              }
            >
              <Plus className="h-3.5 w-3.5" />
              {addDesktop.isPending ? "Adding…" : "Add desktop"}
            </button>
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="text-xs text-red-600 dark:text-red-400 break-all">{error}</p>
          </div>
        )}
        {notice && (
          <div className="mt-3 rounded-md border border-teal/30 bg-teal/5 p-2">
            <p className="text-xs text-teal break-all">{notice}</p>
          </div>
        )}

        {/* List — capped height + scroll */}
        <div className="mt-4 max-h-[55vh] overflow-y-auto rounded-lg border border-border divide-y divide-border">
          {isLoading ? (
            <p className="p-3 text-sm text-muted-foreground">Loading…</p>
          ) : desktops.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No desktops yet. Click “Add desktop”, or set a ready buffer ≥ 1 so the pool
              auto-provisions.
            </p>
          ) : (
            desktops.map((d) => {
              const pd = d.providerData as
                | {
                    assignedUserEmail?: string;
                    assignedOsUsername?: string;
                    ipAddress?: string;
                    loggedOnUser?: string;
                    sessionState?: string;
                    sessionIdleMinutes?: number;
                    maintenance?: boolean;
                  }
                | undefined;
              // Idle minutes, shown for ANY session state — it is the sole recycle trigger, so
              // it is the only number here that predicts a desktop disappearing.
              const idleMins =
                typeof pd?.sessionIdleMinutes === "number" && pd.sessionIdleMinutes >= 0
                  ? pd.sessionIdleMinutes
                  : null;
              return (
                <div key={d.id} className="flex items-center gap-3 px-3 py-2.5">
                  <Monitor className="h-4 w-4 text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1">
                    <span className="text-sm font-medium text-foreground truncate">
                      {d.name}
                    </span>
                    {/* Windows account first — the OAuth email only gates the API and is not
                        who signs into the desktop. Falls back to it just so the line is never
                        blank on an older row that predates assigned_os_username. Unleased boxes
                        show the workspace-maintenance overlay (server-stamped) instead of
                        reading as quietly idle — the IP stays visible for admin RDP. */}
                    {pd?.assignedOsUsername || pd?.assignedUserEmail ? (
                      <p className="text-xs text-muted-foreground truncate">
                        Leased to {pd.assignedOsUsername ?? pd.assignedUserEmail}
                      </p>
                    ) : pd?.maintenance ? (
                      <p className="text-xs font-medium text-amber-600 dark:text-amber-400 truncate">
                        Maintenance{pd?.ipAddress ? ` · ${pd.ipAddress}` : ""}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground truncate">
                        {pd?.ipAddress ? pd.ipAddress : "Unassigned"}
                      </p>
                    )}
                    {/* Ground-truth presence (prober): who's ACTUALLY signed in, vs the lease above. */}
                    {pd?.loggedOnUser && (
                      <p className="text-xs text-teal truncate">
                        ● {pd.loggedOnUser} signed in
                        {pd.sessionState && pd.sessionState !== "Active"
                          ? ` (${pd.sessionState})`
                          : ""}
                        {idleMins !== null ? ` · idle ${idleMins}m` : ""}
                        {idleMins !== null && idleMins >= VDI_IDLE_RECYCLE_MINUTES
                          ? " · due for recycle"
                          : ""}
                      </p>
                    )}
                  </div>
                  <StatusBadge status={d.status} />
                  <button
                    className="rounded p-1.5 text-muted-foreground hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors disabled:opacity-50"
                    title="Delete desktop"
                    onClick={() => setDeleteTarget(d)}
                    disabled={deleteDesktop.isPending}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="mt-6 flex items-center justify-end">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
            onClick={close}
          >
            Done
          </button>
        </div>
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title="Delete desktop"
        description={`Permanently remove "${deleteTarget?.name}"? The VM + its disk are destroyed (the user's profile + files live elsewhere). This cannot be undone.`}
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={() => {
          if (deleteTarget) {
            deleteDesktop.mutate(deleteTarget.id, {
              onError: (e: unknown) =>
                setError(e instanceof Error ? e.message : "Failed to delete desktop"),
            });
          }
          setDeleteTarget(null);
        }}
      />

      <ConfirmDialog
        open={confirmPurge}
        onOpenChange={setConfirmPurge}
        title="Purge errored desktops"
        description={`Clean up "${pool.name}": remove every errored desktop and any stuck ghost rows, and sweep the host for orphaned clone files/VMs this pool no longer owns. Errored VMs are torn down on the host; ghost rows are removed directly; leftover disks from failed clones are reclaimed. Healthy (available/assigned/in-flight) desktops are untouched, and DB rows are recoverable (soft-delete).`}
        confirmLabel="Purge"
        variant="destructive"
        onConfirm={() => {
          handlePurge();
          setConfirmPurge(false);
        }}
      />
    </div>
  );
}
