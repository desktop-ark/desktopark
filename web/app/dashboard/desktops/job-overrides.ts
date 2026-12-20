import type { ClusterVm } from "@/lib/hooks/use-cluster";
import type { VdiJob } from "@/lib/hooks/use-jobs";

// Optimistic overlay of FINISHED jobs onto the cluster snapshot — display only.
//
// The snapshot (agent's last report) lags a job result by up to one check-in, so Activity
// says "succeeded" while the list still shows the old picture. For each VM name we take
// its LATEST succeeded create/delete job; if that job finished AFTER the snapshot the row
// came from, the job wins:
//   - delete → hide the VM
//   - create → add a placeholder row until the snapshot names it
// The moment a snapshot NEWER than the job arrives, the overlay stops applying and the
// snapshot is the source of truth again (a failed/vanished VM shows as reality says).
// TEMPORARY until the server writes job results into the snapshot itself.

const CREATE = new Set(["create_desktop"]);
const DELETE = new Set(["delete_desktop", "delete_vm"]);

function ms(iso: string | null | undefined): number {
  const t = iso ? new Date(iso).getTime() : NaN;
  return Number.isFinite(t) ? t : 0;
}

export interface PendingCreate {
  name: string;
  finishedAt: string;
}

export function overlayFinishedJobs(
  clusterVms: ClusterVm[],
  jobs: VdiJob[]
): { vms: ClusterVm[]; pendingCreates: PendingCreate[] } {
  // Latest succeeded create/delete per target name.
  const latest = new Map<string, VdiJob>();
  for (const j of jobs) {
    if (j.state !== "succeeded" || !j.target || !j.finishedAt) continue;
    if (!CREATE.has(j.jobType) && !DELETE.has(j.jobType)) continue;
    const prev = latest.get(j.target);
    if (!prev || ms(j.finishedAt) > ms(prev.finishedAt)) latest.set(j.target, j);
  }
  if (latest.size === 0) return { vms: clusterVms, pendingCreates: [] };

  const vms = clusterVms.filter((vm) => {
    const j = latest.get(vm.name);
    // Hide only if the delete finished after THIS row's snapshot was taken.
    return !(j && DELETE.has(j.jobType) && ms(j.finishedAt) > ms(vm.updatedAt));
  });

  // Newest snapshot we hold — a create finished after it hasn't been reported yet.
  const snapshotAt = clusterVms.reduce((m, vm) => Math.max(m, ms(vm.updatedAt)), 0);
  const listed = new Set(clusterVms.map((vm) => vm.name));
  const pendingCreates: PendingCreate[] = [];
  for (const [name, j] of latest) {
    if (CREATE.has(j.jobType) && !listed.has(name) && ms(j.finishedAt) > snapshotAt) {
      pendingCreates.push({ name, finishedAt: j.finishedAt as string });
    }
  }
  return { vms, pendingCreates };
}
