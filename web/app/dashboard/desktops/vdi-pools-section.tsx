"use client";

import { useState, useMemo } from "react";
import { Layers, Plus, Image as ImageIcon, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { PoolCard } from "@/app/dashboard/desktops/components/pool-card";
import { useVdiPools, useDeleteVdiPool, type VdiPool } from "@/lib/hooks/use-vdi-pools";
import { provisionLabel, provisionNeedsAttention } from "@/lib/vdi-provision-decision";
import { VdiPoolDesktopsDialog } from "./vdi-pool-desktops-dialog";
import { CreatePoolDialog } from "./create-pool-dialog";
import { EditPoolDialog } from "./edit-pool-dialog";
import { ScalePoolDialog } from "./scale-pool-dialog";
import { RegisterImageDialog } from "./register-image-dialog";
import { GoldenImagesDialog } from "./golden-images-dialog";
import { ConfirmDialog } from "@/app/dashboard/components/confirm-dialog";

/**
 * The Hyper-V VDI admin surface on the Desktops page: create pools, see the
 * desktops in each, and add/remove desktops. Entitlement ("who can claim a
 * desktop") lives on its own Access tab now — not here. Gated to Hyper-V
 * workspaces.
 */
export function VdiPoolsSection({ enabled = true }: { enabled?: boolean }) {
  const { data: pools, isLoading } = useVdiPools(enabled);
  const [managePool, setManagePool] = useState<VdiPool | null>(null);
  const [editPool, setEditPool] = useState<VdiPool | null>(null);
  const [scalePool, setScalePool] = useState<VdiPool | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showRegister, setShowRegister] = useState(false);
  const [showImages, setShowImages] = useState(false);
  const [deletePool, setDeletePool] = useState<VdiPool | null>(null);
  const deletePoolMut = useDeleteVdiPool();
  // Folded by default — keep the page's top compact; the collapsed summary still
  // surfaces paused/failed pools without a click.
  const [open, setOpen] = useState(false);

  // Compact at-a-glance summary shown next to the header while collapsed, so folding
  // still surfaces trouble (paused / failed pools) without a click.
  const summary = useMemo(() => {
    const list = pools ?? [];
    const paused = list.filter((p) => p.storagePaused).length;
    const failed = list.reduce((n, p) => n + (p.stats?.error ?? 0), 0);
    return { count: list.length, paused, failed };
  }, [pools]);

  if (!enabled) return null;

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-2 text-left"
          aria-expanded={open}
        >
          <ChevronRight
            className={cn(
              "h-4 w-4 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
          <h2 className="text-sm font-semibold text-foreground">Desktop pools</h2>
          {!open && (
            <span className="text-xs text-muted-foreground">
              {summary.count} {summary.count === 1 ? "pool" : "pools"}
            </span>
          )}
          {!open && (summary.paused > 0 || summary.failed > 0) && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warn)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--warn)]">
              {summary.paused > 0 && `${summary.paused} paused`}
              {summary.paused > 0 && summary.failed > 0 && " · "}
              {summary.failed > 0 && `${summary.failed} failed`}
            </span>
          )}
        </button>
        <div className="flex items-center gap-2">
          <button
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground hover:bg-muted transition-colors"
            onClick={() => setShowImages(true)}
          >
            <ImageIcon className="h-3.5 w-3.5" />
            Images
          </button>
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-teal"
            onClick={() => setShowCreate(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            New pool
          </button>
        </div>
      </div>

      {open &&
        (isLoading ? (
        <p className="text-sm text-muted-foreground">Loading pools…</p>
      ) : !pools || pools.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-6 text-center">
          <p className="text-sm text-muted-foreground">
            No pools yet. Create one to start provisioning desktops automatically.
          </p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {pools.map((pool) => {
            const st = pool.stats;
            // Bar denominator = the pool's target, its only size.
            const target = pool.targetSize;
            // Bar NUMERATOR = the pool's own desktop rows — the same number
            // decideProvision measures against the target.
            // Surface the provisioning decision on the card. Anything an admin must ACT
            // on (disabled / at target / low storage) becomes the amber warning line;
            // the benign states ride in the "Provisioning" stat so the card always
            // answers "is this thing cloning?" without opening a dialog.
            // Disabled is the simplest state there is: nothing provisions, nobody
            // connects, nothing can be added. The "Disabled" badge in the header says
            // it all, so we suppress the provisioning warning + stat entirely rather
            // than explaining the reconciler to the admin.
            const prov = pool.enabled ? pool.provision : undefined;
            // A VM that exists but failed provisioning is the one state nothing resolves
            // on its own: it boots with the golden image's hostname and no domain join, so
            // the broker will never lease it, and we only ever destroy a VM a human points
            // at. It outranks the provisioning message — leaving a bootable, unjoined clone
            // sitting on the cluster is worse news than a pool being a desktop short.
            const faultyWarning =
              st.faulty > 0
                ? `${st.faulty} desktop${st.faulty === 1 ? "" : "s"} exist on the host but FAILED provisioning (no domain join / golden hostname). ${st.faulty === 1 ? "It" : "They"} will never be leased and nothing removes ${st.faulty === 1 ? "it" : "them"} automatically — open Manage desktops and delete ${st.faulty === 1 ? "it" : "them"}.`
                : undefined;
            const provWarning =
              prov && provisionNeedsAttention(prov.reason) ? prov.message : undefined;
            return (
              <PoolCard
                key={pool.id}
                icon={Layers}
                title={pool.name}
                subtitle={pool.description || `${pool.assignmentModel} pool`}
                enabled={pool.enabled}
                warning={
                  pool.enabled
                    ? (faultyWarning ??
                      provWarning ??
                      (pool.storagePaused ? "Provisioning paused — low storage" : undefined))
                    : faultyWarning
                }
                stats={[
                  { label: "Ready", value: st.available },
                  // "Creating" must mean creating. A row stuck in flight with no job behind
                  // it is not progress — it's a held slot, so it gets counted separately
                  // instead of quietly padding this number for days.
                  { label: "Creating", value: Math.max(0, st.creating - st.stalled) },
                  ...(st.stalled > 0 ? [{ label: "Stuck", value: st.stalled }] : []),
                  ...(st.faulty > 0 ? [{ label: "Faulty VM", value: st.faulty }] : []),
                  // Rows the agent's inventory no longer names — never in the list, never
                  // leased. Shown so "Ready" can't silently include them.
                  ...(st.missing > 0 ? [{ label: "Missing", value: st.missing }] : []),
                  { label: "Failed", value: st.error },
                  { label: "Target", value: pool.targetSize > 0 ? pool.targetSize : "—" },
                  ...(prov
                    ? [
                        {
                          label: "Provisioning",
                          value: (
                            <span title={prov.message}>
                              {prov.reason === "creating"
                                ? `Cloning ${prov.toCreate}`
                                : provisionLabel(prov.reason)}
                            </span>
                          ),
                        },
                      ]
                    : []),
                ]}
                // No scaling a disabled pool — the reconciler ignores it, so a target
                // change would silently do nothing. Re-enable it first (Edit pool).
                onScale={pool.enabled ? () => setScalePool(pool) : undefined}
                scaleLabel="Scale pool"
                onManage={() => setManagePool(pool)}
                manageLabel="Manage desktops"
                onEdit={() => setEditPool(pool)}
                editLabel="Edit pool"
                onDelete={() => setDeletePool(pool)}
                deleteLabel="Delete pool"
                progress={{
                  value: st.total,
                  max: target,
                  label: "Provisioned",
                }}
              />
            );
          })}
        </div>
      ))}

      <GoldenImagesDialog
        open={showImages}
        onOpenChange={setShowImages}
        onRegister={() => setShowRegister(true)}
      />

      <RegisterImageDialog open={showRegister} onOpenChange={setShowRegister} />

      <CreatePoolDialog open={showCreate} onOpenChange={setShowCreate} />

      <EditPoolDialog
        pool={editPool}
        onOpenChange={(o) => !o && setEditPool(null)}
      />

      <ScalePoolDialog
        pool={scalePool}
        onOpenChange={(o) => !o && setScalePool(null)}
      />

      <VdiPoolDesktopsDialog
        open={!!managePool}
        onOpenChange={(o) => !o && setManagePool(null)}
        pool={managePool}
      />

      <ConfirmDialog
        open={!!deletePool}
        onOpenChange={(o) => !o && setDeletePool(null)}
        title="Delete pool?"
        description={
          deletePool
            ? `Remove "${deletePool.name}"? This is a soft delete — it only flags the pool policy and stops the reconciler from creating new desktops. Its existing desktops are NOT touched (delete those separately).`
            : ""
        }
        confirmLabel="Delete pool"
        variant="destructive"
        onConfirm={() => deletePool && deletePoolMut.mutate(deletePool.id)}
      />
    </section>
  );
}
