"use client";

import { useState } from "react";
import {
  useGoldenImages,
  useClusters,
  useCreateVdiPool,
  type CreatePoolInput,
} from "@/lib/hooks/use-vdi-pools";
import { NumberField } from "@/app/components/ui/number-field";
import { useCapabilities } from "@/lib/hooks/use-desktops";
import { validateMorpheusConfig } from "@/lib/validation";
import { MORPHEUS_POOL_LIMITS } from "@/lib/morpheus-limits";

/** Morpheus form state. Numeric ids start at 0 (= not entered yet); the optional
 *  storage type uses 0 for "Morpheus default" and is sent as null. */
interface MorpheusForm {
  zoneId: number;
  siteId: number;
  layoutId: number;
  planId: number;
  imageId: number;
  networkId: string;
  datastoreId: number;
  storageTypeId: number;
  rootVolumeGb: number;
  resourcePoolId: string;
  uefi: boolean;
  secureBoot: boolean;
  tpm: boolean;
}

/**
 * Create a VDI pool (Hyper-V golden image, Proxmox template, or Morpheus provision
 * context) — a pure DB policy row (no PowerShell). A new pool has a target of 0, so it
 * provisions NOTHING until an admin scales it (Scale pool).
 * Wired to POST /api/pools (server-validated).
 */
