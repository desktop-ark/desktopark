"use client";

import { useState } from "react";
import { Network, ChevronRight, CheckCircle2, CircleDashed } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDiscoveredClusters } from "@/lib/hooks/use-vdi-pools";

// ============================================================================
// Domain clusters — every failover cluster discovered in the AD domain
// (Get-Cluster -Domain via the agent check-in), each badged "Managed" (an
// agent has checked in) or "Not onboarded". Read-only onboarding aid so an
// operator can see clusters that exist but have no agent yet. Folded by
// default; the collapsed header still surfaces the not-onboarded count.
// ============================================================================

export function DomainClusters({ enabled = true }: { enabled?: boolean }) {
  const { data: clusters } = useDiscoveredClusters(enabled);
  const [open, setOpen] = useState(false);

  // Nothing discovered yet (no agent has run a domain scan) → render nothing.
  if (!clusters || clusters.length === 0) return null;

  const unmanaged = clusters.filter((c) => !c.managed).length;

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
        <h2 className="text-sm font-semibold text-foreground">Domain clusters</h2>
        {!open && (
          <span className="text-xs text-muted-foreground">
            {clusters.length} discovered
          </span>
        )}
        {!open && unmanaged > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warn)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--warn)]">
            {unmanaged} not onboarded
          </span>
        )}
      </button>

      {open && (
        <div className="grid max-h-[420px] gap-3 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
          {clusters.map((c) => (
            <div
              key={c.clusterName}
              className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card p-4"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--primary-soft)] text-teal">
                  <Network className="h-4 w-4" />
                </span>
                <span
                  className="truncate font-semibold text-card-foreground"
                  title={c.clusterName}
                >
                  {c.clusterName}
                </span>
              </div>
              {c.managed ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--success)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--success)]">
                  <CheckCircle2 className="h-3 w-3" /> Managed
                </span>
              ) : (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--warn)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--warn)]">
                  <CircleDashed className="h-3 w-3" /> Not onboarded
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
