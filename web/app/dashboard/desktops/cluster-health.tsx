"use client";

import { useMemo, useState } from "react";
import { Server, Boxes, HardDrive, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { StatusBadge } from "../components/status-badge";
import type { ClusterNode, ClusterVolume, ClusterVm } from "@/lib/hooks/use-cluster";

// ============================================================================
// Cluster health strip — node CPU/mem/disk + storage volumes, folded into the
// Desktops tab (was its own Cluster tab). Read-only; derives entirely from the
// SAME agent snapshot that drives the desktop list, so the two can never disagree.
// ============================================================================

/** Thin labelled utilisation bar for a node's CPU / memory / disk. */
function MetricBar({ label, pct, detail }: { label: string; pct: number; detail: string }) {
  const clamped = Math.min(100, Math.max(0, pct));
  const color =
    clamped > 90 ? "bg-[var(--danger)]" : clamped > 75 ? "bg-[var(--warn)]" : "bg-teal";
  return (
    <div>
      <div className="flex items-center justify-between text-[10px] text-muted-foreground">
        <span>{label}</span>
        <span className="tabular-nums">{detail}</span>
      </div>
      <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all duration-500", color)}
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}

export function ClusterHealth({
  nodes,
  volumes,
  vms,
}: {
  nodes: ClusterNode[];
  volumes: ClusterVolume[];
  vms: ClusterVm[];
}) {
  // Per-node VM counts — derived from the same VM inventory. This used to also split them
  // managed-vs-unmanaged; that distinction is gone (a VM is a VM to a node's CPU and RAM,
  // and whether we happen to hold a desktop row for it says nothing about node load).
  const perNode = useMemo(() => {
    const map = new Map<string, number>();
    for (const v of vms) {
      const key = v.node || "unknown";
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [vms]);

  // SHARED cluster storage gets the cards — the agent tags per-node local storage as
  // "<id>@<node>" (e.g. "local@PVE01", "local-lvm@PVE02"), which is node scratch, never
  // where VDI clones land.
  //
  // The node-local ones are listed below rather than DROPPED, which is what they used to be.
  // Hiding them made a real incident unreadable: the provisioning gate paused every pool on
  // "least-free volume is 0 GB" while this card showed three healthy storages at 10–69% free,
  // because the 0 GB volume was one of the six the page silently discarded. A number the
  // server acts on must be visible on the page that explains the server's decision.
  const { sharedVolumes, localVolumes } = useMemo(() => {
    const shared: ClusterVolume[] = [];
    const local: ClusterVolume[] = [];
    for (const v of volumes) (v.name.includes("@") ? local : shared).push(v);
    // Least free first — the one that would trip a floor is the one worth reading.
    local.sort((a, b) => a.freeGB - b.freeGB);
    return { sharedVolumes: shared, localVolumes: local };
  }, [volumes]);

  // Folded by default — this is reference info, not the main task on the page.
  const [open, setOpen] = useState(false);

  // Compact at-a-glance summary shown next to the header while collapsed, so the
  // fold still surfaces trouble (a down node / a nearly-full volume) without a click.
  const summary = useMemo(() => {
    const downNodes = nodes.filter(
      (n) => (n.state || "").toLowerCase() !== "up"
    ).length;
    const lowVolumes = sharedVolumes.filter((v) => v.pctFree < 25).length;
    return { downNodes, lowVolumes };
  }, [nodes, sharedVolumes]);

  if (nodes.length === 0 && volumes.length === 0) return null;

  const hasAlert = summary.downNodes > 0 || summary.lowVolumes > 0;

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
        <h2 className="text-sm font-semibold text-foreground">Cluster health</h2>
        {!open && (
          <span className="text-xs text-muted-foreground">
            {nodes.length} {nodes.length === 1 ? "node" : "nodes"} · {sharedVolumes.length}{" "}
            {sharedVolumes.length === 1 ? "volume" : "volumes"}
          </span>
        )}
        {!open && hasAlert && (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warn)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--warn)]">
            {summary.downNodes > 0 && `${summary.downNodes} down`}
            {summary.downNodes > 0 && summary.lowVolumes > 0 && " · "}
            {summary.lowVolumes > 0 && `${summary.lowVolumes} low storage`}
          </span>
        )}
      </button>

      {!open ? null : (
        <>
      {/* Nodes — CPU / memory / disk + managed-vs-unmanaged mix */}
      {nodes.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {nodes.map((n) => {
            const vmCount = perNode.get(n.name) ?? 0;
            const memUsedPct =
              n.totalMemMB && n.freeMemMB !== null
                ? ((n.totalMemMB - n.freeMemMB) / n.totalMemMB) * 100
                : null;
            const memUsedGB =
              n.totalMemMB && n.freeMemMB !== null
                ? Math.round((n.totalMemMB - n.freeMemMB) / 1024)
                : null;
            const memTotalGB = n.totalMemMB ? Math.round(n.totalMemMB / 1024) : null;
            const diskUsedPct =
              n.totalDiskGB && n.freeDiskGB !== null
                ? ((n.totalDiskGB - n.freeDiskGB) / n.totalDiskGB) * 100
                : null;
            const hasHealth =
              n.cpuPercent !== null || memUsedPct !== null || diskUsedPct !== null;
            return (
              <div
                key={n.name}
                className="group rounded-xl border border-border bg-card p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-teal/40 hover:shadow-[var(--shadow-md)]"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--primary-soft)] text-teal transition-colors group-hover:bg-teal group-hover:text-white">
                      <Server className="h-4 w-4" />
                    </span>
                    <span className="font-semibold text-card-foreground">{n.name}</span>
                  </div>
                  <StatusBadge status={n.state} />
                </div>
                <div className="mt-3 flex items-center gap-4 text-sm">
                  <div className="flex items-center gap-1.5">
                    <Boxes className="h-4 w-4 text-muted-foreground" />
                    <span className="font-medium">{vmCount}</span>
                    <span className="text-muted-foreground">
                      VM{vmCount === 1 ? "" : "s"}
                    </span>
                  </div>
                </div>
                {hasHealth && (
                  <div className="mt-3 space-y-1.5">
                    {n.cpuPercent !== null && (
                      <MetricBar label="CPU" pct={n.cpuPercent} detail={`${n.cpuPercent.toFixed(0)}%`} />
                    )}
                    {memUsedPct !== null && (
                      <MetricBar
                        label="Memory"
                        pct={memUsedPct}
                        detail={`${memUsedGB} / ${memTotalGB} GB`}
                      />
                    )}
                    {diskUsedPct !== null && (
                      <MetricBar
                        label="Disk (C:)"
                        pct={diskUsedPct}
                        detail={`${n.freeDiskGB} GB free`}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Storage — a volume near 0% free is what pauses VMs (PausedCritical), so the
          bar goes amber then red as it fills: an at-a-glance early warning. */}
      {sharedVolumes.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Storage
          </h3>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {sharedVolumes.map((v) => {
              const usedPct = Math.min(100, Math.max(0, 100 - v.pctFree));
              const tone = v.pctFree < 10 ? "danger" : v.pctFree < 25 ? "warn" : "ok";
              const barColor =
                tone === "danger"
                  ? "bg-[var(--danger)]"
                  : tone === "warn"
                    ? "bg-[var(--warn)]"
                    : "bg-[var(--success)]";
              const pctColor =
                tone === "danger"
                  ? "text-[var(--danger)]"
                  : tone === "warn"
                    ? "text-[var(--warn)]"
                    : "text-muted-foreground";
              return (
                <div key={`${v.name}::${v.path}`} className="rounded-xl border border-border bg-card p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--primary-soft)] text-teal">
                        <HardDrive className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="font-semibold text-card-foreground">{v.name}</div>
                        <div className="truncate text-xs text-muted-foreground" title={v.path}>
                          {v.path}
                        </div>
                      </div>
                    </div>
                    <span className={cn("shrink-0 text-sm font-medium tabular-nums", pctColor)}>
                      {v.pctFree.toFixed(0)}% free
                    </span>
                  </div>
                  <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn("h-full rounded-full transition-all duration-500", barColor)}
                      style={{ width: `${usedPct}%` }}
                    />
                  </div>
                  <div className="mt-1.5 text-xs tabular-nums text-muted-foreground">
                    {round1(v.freeGB).toLocaleString()} GB free of{" "}
                    {round1(v.sizeGB).toLocaleString()} GB
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Node-local storage — not a clone target, so it gets a compact row rather than a card.
          Shown because the provisioning floor reads EVERY volume in the snapshot: a 0 GB entry
          here (an inactive/unmounted storage reports size 0) is exactly what an admin needs to
          see when a pool says "paused, low storage" and the cards above all look healthy. */}
      {localVolumes.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Node-local <span className="font-normal normal-case">(not used for desktops)</span>
          </h3>
          <div className="max-h-48 overflow-y-auto rounded-xl border border-border bg-card">
            {localVolumes.map((v) => (
              <div
                key={`${v.name}::${v.path}`}
                className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-2 text-xs last:border-b-0"
              >
                <span className="min-w-0 truncate text-card-foreground" title={v.path}>
                  {v.name}
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {v.sizeGB > 0 ? (
                    <>
                      {round1(v.freeGB).toLocaleString()} GB free of{" "}
                      {round1(v.sizeGB).toLocaleString()} GB
                    </>
                  ) : (
                    // size 0 = the storage reported nothing (disabled / not mounted on that
                    // node). Saying "0 GB free" here would read as full, which is the exact
                    // confusion the pause message caused.
                    <span className="text-[var(--warn)]">not reporting (inactive?)</span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
        </>
      )}
    </section>
  );
}

/** Provider snapshots carry raw floats (69.09923…); one decimal is all a card needs. */
function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
