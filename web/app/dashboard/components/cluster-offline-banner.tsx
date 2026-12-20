"use client";

import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";
import { useClusters } from "@/lib/hooks/use-clusters";
import { VDI_CLUSTER_OFFLINE_MINUTES } from "@/lib/vdi-broker-limits";
import { AlertBanner } from "@/app/components/ui/alert-banner";

// Workspace-level "agent offline" banner. A cluster whose last_seen_at is older than
// VDI_CLUSTER_OFFLINE_MINUTES has a down/unreachable agent — so the user knows WHY a
// click "does nothing" (the job queues; stale ones are dead-lettered by expireStaleJobs),
// instead of rage-clicking into the void.
const OFFLINE_MS = VDI_CLUSTER_OFFLINE_MINUTES * 60 * 1000;

export function ClusterOfflineBanner() {
  const { data: clusters } = useClusters();

  // Local clock tick (NOT a network poll — per the no-poll policy): re-evaluate
  // now - lastSeenAt every 30s so a cluster that goes silent WHILE the page is open
  // still trips the banner from the single mount fetch. Recovery clears on the next
  // natural refetch (navigation / query invalidation).
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  if (!clusters || clusters.length === 0) return null;
  const offline = clusters.filter((c) => now - new Date(c.lastSeenAt).getTime() > OFFLINE_MS);
  if (offline.length === 0) return null;

  const allDown = offline.length === clusters.length;
  const names = offline.map((c) => c.clusterName).join(", ");
  const title = allDown ? "Your desktop agent is offline" : `Agent offline: ${names}`;

  return (
    <div className="mb-4">
      <AlertBanner
        variant="warning"
        icon={WifiOff}
        title={title}
        message="Power, create, and delete actions will queue and run when the agent reconnects. Commands left waiting too long are automatically discarded."
      />
    </div>
  );
}
