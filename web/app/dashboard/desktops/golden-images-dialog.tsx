"use client";

import { useState } from "react";
import { Plus, Trash2, Server } from "lucide-react";
import {
  useGoldenImages,
  useDeleteGoldenImage,
} from "@/lib/hooks/use-vdi-pools";
import { GoldenReplicasDialog } from "./golden-replicas-dialog";

/**
 * Read view over registered Hyper-V golden images (GET /api/golden-images) with
 * soft-delete. The "Register" button hands off to the register dialog (rendered
 * by the parent at a higher z-index, so it stacks on top of this one).
 */
export function GoldenImagesDialog({
  open,
  onOpenChange,
  onRegister,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRegister: () => void;
}) {
  const { data: images, isLoading } = useGoldenImages(open);
  const del = useDeleteGoldenImage();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [replicaImage, setReplicaImage] = useState<{ id: string; name: string } | null>(null);

  if (!open) return null;

  const close = () => {
    setConfirmId(null);
    setRowError(null);
    onOpenChange(false);
  };

  const handleDelete = (id: string) => {
    setRowError(null);
    del.mutate(id, {
      onSuccess: () => setConfirmId(null),
      onError: (e: unknown) =>
        setRowError(e instanceof Error ? e.message : "Failed to delete image"),
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-2xl rounded-xl border border-border bg-card p-6 shadow-lg mx-4">
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-lg font-semibold text-card-foreground">Golden images</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Registered parent VHDXs that pools clone from.
            </p>
          </div>
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
            onClick={onRegister}
          >
            <Plus className="h-3.5 w-3.5" />
            Register
          </button>
        </div>

        <div className="mt-4 max-h-[60vh] overflow-y-auto rounded-lg border border-border">
          {isLoading ? (
            <p className="p-4 text-sm text-muted-foreground">Loading images…</p>
          ) : !images || images.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No golden images registered yet. Click <span className="font-medium">Register</span> to add one.
            </p>
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Name</th>
                  <th className="px-3 py-2 font-medium">OS</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Ver</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {images.map((img) => (
                  <tr key={img.id} className="border-t border-border align-top">
                    <td className="px-3 py-2">
                      <div className="font-medium text-foreground">{img.name}</div>
                      {img.baseVhdxPath && (
                        <div className="max-w-[280px] truncate font-mono text-xs text-muted-foreground">
                          {img.baseVhdxPath}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{img.osType ?? "—"}</td>
                    <td className="px-3 py-2">
                      <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                        {img.prepStatus ?? "—"}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">v{img.version}</td>
                    <td className="px-3 py-2 text-right">
                      {confirmId === img.id ? (
                        <span className="inline-flex items-center gap-2">
                          <button
                            className="text-xs font-medium text-red-600 hover:underline disabled:opacity-50"
                            disabled={del.isPending}
                            onClick={() => handleDelete(img.id)}
                          >
                            {del.isPending ? "Deleting…" : "Confirm"}
                          </button>
                          <button
                            className="text-xs text-muted-foreground hover:underline"
                            onClick={() => setConfirmId(null)}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-2">
                          <button
                            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-teal"
                            title="Per-cluster replicas"
                            onClick={() => {
                              setRowError(null);
                              setReplicaImage({ id: img.id, name: img.name });
                            }}
                          >
                            <Server className="h-3.5 w-3.5" />
                          </button>
                          <button
                            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-red-600"
                            title="Delete image"
                            onClick={() => {
                              setRowError(null);
                              setConfirmId(img.id);
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {rowError && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="text-xs text-red-600 dark:text-red-400 break-all">{rowError}</p>
          </div>
        )}

        <div className="mt-6 flex items-center justify-end">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
            onClick={close}
          >
            Close
          </button>
        </div>
      </div>

      <GoldenReplicasDialog
        open={!!replicaImage}
        onOpenChange={(o) => !o && setReplicaImage(null)}
        image={replicaImage}
      />
    </div>
  );
}
