"use client";

import { useState } from "react";
import {
  useAwsBundles,
  useAwsDirectories,
  useAzureHostPools,
  useAzureGalleryImages,
} from "@/lib/hooks/use-desktops";
import type { ProviderType } from "@/lib/providers/types";

// ---------------------------------------------------------------------------
// Per-provider Add forms (lifted verbatim from old page.tsx — no logic change)
// ---------------------------------------------------------------------------

function AwsAddForm({
  onSubmit,
  onCancel,
  isPending,
}: {
  onSubmit: (data: {
    bundleId: string;
    directoryId: string;
    userName: string;
    name: string;
  }) => void;
  onCancel: () => void;
  isPending: boolean;
}) {
  const { data: bundles = [], isLoading: bundlesLoading } = useAwsBundles();
  const { data: directories = [], isLoading: dirsLoading } = useAwsDirectories();
  const [bundleId, setBundleId] = useState("");
  const [directoryId, setDirectoryId] = useState("");
  const [userName, setUserName] = useState("");
  const [name, setName] = useState("");

  const isLoadingData = bundlesLoading || dirsLoading;

  return (
    <>
      <p className="mt-1 text-sm text-muted-foreground">
        Configure a new AWS WorkSpace for a user.
      </p>
      <div className="mt-4 space-y-4">
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Desktop Name
          </label>
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="e.g. john-dev-workspace"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={255}
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Bundle
          </label>
          <select
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            value={bundleId}
            onChange={(e) => setBundleId(e.target.value)}
            disabled={isLoadingData}
          >
            <option value="">
              {bundlesLoading ? "Loading bundles..." : "Select a bundle..."}
            </option>
            {bundles.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} — {b.computeType}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Directory
          </label>
          <select
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            value={directoryId}
            onChange={(e) => setDirectoryId(e.target.value)}
            disabled={isLoadingData}
          >
            <option value="">
              {dirsLoading ? "Loading directories..." : "Select a directory..."}
            </option>
            {directories.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({d.type})
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Username
          </label>
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="e.g. jdoe"
            value={userName}
            onChange={(e) => setUserName(e.target.value)}
            maxLength={255}
          />
        </div>
      </div>
      <div className="mt-6 flex items-center justify-end gap-3">
        <button
          className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
          disabled={
            !bundleId || !directoryId || !userName.trim() || !name.trim() || isPending
          }
          onClick={() =>
            onSubmit({
              bundleId,
              directoryId,
              userName: userName.trim(),
              name: name.trim(),
            })
          }
        >
          {isPending ? "Creating..." : "Create WorkSpace"}
        </button>
      </div>
    </>
  );
}

function AzureAddForm({
  onSubmit,
  onCancel,
  isPending,
  defaultResourceGroup,
}: {
  onSubmit: (data: {
    hostPoolName: string;
    imageId: string;
    vmSize: string;
    resourceGroup: string;
    name: string;
  }) => void;
  onCancel: () => void;
  isPending: boolean;
  defaultResourceGroup: string;
}) {
  const { data: hostPools = [], isLoading: poolsLoading } = useAzureHostPools();
  const { data: images = [], isLoading: imagesLoading } = useAzureGalleryImages();
  const [hostPoolName, setHostPoolName] = useState("");
  const [imageId, setImageId] = useState("");
  const [vmSize, setVmSize] = useState("");
  const [resourceGroup, setResourceGroup] = useState(defaultResourceGroup);
  const [name, setName] = useState("");

  const isLoadingData = poolsLoading || imagesLoading;

  return (
    <>
      <p className="mt-1 text-sm text-muted-foreground">
        Add a session host to an Azure Virtual Desktop host pool.
      </p>
      <div className="mt-4 space-y-4">
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Desktop Name
          </label>
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="e.g. avd-host-01"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={255}
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Host Pool
          </label>
          <select
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            value={hostPoolName}
            onChange={(e) => setHostPoolName(e.target.value)}
            disabled={isLoadingData}
          >
            <option value="">
              {poolsLoading ? "Loading host pools..." : "Select a host pool..."}
            </option>
            {hostPools.map((p) => (
              <option key={p.id} value={p.name}>
                {p.name} ({p.hostPoolType})
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Gallery Image
          </label>
          <select
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            value={imageId}
            onChange={(e) => setImageId(e.target.value)}
            disabled={isLoadingData}
          >
            <option value="">
              {imagesLoading ? "Loading images..." : "Select an image..."}
            </option>
            {images.map((img) => (
              <option key={img.id} value={img.id}>
                {img.name} — {img.osType}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            VM Size
          </label>
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="e.g. Standard_D2s_v3"
            value={vmSize}
            onChange={(e) => setVmSize(e.target.value)}
            maxLength={255}
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Resource Group
          </label>
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="e.g. rg-avd-prod"
            value={resourceGroup}
            onChange={(e) => setResourceGroup(e.target.value)}
            maxLength={255}
          />
        </div>
      </div>
      <div className="mt-6 flex items-center justify-end gap-3">
        <button
          className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
          disabled={
            !hostPoolName ||
            !vmSize.trim() ||
            !resourceGroup.trim() ||
            !name.trim() ||
            isPending
          }
          onClick={() =>
            onSubmit({
              hostPoolName,
              imageId,
              vmSize: vmSize.trim(),
              resourceGroup: resourceGroup.trim(),
              name: name.trim(),
            })
          }
        >
          {isPending ? "Creating..." : "Add Session Host"}
        </button>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Provider-aware wrapper
// ---------------------------------------------------------------------------

interface DesktopAddDialogProps {
  open: boolean;
  providerType: ProviderType;
  title: string;
  isPending: boolean;
  defaultResourceGroup?: string;
  onClose: () => void;
  onSubmitAws: (data: {
    bundleId: string;
    directoryId: string;
    userName: string;
    name: string;
  }) => void;
  onSubmitAzure: (data: {
    hostPoolName: string;
    imageId: string;
    vmSize: string;
    resourceGroup: string;
    name: string;
  }) => void;
}

export function DesktopAddDialog({
  open,
  providerType,
  title,
  isPending,
  defaultResourceGroup = "",
  onClose,
  onSubmitAws,
  onSubmitAzure,
}: DesktopAddDialogProps) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={onClose} />
      <div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[85vh] overflow-y-auto">
        <h3 className="text-lg font-semibold text-card-foreground">{title}</h3>

        {providerType === "aws-workspaces" && (
          <AwsAddForm onSubmit={onSubmitAws} onCancel={onClose} isPending={isPending} />
        )}
        {providerType === "azure-avd" && (
          <AzureAddForm
            onSubmit={onSubmitAzure}
            onCancel={onClose}
            isPending={isPending}
            defaultResourceGroup={defaultResourceGroup}
          />
        )}
      </div>
    </div>
  );
}