export function CreatePoolDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: images, isLoading: imagesLoading } = useGoldenImages(open);
  const { data: clusters } = useClusters(open);
  const { data: capabilities } = useCapabilities();
  const createPool = useCreateVdiPool();
  // Morpheus workspaces provision from a Morpheus provision context instead of a golden
  // image / Proxmox template. Server re-validates (validatePoolInput) regardless.
  const isMorpheus = capabilities?.providerType === "morpheus";

  // Visible defaults (not server-side defaults): UEFI + Secure Boot on, TPM off, 100 GB.
  const [mcfg, setMcfg] = useState<MorpheusForm>({
    zoneId: 0,
    siteId: 0,
    layoutId: 0,
    planId: 0,
    imageId: 0,
    networkId: "",
    datastoreId: 0,
    storageTypeId: 0,
    rootVolumeGb: 100,
    resourcePoolId: "",
    uefi: true,
    secureBoot: true,
    tpm: false,
  });
  const setM = <K extends keyof MorpheusForm>(key: K, value: MorpheusForm[K]) =>
    setMcfg((m) => ({ ...m, [key]: value }));

  const [form, setForm] = useState<CreatePoolInput>({
    name: "",
    description: "",
    assignmentModel: "pooled",
    goldenImageId: "",
    minReady: 1,
    vlanId: 0,
    clusterId: null,
    cpu: 2,
    memoryMb: 4096,
    proxmoxTemplateVmid: 0,
    proxmoxNode: "",
    proxmoxFull: true,
  });
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const set = <K extends keyof CreatePoolInput>(key: K, value: CreatePoolInput[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const close = () => {
    setError(null);
    onOpenChange(false);
  };

  const handleSubmit = () => {
    setError(null);
    if (!form.name.trim()) return setError("Pool name is required");

    // Morpheus: same centralized validator the server runs; the pool clones from this
    // context only (no golden image, no Proxmox template, no VLAN — the network decides).
    let morpheusConfig: CreatePoolInput["morpheusConfig"];
    if (isMorpheus) {
      const m = validateMorpheusConfig({
        ...mcfg,
        storageTypeId: mcfg.storageTypeId > 0 ? mcfg.storageTypeId : null,
        resourcePoolId: mcfg.resourcePoolId.trim() || null,
      });
      if (!m.valid) return setError(m.error);
      morpheusConfig = m.value;
    } else {
      const hasTemplate = !!form.proxmoxTemplateVmid && form.proxmoxTemplateVmid > 0;
      if (!hasTemplate && !form.goldenImageId) {
        return setError("Pick a golden image, or enter a Proxmox template VMID + node");
      }
      if (hasTemplate && !form.proxmoxNode?.trim()) {
        return setError("Enter the Proxmox node the template is on (e.g. PVE02)");
      }
    }
    // Cluster routing: if the workspace has >1 cluster, one must be chosen (else the
    // reconciler wouldn't know which cluster provisions this pool). With exactly one,
    // default to it. With none reported yet, allow null (single-cluster / legacy).
    let clusterId = form.clusterId;
    if (!clusterId && clusters && clusters.length === 1) clusterId = clusters[0].clusterId;
    if (!clusterId && clusters && clusters.length > 1) {
      return setError("Pick which cluster provisions this pool");
    }

    const input: CreatePoolInput = isMorpheus
      ? {
          name: form.name,
          description: form.description,
          assignmentModel: form.assignmentModel,
          goldenImageId: "",
          minReady: form.minReady,
          vlanId: 0,
          clusterId,
          cpu: form.cpu,
          memoryMb: form.memoryMb,
          morpheusConfig,
        }
      : { ...form, clusterId };

    createPool.mutate(input, {
      onSuccess: close,
      onError: (e: unknown) =>
        setError(e instanceof Error ? e.message : "Failed to create pool"),
    });
  };

  const inputCls =
    "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";
  const labelCls = "text-xs font-medium text-muted-foreground";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[88vh] overflow-y-auto">
        <h3 className="text-lg font-semibold text-card-foreground">New desktop pool</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          A pool is policy only. It starts at a target of 0 — set a target with Scale pool to begin cloning.
        </p>

        <div className="mt-4 space-y-3">
          <div>
            <label className={labelCls}>Pool name</label>
            <input
              autoFocus
              className={inputCls}
              placeholder="Finance Desktops"
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              maxLength={255}
            />
          </div>

          <div>
            <label className={labelCls}>Description (optional)</label>
            <input
              className={inputCls}
              placeholder="Win11 desktops for the finance team"
              value={form.description}
              onChange={(e) => set("description", e.target.value)}
              maxLength={500}
            />
          </div>

          {isMorpheus ? (
            <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2">
              <label className={labelCls}>Morpheus / HPE VM Essentials (preview)</label>
              <p className="-mt-1 text-xs text-muted-foreground">
                Where and how each desktop is provisioned. IDs come from{" "}
                <code className="font-mono">morpheus-agent --discover</code>.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>Cloud (zone) ID</label>
                  <NumberField min={0} className={inputCls} value={mcfg.zoneId} onChange={(v) => setM("zoneId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Group (site) ID</label>
                  <NumberField min={0} className={inputCls} value={mcfg.siteId} onChange={(v) => setM("siteId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Layout ID</label>
                  <NumberField min={0} className={inputCls} value={mcfg.layoutId} onChange={(v) => setM("layoutId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Plan ID</label>
                  <NumberField min={0} className={inputCls} value={mcfg.planId} onChange={(v) => setM("planId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Image ID</label>
                  <NumberField min={0} className={inputCls} value={mcfg.imageId} onChange={(v) => setM("imageId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Network ID</label>
                  <input
                    className={inputCls}
                    placeholder="network-2"
                    value={mcfg.networkId}
                    onChange={(e) => setM("networkId", e.target.value)}
                    maxLength={MORPHEUS_POOL_LIMITS.networkIdMaxLength}
                  />
                </div>
                <div>
                  <label className={labelCls}>Datastore ID</label>
                  <NumberField min={0} className={inputCls} value={mcfg.datastoreId} onChange={(v) => setM("datastoreId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Storage type ID (optional)</label>
                  <NumberField min={0} className={inputCls} value={mcfg.storageTypeId} onChange={(v) => setM("storageTypeId", v)} />
                </div>
                <div>
                  <label className={labelCls}>Root volume (GB)</label>
                  <NumberField
                    min={MORPHEUS_POOL_LIMITS.rootVolumeGbMin}
                    max={MORPHEUS_POOL_LIMITS.rootVolumeGbMax}
                    className={inputCls}
                    value={mcfg.rootVolumeGb}
                    onChange={(v) => setM("rootVolumeGb", v)}
                  />
                </div>
                <div>
                  <label className={labelCls}>Resource pool ID (optional)</label>
                  <input
                    className={inputCls}
                    placeholder="pool-1"
                    value={mcfg.resourcePoolId}
                    onChange={(e) => setM("resourcePoolId", e.target.value)}
                    maxLength={MORPHEUS_POOL_LIMITS.resourcePoolIdMaxLength}
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={mcfg.uefi} onChange={(e) => setM("uefi", e.target.checked)} />
                  UEFI
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={mcfg.secureBoot} onChange={(e) => setM("secureBoot", e.target.checked)} />
                  Secure Boot
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={mcfg.tpm} onChange={(e) => setM("tpm", e.target.checked)} />
                  TPM
                </label>
              </div>
            </div>
          ) : (
          <>
          <div>
            <label className={labelCls}>Golden image</label>
            {imagesLoading ? (
              <p className="text-sm text-muted-foreground py-2">Loading images…</p>
            ) : !images || images.length === 0 ? (
              <p className="text-sm text-amber-600 dark:text-amber-400 py-2">
                No golden images yet — register one first.
              </p>
            ) : (
              <select
                className={inputCls}
                value={form.goldenImageId}
                onChange={(e) => set("goldenImageId", e.target.value)}
              >
                <option value="">Select an image…</option>
                {images.map((img) => (
                  <option key={img.id} value={img.id}>
                    {img.name} (v{img.version})
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Proxmox: clone off a template/VM (VMID + node). Overrides the golden image
              above — the pool clones this instead. Leave VMID 0 for a Hyper-V golden pool. */}
          <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2">
            <label className={labelCls}>Proxmox template (clone source)</label>
            <p className="-mt-1 text-xs text-muted-foreground">
              For Proxmox: the template/VM this pool clones. Leave VMID 0 to use a golden image instead.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Template VMID</label>
                <NumberField
                  min={0}
                  className={inputCls}
                  value={form.proxmoxTemplateVmid ?? 0}
                  onChange={(v) => set("proxmoxTemplateVmid", v)}
                />
              </div>
              <div>
                <label className={labelCls}>Node</label>
                <input
                  className={inputCls}
                  placeholder="PVE02"
                  value={form.proxmoxNode ?? ""}
                  onChange={(e) => set("proxmoxNode", e.target.value)}
                  maxLength={100}
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={form.proxmoxFull ?? true}
                onChange={(e) => set("proxmoxFull", e.target.checked)}
              />
              Full clone (uncheck only if the source is a real Proxmox template)
            </label>
          </div>
          </>
          )}

          {clusters && clusters.length > 0 && (
            <div>
              <label className={labelCls}>Cluster</label>
              <select
                className={inputCls}
                value={form.clusterId ?? ""}
                onChange={(e) => set("clusterId", e.target.value || null)}
              >
                {clusters.length > 1 && <option value="">Select a cluster…</option>}
                {clusters.map((c) => (
                  <option key={c.clusterId} value={c.clusterId}>
                    {c.clusterName} ({c.nodeCount} node{c.nodeCount === 1 ? "" : "s"})
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                The cluster whose agent provisions this pool&apos;s desktops.
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Assignment</label>
              <select
                className={inputCls}
                value={form.assignmentModel}
                onChange={(e) =>
                  set("assignmentModel", e.target.value as "pooled" | "personal")
                }
              >
                <option value="pooled">Pooled (floating)</option>
                <option value="personal">Personal (dedicated)</option>
              </select>
            </div>
            {/* REMOVED 2026-07-28: "Naming pattern". VM names are a system-generated
                friendly LABEL (ARK- + 5 chars, see VDI_VM_NAME_PREFIX) — one correct
                convention, so a text box for it was a footgun with no upside. */}
          </div>

          {/* Morpheus picks the VLAN through the network above, so no VLAN box there. */}
          {!isMorpheus && (
          <div>
            <label className={labelCls}>VLAN ID</label>
            <NumberField
              min={0}
              max={4094}
              className={inputCls}
              value={form.vlanId}
              onChange={(v) => set("vlanId", v)}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              0 = untagged. Set your desktop VLAN (e.g. 301) so clones get DHCP — otherwise they self-assign a dead 169.254.x address.
            </p>
          </div>
          )}

          {/* REMOVED 2026-07-28: "Ready buffer (min)" and "Max size". A pool has ONE
              size — target_size — and it starts at 0, so a new pool provisions nothing
              until an admin scales it with Scale pool. Leaving editable fields the
              reconciler ignores is worse than having none: they read as working
              controls. */}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>vCPU per desktop</label>
              <NumberField
                min={1}
                className={inputCls}
                value={form.cpu}
                onChange={(v) => set("cpu", v)}
              />
            </div>
            <div>
              <label className={labelCls}>Memory (MB)</label>
              <NumberField
                min={512}
                step={512}
                className={inputCls}
                value={form.memoryMb}
                onChange={(v) => set("memoryMb", v)}
              />
            </div>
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
            disabled={
              createPool.isPending ||
              (!isMorpheus && !form.goldenImageId && !((form.proxmoxTemplateVmid ?? 0) > 0))
            }
            onClick={handleSubmit}
          >
            {createPool.isPending ? "Creating…" : "Create pool"}
          </button>
        </div>
      </div>
    </div>
  );
}
