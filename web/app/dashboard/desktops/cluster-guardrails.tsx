"use client";

import { useState } from "react";
import { HardDrive, MemoryStick, ChevronRight, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  useClusters,
  useUpdateClusterGuardrails,
  type ClusterInfo,
} from "@/lib/hooks/use-vdi-pools";
import { NumberField } from "@/app/components/ui/number-field";

// ============================================================================
// Cluster guardrails — per-cluster provisioning FLOORS an admin can tune from the
// dashboard (no redeploy). Storage floor (GB) + memory floor (MB, 0 = off). They
// PAUSE both pool auto-fill and the manual "Add desktop" while the cluster's
// least-free volume / node RAM is under the floor, and auto-resume when it frees.
// Enforced SERVER-SIDE (reconciler + manual add); this UI only stores the values.
// Admin-only on the server (PATCH re-checks workspace_members), so a non-admin's
// save just fails generically.
// ============================================================================

const INPUT_CLS =
  "w-24 rounded-lg border border-border bg-background px-2 py-1 text-sm text-foreground focus:border-teal focus:outline-none";

type Draft = { storageFloorGb: number; memoryFloorMb: number };

export function ClusterGuardrails({ enabled = true }: { enabled?: boolean }) {
  const { data: clusters } = useClusters(enabled);
  const update = useUpdateClusterGuardrails();
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [errorId, setErrorId] = useState<string | null>(null);

  // No managed clusters yet (no agent has checked in) → render nothing.
  if (!clusters || clusters.length === 0) return null;

  const draftFor = (c: ClusterInfo): Draft =>
    drafts[c.clusterId] ?? { storageFloorGb: c.storageFloorGb, memoryFloorMb: c.memoryFloorMb };

  const patchDraft = (c: ClusterInfo, patch: Partial<Draft>) =>
    setDrafts((d) => ({ ...d, [c.clusterId]: { ...draftFor(c), ...patch } }));

  const isDirty = (c: ClusterInfo) => {
    const d = draftFor(c);
    return d.storageFloorGb !== c.storageFloorGb || d.memoryFloorMb !== c.memoryFloorMb;
  };

  const save = (c: ClusterInfo) => {
    const d = draftFor(c);
    setSavingId(c.clusterId);
    setErrorId(null);
    update.mutate(
      { clusterId: c.clusterId, storageFloorGb: d.storageFloorGb, memoryFloorMb: d.memoryFloorMb },
      {
        onSuccess: () =>
          setDrafts((prev) => {
            const next = { ...prev };
            delete next[c.clusterId]; // clear the draft; the refetch now carries the saved value
            return next;
          }),
        onError: () => setErrorId(c.clusterId),
        onSettled: () => setSavingId(null),
      }
    );
  };

  return (
    <section className="space-y-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
        aria-expanded={open}
      >
        <ChevronRight
          className={cn(
            "h-4 w-4 text-muted-foreground transition-transform",
            open && "rotate-90"
          )}
        />
        <h2 className="text-sm font-semibold text-foreground">Cluster guardrails</h2>
        {!open && (
          <span className="text-xs text-muted-foreground">
            storage &amp; memory floors ({clusters.length})
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Pause provisioning when a cluster runs low. Storage floor is GB free on the least-free
            volume; memory floor is MB free on the least-free node (0 = off). Both auto-resume when
            space frees.
          </p>
          <div className="grid max-h-[420px] gap-3 overflow-y-auto">
            {clusters.map((c) => {
              const d = draftFor(c);
              const dirty = isDirty(c);
              const saving = savingId === c.clusterId;
              return (
                <div
                  key={c.clusterId}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-card-foreground" title={c.clusterName}>
                      {c.clusterName}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {c.nodeCount} node{c.nodeCount === 1 ? "" : "s"}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <HardDrive className="h-4 w-4 text-teal" />
                      <span>Storage floor (GB)</span>
                      <NumberField
                        value={d.storageFloorGb}
                        onChange={(n) => patchDraft(c, { storageFloorGb: n })}
                        min={0}
                        className={INPUT_CLS}
                      />
                    </label>
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <MemoryStick className="h-4 w-4 text-teal" />
                      <span>Memory floor (MB)</span>
                      <NumberField
                        value={d.memoryFloorMb}
                        onChange={(n) => patchDraft(c, { memoryFloorMb: n })}
                        min={0}
                        className={INPUT_CLS}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={!dirty || saving}
                      onClick={() => save(c)}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
                        dirty && !saving
                          ? "bg-teal text-white hover:opacity-90"
                          : "cursor-not-allowed bg-muted text-muted-foreground"
                      )}
                    >
                      {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {saving ? "Saving" : "Save"}
                    </button>
                  </div>
                  {errorId === c.clusterId && (
                    <span className="w-full text-[11px] text-[var(--danger)]">
                      Couldn&apos;t save — check you&apos;re an admin and try again.
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
