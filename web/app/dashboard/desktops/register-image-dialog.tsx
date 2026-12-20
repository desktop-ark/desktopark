"use client";

import { useState } from "react";
import {
  useRegisterGoldenImage,
  type RegisterImageInput,
} from "@/lib/hooks/use-vdi-pools";

/**
 * Register a Hyper-V golden image — points the control plane at an ALREADY
 * prepared, generalized .vhdx sitting on a host. Pure DB row (no PowerShell):
 * pools then clone differencing disks off it. Wired to POST /api/golden-images
 * (admin-only, server-validated). The disk must be a FLAT .vhdx, never a
 * checkpoint (.avhdx).
 */
export function RegisterImageDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const register = useRegisterGoldenImage();

  const [form, setForm] = useState<RegisterImageInput>({
    name: "",
    description: "",
    osType: "Windows 11",
    baseVhdxPath: "",
    sourceVmName: "",
    cpu: 2,
    memoryMb: 4096,
    generation: 2,
    fslogixBaked: false,
    agentBaked: false,
  });
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const set = <K extends keyof RegisterImageInput>(key: K, value: RegisterImageInput[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const close = () => {
    setError(null);
    onOpenChange(false);
  };

  const handleSubmit = () => {
    setError(null);
    if (!form.name.trim()) return setError("Image name is required");
    if (!form.osType.trim()) return setError("OS type is required");
    const path = form.baseVhdxPath.trim();
    if (!path) return setError("VHDX path is required");
    if (/^\\\\|^\/\//.test(path)) return setError("Must be a local path, not a UNC/network path");
    if (!/^[A-Za-z]:\\/.test(path)) return setError("Must be a local drive path, e.g. C:\\Images\\golden.vhdx");
    if (path.toLowerCase().endsWith(".avhdx"))
      return setError("Must be a flat .vhdx, not a checkpoint (.avhdx)");
    if (!/\.vhdx?$/i.test(path)) return setError("Path must point to a .vhdx file");

    register.mutate(
      { ...form, name: form.name.trim(), baseVhdxPath: path },
      {
        onSuccess: close,
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to register image"),
      }
    );
  };

  const inputCls =
    "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";
  const labelCls = "text-xs font-medium text-muted-foreground";

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[88vh] overflow-y-auto">
        <h3 className="text-lg font-semibold text-card-foreground">Register golden image</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Point at an already-prepared, generalized .vhdx on the host. No VM is
          touched — pools clone differencing disks off this parent.
        </p>

        <div className="mt-4 space-y-3">
          <div>
            <label className={labelCls}>Image name</label>
            <input
              autoFocus
              className={inputCls}
              placeholder="Win11 Standard Desktop"
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              maxLength={255}
            />
          </div>

          <div>
            <label className={labelCls}>Description (optional)</label>
            <input
              className={inputCls}
              placeholder="Generalized Win11 + Office, FSLogix baked"
              value={form.description}
              onChange={(e) => set("description", e.target.value)}
              maxLength={500}
            />
          </div>

          <div>
            <label className={labelCls}>Golden VHDX path (local, on host)</label>
            <input
              className={inputCls}
              placeholder="C:\\Images\\WIN11-MASTER.vhdx"
              value={form.baseVhdxPath}
              onChange={(e) => set("baseVhdxPath", e.target.value)}
              spellCheck={false}
              autoCapitalize="off"
              maxLength={1024}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Flat .vhdx only — never a checkpoint (.avhdx). Local drive or CSV
              path, e.g. C:\\ClusterStorage\\...
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>OS type</label>
              <input
                className={inputCls}
                placeholder="Windows 11"
                value={form.osType}
                onChange={(e) => set("osType", e.target.value)}
                maxLength={50}
              />
            </div>
            <div>
              <label className={labelCls}>Generation</label>
              <select
                className={inputCls}
                value={form.generation}
                onChange={(e) => set("generation", Number(e.target.value))}
              >
                <option value={2}>Gen 2 (UEFI)</option>
                <option value={1}>Gen 1 (BIOS)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Default vCPU</label>
              <input
                type="number"
                min={1}
                max={32}
                className={inputCls}
                value={form.cpu}
                onChange={(e) => set("cpu", Number(e.target.value))}
              />
            </div>
            <div>
              <label className={labelCls}>Default memory (MB)</label>
              <input
                type="number"
                min={512}
                step={512}
                className={inputCls}
                value={form.memoryMb}
                onChange={(e) => set("memoryMb", Number(e.target.value))}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>VHD size (GB, optional)</label>
              <input
                type="number"
                min={1}
                max={4096}
                className={inputCls}
                placeholder="auto"
                value={form.vhdSizeGb ?? ""}
                onChange={(e) =>
                  set("vhdSizeGb", e.target.value === "" ? undefined : Number(e.target.value))
                }
              />
            </div>
            <div>
              <label className={labelCls}>Source VM name (optional)</label>
              <input
                className={inputCls}
                placeholder="WIN11-MASTER"
                value={form.sourceVmName ?? ""}
                onChange={(e) => set("sourceVmName", e.target.value)}
                maxLength={255}
              />
            </div>
          </div>

          <div className="flex items-center gap-5 pt-1">
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={form.fslogixBaked}
                onChange={(e) => set("fslogixBaked", e.target.checked)}
              />
              FSLogix baked in
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={form.agentBaked}
                onChange={(e) => set("agentBaked", e.target.checked)}
              />
              Agent baked in
            </label>
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="text-xs text-red-600 dark:text-red-400 break-all">{error}</p>
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
            onClick={close}
          >
            Cancel
          </button>
          <button
            className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
            disabled={register.isPending}
            onClick={handleSubmit}
          >
            {register.isPending ? "Registering…" : "Register image"}
          </button>
        </div>
      </div>
    </div>
  );
}
