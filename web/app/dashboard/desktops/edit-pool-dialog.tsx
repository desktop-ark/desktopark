"use client";

import { useState } from "react";
import {
  useUpdateVdiPool,
  type UpdatePoolInput,
  type VdiPool,
} from "@/lib/hooks/use-vdi-pools";
import { VDI_POOL_LIMITS } from "@/lib/validation";
import { NumberField } from "@/app/components/ui/number-field";

/**
 * Edit the MUTABLE policy of an existing VDI pool (sizing, naming, enabled). The
 * pool's target lives in Scale pool, not here. Assignment model + golden image are fixed after creation —
 * changing those means re-imaging, which the PUT route intentionally rejects.
 * Wired to PUT /api/pools/:id (server-validated + workspace-scoped).
 */
export function EditPoolDialog({
  pool,
  onOpenChange,
}: {
  pool: VdiPool | null;
  onOpenChange: (open: boolean) => void;
}) {
  const updatePool = useUpdateVdiPool();
  const [form, setForm] = useState<UpdatePoolInput | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Seed the form from the pool the first time it opens (and whenever it changes).
  const [seededId, setSeededId] = useState<string | null>(null);
  if (pool && seededId !== pool.id) {
    setSeededId(pool.id);
    setForm({
      name: pool.name,
      description: pool.description ?? "",
      minReady: pool.minReady,
      cpu: pool.vmSpec?.cpu ?? 2,
      memoryMb: pool.vmSpec?.memoryMb ?? 4096,
      enabled: pool.enabled,
      signInDomain: pool.signInDomain ?? "",
      connectMode: pool.connectMode ?? "auto",
    });
  }

  if (!pool || !form) return null;

  const set = <K extends keyof UpdatePoolInput>(key: K, value: UpdatePoolInput[K]) =>
    setForm((f) => (f ? { ...f, [key]: value } : f));

  const close = () => {
    setError(null);
    setSeededId(null);
    onOpenChange(false);
  };

  const handleSubmit = () => {
    setError(null);
    if (!form.name.trim()) return setError("Pool name is required");
    updatePool.mutate(
      { id: pool.id, input: form },
      {
        onSuccess: close,
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to update pool"),
      }
    );
  };

  const inputCls =
    "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";
  const labelCls = "text-xs font-medium text-muted-foreground";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[88vh] overflow-y-auto">
        <h3 className="text-lg font-semibold text-card-foreground">Edit pool</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Adjust policy for <span className="font-medium text-foreground">{pool.name}</span>.
          The reconciler applies changes on its next tick — assignment model and image are fixed.
        </p>

        <div className="mt-4 space-y-3">
          <div>
            <label className={labelCls}>Pool name</label>
            <input
              autoFocus
              className={inputCls}
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              maxLength={VDI_POOL_LIMITS.nameMaxLength}
            />
          </div>

          <div>
            <label className={labelCls}>Description (optional)</label>
            <input
              className={inputCls}
              value={form.description}
              onChange={(e) => set("description", e.target.value)}
              maxLength={VDI_POOL_LIMITS.descriptionMaxLength}
            />
          </div>

          {/* Sign-in domain. Users NEVER type this — it ships with every lease and the client
              applies it as DOMAIN\user. It lives here because it is a property of the pool's
              desktops, and because a wrong or missing value fails at NLA with no window and a
              useless error, which is a miserable thing to debug from the user's side. */}
          <div>
            <label className={labelCls}>Sign-in domain</label>
            <input
              className={inputCls}
              placeholder="e.g. CORP — leave blank for workgroup desktops"
              value={form.signInDomain}
              onChange={(e) => set("signInDomain", e.target.value)}
              maxLength={VDI_POOL_LIMITS.signInDomainMaxLength}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              The domain these desktops authenticate against, applied automatically at connect —
              users never type it. Leave blank only if the desktops are <em>not</em> domain-joined;
              blank signs in against the local machine and an AD account will be rejected.
            </p>
          </div>

          {/* Session routing. relay-only is a routing POLICY, not a security boundary —
              a LAN user can still reach 3389 directly unless the network blocks it, so
              real enforcement is a firewall rule, not this dropdown. */}
          <div>
            <label className={labelCls}>Session routing</label>
            <select
              className={inputCls}
              value={form.connectMode}
              onChange={(e) =>
                set("connectMode", e.target.value as UpdatePoolInput["connectMode"])
              }
            >
              <option value="auto">Auto — direct on LAN when verified, else relay</option>
              <option value="relay-only">Relay only — always tunnel via the relay</option>
              <option value="direct-only">Direct only — LAN dial, no relay fallback</option>
            </select>
            <p className="mt-1 text-xs text-muted-foreground">
              Auto probes the desktop&apos;s address at connect and dials direct only when the
              machine proves its identity; anything else falls back to the relay. Relay-only is
              a routing preference, not enforcement — blocking direct RDP needs a network rule.
              Browser sessions always use the relay.
            </p>
          </div>

          {/* REMOVED 2026-07-28: "Naming pattern" — VM names are system generated. */}

          {/* REMOVED 2026-07-28: "Ready buffer (min)" and "Max size" — see
              create-pool-dialog. Size is target_size, and it is edited in Scale pool.
              min_ready is still sent back unchanged so nothing is lost if the
              warm-buffer idea ever returns. */}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>vCPU per desktop</label>
              <NumberField
                min={VDI_POOL_LIMITS.cpuMin}
                max={VDI_POOL_LIMITS.cpuMax}
                className={inputCls}
                value={form.cpu}
                onChange={(v) => set("cpu", v)}
              />
            </div>
            <div>
              <label className={labelCls}>Memory (MB)</label>
              <NumberField
                min={VDI_POOL_LIMITS.memoryMbMin}
                max={VDI_POOL_LIMITS.memoryMbMax}
                step={512}
                className={inputCls}
                value={form.memoryMb}
                onChange={(v) => set("memoryMb", v)}
              />
            </div>
          </div>

          <label className="flex items-center gap-2 pt-1">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-input accent-teal"
              checked={form.enabled}
              onChange={(e) => set("enabled", e.target.checked)}
            />
            <span className="text-sm text-foreground">Pool enabled</span>
            <span className="text-xs text-muted-foreground">
              (disabled pools stop provisioning new desktops)
            </span>
          </label>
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
            disabled={updatePool.isPending}
            onClick={handleSubmit}
          >
            {updatePool.isPending ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </div>
  );
}
