"use client";

import { useState } from "react";
import { AlertTriangle, Info } from "lucide-react";
import { useScalePool, type VdiPool } from "@/lib/hooks/use-vdi-pools";
import { NumberField } from "@/app/components/ui/number-field";
import { VDI_POOL_LIMITS } from "@/lib/validation";
import { provisionLabel, provisionNeedsAttention } from "@/lib/vdi-provision-decision";

/**
 * Bulk-scale a pool to a target desktop count (desired-state provisioning).
 * Setting a target just updates policy — the reconciler then converges the pool's
 * total desktops toward it, a few clones at a time (in-flight cap) and pausing if
 * storage is low. So this dialog is honest by construction: it shows the LIVE
 * progress (ready / creating / failed vs target) and never claims "done" early.
 */
export function ScalePoolDialog({
  pool,
  onOpenChange,
}: {
  pool: VdiPool | null;
  onOpenChange: (open: boolean) => void;
}) {
  const scale = useScalePool();
  const [target, setTarget] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  // Seed the target input from the pool each time it opens.
  const [seededId, setSeededId] = useState<string | null>(null);
  if (pool && seededId !== pool.id) {
    setSeededId(pool.id);
    // Default the input to the current target, or the current total if unset.
    setTarget(pool.targetSize > 0 ? pool.targetSize : pool.stats.total);
    setError(null);
  }

  if (!pool) return null;

  const s = pool.stats;
  const close = () => {
    setSeededId(null);
    setError(null);
    onOpenChange(false);
  };

  const handleSubmit = () => {
    setError(null);
    scale.mutate(
      { pool, targetSize: target },
      {
        onSuccess: close,
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to scale pool"),
      }
    );
  };

  const inputCls =
    "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring";
  const labelCls = "text-xs font-medium text-muted-foreground";

  // Honest progress bar segments: assigned + available = provisioned; creating is
  // in flight; failed needs attention. Denominator is the (new-or-current) target.
  const denom = Math.max(1, target || pool.targetSize || s.total);
  const pctOf = (n: number) => Math.min(100, (n / denom) * 100);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 mx-4 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg">
        <h3 className="text-lg font-semibold text-card-foreground">Scale pool</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Set how many desktops{" "}
          <span className="font-medium text-foreground">{pool.name}</span> should
          have. They provision a few at a time — you can close this and watch progress
          on the pool card.
        </p>

        {pool.storagePaused && (
          <div className="mt-3 flex items-start gap-2 rounded-md border border-[var(--warn)]/30 bg-[var(--warn-soft)] p-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warn)]" />
            <p className="text-xs text-[var(--warn)]">
              Provisioning is paused — storage is below the safe free-space floor
              {/* raw float from the provider snapshot (69.09923…) — one decimal reads as a number */}
              {pool.storageFreeGb != null
                ? ` (${(Math.round(pool.storageFreeGb * 10) / 10).toLocaleString()} GB free)`
                : ""}
              .
              Free space and it resumes automatically.
            </p>
          </div>
        )}

        {/* Live progress — honest counts, not a fake "creating…" spinner. */}
        <div className="mt-4 rounded-lg border border-border bg-background p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">Current</span>
            <span className="font-mono text-muted-foreground">
              target {pool.targetSize || "—"}
            </span>
          </div>
          <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-[var(--success)]" style={{ width: `${pctOf(s.available + s.assigned)}%` }} />
            <div className="h-full bg-teal" style={{ width: `${pctOf(s.creating)}%` }} />
            <div className="h-full bg-[var(--danger)]" style={{ width: `${pctOf(s.error)}%` }} />
          </div>
          <div className="mt-2 grid grid-cols-4 gap-1 text-center text-[11px]">
            <div>
              <div className="font-semibold text-foreground">{s.available}</div>
              <div className="text-muted-foreground">Ready</div>
            </div>
            <div>
              <div className="font-semibold text-foreground">{s.assigned}</div>
              <div className="text-muted-foreground">In use</div>
            </div>
            <div>
              <div className="font-semibold text-teal">{s.creating}</div>
              <div className="text-muted-foreground">Creating</div>
            </div>
            <div>
              <div className={`font-semibold ${s.error > 0 ? "text-[var(--danger)]" : "text-foreground"}`}>
                {s.error}
              </div>
              <div className="text-muted-foreground">Failed</div>
            </div>
          </div>
        </div>

        {/* WHY it is / isn't cloning, as of this pool read. Same computation the
            reconciler runs, so this is the real reason — not a guess. Shown BEFORE the
            input because after a scale it's the first thing you want to check. */}
        {pool.provision && (
          <div
            className={`mt-3 rounded-lg border p-2.5 ${
              provisionNeedsAttention(pool.provision.reason)
                ? "border-[var(--warn)]/30 bg-[var(--warn-soft)]"
                : "border-border bg-background"
            }`}
          >
            <div className="flex items-center gap-1.5">
              {provisionNeedsAttention(pool.provision.reason) ? (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--warn)]" />
              ) : (
                <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span
                className={`text-xs font-medium ${
                  provisionNeedsAttention(pool.provision.reason)
                    ? "text-[var(--warn)]"
                    : "text-foreground"
                }`}
              >
                {provisionLabel(pool.provision.reason)}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {pool.provision.message}
            </p>
          </div>
        )}

        <div className="mt-4" data-tour="scale-target">
          <label className={labelCls}>Target desktop count</label>
          <NumberField
            min={0}
            max={VDI_POOL_LIMITS.targetSizeMax}
            className={inputCls}
            value={target}
            onChange={setTarget}
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
The target is the pool&apos;s ONLY size — it provisions up to this many
            desktops and no further. 0 = provision nothing. Scaling down stops new
            creation; it does not delete existing desktops.
          </p>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="break-all text-xs text-red-600 dark:text-red-400">{error}</p>
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted"
            onClick={close}
          >
            Cancel
          </button>
          <button
            className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal/90 disabled:opacity-50"
            data-tour="scale-save"
            disabled={scale.isPending}
            onClick={handleSubmit}
          >
            {scale.isPending ? "Saving…" : "Set target"}
          </button>
        </div>
      </div>
    </div>
  );
}
