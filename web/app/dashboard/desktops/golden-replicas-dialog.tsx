"use client";

import { useState } from "react";
import { Plus, Trash2, Server } from "lucide-react";
import {
  useClusters,
  useGoldenReplicas,
  useRegisterGoldenReplica,
  useRemoveGoldenReplica,
} from "@/lib/hooks/use-vdi-pools";

/**
 * Manage a golden image's PER-CLUSTER replicas. CSV storage is cluster-local, so a
 * golden must have a copy on each cluster whose pools clone from it; these rows map
 * the image to its per-cluster VHDX path (the clone spec resolves the path by the
 * pool's cluster_id). The HOME cluster works off the base image path with no replica —
 * you only register replicas for the OTHER clusters. Copying the bytes is an ops step;
 * this records where the (already-copied) disk lives and marks it ready.
 */
export function GoldenReplicasDialog({
  open,
  onOpenChange,
  image,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  image: { id: string; name: string } | null;
}) {
  const imageId = open && image ? image.id : null;
  const { data: replicas, isLoading } = useGoldenReplicas(imageId);
  const { data: clusters } = useClusters(!!imageId);
  const register = useRegisterGoldenReplica();
  const remove = useRemoveGoldenReplica();

  const [clusterId, setClusterId] = useState("");
  const [path, setPath] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  if (!open || !image) return null;

  const close = () => {
    setClusterId("");
    setPath("");
    setSource("");
    setError(null);
    setConfirmId(null);
    onOpenChange(false);
  };

  const handleRegister = () => {
    setError(null);
    if (!clusterId) {
      setError("Pick a cluster.");
      return;
    }
    if (!path.trim()) {
      setError("Enter the target VHDX path on that cluster's storage.");
      return;
    }
    // A source ⇒ automate the copy (status becomes 'replicating' → agent copies → 'ready').
    // No source ⇒ register a path you copied yourself (status 'ready').
    const src = source.trim();
    register.mutate(
      {
        imageId: image.id,
        input: { clusterId, baseVhdxPath: path.trim(), ...(src ? { sourcePath: src } : {}) },
      },
      {
        onSuccess: () => {
          setClusterId("");
          setPath("");
          setSource("");
        },
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to register replica"),
      }
    );
  };

  const handleRemove = (replicaId: string) => {
    setError(null);
    remove.mutate(
      { imageId: image.id, replicaId },
      {
        onSuccess: () => setConfirmId(null),
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to remove replica"),
      }
    );
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-2xl rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[85vh] overflow-y-auto">
        <div>
          <h3 className="text-lg font-semibold text-card-foreground">
            Cluster replicas — {image.name}
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Each cluster needs its own copy of this VHDX on its storage. The home cluster
            uses the base image path automatically — register a replica for every other
            cluster.
          </p>
        </div>

        {/* Existing replicas */}
        <div className="mt-4 max-h-[40vh] overflow-y-auto rounded-lg border border-border">
          {isLoading ? (
            <p className="p-4 text-sm text-muted-foreground">Loading replicas…</p>
          ) : !replicas || replicas.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No replicas yet. Add one below for each non-home cluster.
            </p>
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Cluster</th>
                  <th className="px-3 py-2 font-medium">Path</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {replicas.map((r) => (
                  <tr key={r.id} className="border-t border-border align-top">
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <Server className="h-3.5 w-3.5 text-muted-foreground" />
                        {r.clusterId}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="max-w-[240px] truncate font-mono text-xs text-muted-foreground">
                        {r.baseVhdxPath}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={
                          "rounded-full px-2 py-0.5 text-xs " +
                          (r.status === "ready"
                            ? "bg-teal/10 text-teal"
                            : r.status === "error"
                              ? "bg-red-500/10 text-red-600 dark:text-red-400"
                              : "bg-muted text-muted-foreground")
                        }
                      >
                        {r.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right">
                      {confirmId === r.id ? (
                        <span className="inline-flex items-center gap-2">
                          <button
                            className="text-xs font-medium text-red-600 hover:underline disabled:opacity-50"
                            disabled={remove.isPending}
                            onClick={() => handleRemove(r.id)}
                          >
                            {remove.isPending ? "Removing…" : "Confirm"}
                          </button>
                          <button
                            className="text-xs text-muted-foreground hover:underline"
                            onClick={() => setConfirmId(null)}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-red-600"
                          title="Remove replica"
                          onClick={() => {
                            setError(null);
                            setConfirmId(r.id);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Add form */}
        <div className="mt-4 rounded-lg border border-border p-3">
          <p className="text-xs font-medium text-muted-foreground">Add a replica</p>
          <div className="mt-2 flex flex-col gap-2">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <select
                className="rounded-lg border border-border bg-background px-3 py-2 text-sm sm:w-48"
                value={clusterId}
                onChange={(e) => setClusterId(e.target.value)}
              >
                <option value="">Select cluster…</option>
                {(clusters ?? []).map((c) => (
                  <option key={c.clusterId} value={c.clusterId}>
                    {c.clusterName || c.clusterId}
                  </option>
                ))}
              </select>
              <input
                className="flex-1 rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs"
                placeholder="Target: C:\ClusterStorage\Volume1\golden\ARK-GOLDEN-RO.vhdx"
                value={path}
                onChange={(e) => setPath(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                className="flex-1 rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs"
                placeholder="Copy from (optional): \\library\golden$\ARK-GOLDEN-RO.vhdx"
                value={source}
                onChange={(e) => setSource(e.target.value)}
              />
              <button
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50 sm:w-48"
                onClick={handleRegister}
                disabled={register.isPending}
              >
                <Plus className="h-3.5 w-3.5" />
                {register.isPending ? "Saving…" : source.trim() ? "Copy + add" : "Add"}
              </button>
            </div>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Leave <span className="font-medium">Copy from</span> blank if you already put the
            VHDX on that cluster&apos;s storage (registers it ready). Fill it with a source the
            target cluster can reach (UNC/share) to have the agent copy it — the replica shows{" "}
            <span className="font-medium">replicating</span> until the copy finishes. Only
            registered clusters appear in the picker.
          </p>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="text-xs text-red-600 dark:text-red-400 break-all">{error}</p>
          </div>
        )}

        <div className="mt-6 flex items-center justify-end">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
            onClick={close}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
