"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Cloud, Server, Monitor, CheckCircle2, Lock } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { AzureConnectionForm } from "../components/azure-connection-form";
import { useCapabilities, desktopKeys } from "@/lib/hooks/use-desktops";
import type { ProviderType } from "@/lib/providers/types";

/**
 * First-run setup — choose a provider and connect it.
 *
 * A workspace's provider is chosen ONCE and is then immutable: pools, desktops,
 * sessions and entitlements are all written in the shape of the provider that
 * created them, so switching would orphan them silently. That is why this page
 * leads with the choice, states that it is permanent, and refuses to re-run once
 * a provider exists.
 */

const PROVIDERS: {
  type: ProviderType;
  label: string;
  description: string;
  icon: typeof Server;
  available: boolean;
}[] = [
  {
    type: "azure-avd",
    label: "Azure Virtual Desktop",
    description: "Manage AVD host pools, session hosts and sessions in an Azure subscription.",
    icon: Cloud,
    available: true,
  },
  {
    type: "hyperv",
    label: "Hyper-V",
    description: "Your own Hyper-V clusters, managed by our on-premise agent.",
    icon: Server,
    available: true,
  },
  {
    type: "proxmox",
    label: "Proxmox VE",
    description: "Your own Proxmox cluster, managed by our remote agent.",
    icon: Monitor,
    available: true,
  },
  {
    type: "morpheus",
    label: "HPE VM Essentials / Morpheus",
    description: "Your own HPE VM Essentials / Morpheus, managed by our agent (preview)",
    icon: Server,
    available: true,
  },
];

export default function SetupPage() {
  const router = useRouter();
  const queryClient = useQueryClient();

  // Saving a provider changes what /api/desktops/capabilities returns, but the
  // central React Query config never goes stale on its own — without this the
  // destination page reads the cached `configured: false` and bounces straight
  // back here. Refetch first, THEN navigate.
  const finishSetup = async (href: string) => {
    await queryClient.invalidateQueries({ queryKey: desktopKeys.capabilities() });
    await queryClient.invalidateQueries({ queryKey: desktopKeys.connection() });
    router.push(href);
  };
  const { data: capabilities, isLoading } = useCapabilities();
  const [selected, setSelected] = useState<ProviderType | null>(null);

  const alreadyConfigured = !!capabilities?.configured;

  if (isLoading) {
    return (
      <div className="space-y-6">
        <PageHeader title="Set up your workspace" description="Connect a desktop provider" />
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }

  // Immutability is enforced server-side; this is the friendly version of the
  // same rule so an admin is not left wondering why the form rejected them.
  if (alreadyConfigured) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Set up your workspace"
          description="Connect a desktop provider"
        />
        <div className="rounded-lg border border-border bg-card p-6">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground">
                This workspace is already connected to{" "}
                {capabilities?.providerDisplayName ?? capabilities?.providerType}.
              </p>
              <p className="text-xs text-muted-foreground">
                A workspace&apos;s provider cannot be changed once chosen &mdash; desktops,
                pools and entitlements are stored in that provider&apos;s shape. To use a
                different provider, create a new workspace.
              </p>
              <p className="text-xs text-muted-foreground">
                Connection details can still be updated in Settings &rarr; Connection.
              </p>
              <button
                type="button"
                className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-teal/90"
                onClick={() => router.push("/dashboard/desktops")}
              >
                Go to desktops
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Set up your workspace"
        description="Choose where your desktops live, then connect it"
      />

      {/* Step 1 — provider choice */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-teal text-[11px] font-semibold text-white">
            1
          </span>
          <h2 className="text-sm font-medium text-foreground">Choose a provider</h2>
        </div>

        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            This choice is permanent for this workspace. Desktops, pools and entitlements are
            stored in the provider&apos;s own shape, so switching later would orphan them. Use a
            separate workspace per provider.
          </span>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          {PROVIDERS.map((p) => {
            const Icon = p.icon;
            const isSelected = selected === p.type;
            return (
              <button
                key={p.type}
                type="button"
                onClick={() => setSelected(p.type)}
                className={`rounded-lg border p-4 text-left transition-colors ${
                  isSelected
                    ? "border-teal bg-teal/5 ring-2 ring-teal/30"
                    : "border-border bg-card hover:bg-accent"
                }`}
              >
                <Icon className="mb-2 h-5 w-5 text-teal" />
                <p className="text-sm font-medium text-foreground">{p.label}</p>
                <p className="mt-1 text-xs text-muted-foreground">{p.description}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Step 2 — connect */}
      {selected && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <span className="flex h-5 w-5 items-center justify-center rounded-full bg-teal text-[11px] font-semibold text-white">
              2
            </span>
            <h2 className="text-sm font-medium text-foreground">Connect</h2>
          </div>

          <div className="rounded-lg border border-border bg-card p-4">
            {selected === "azure-avd" ? (
              <AzureConnectionForm
                showSetupHelp
                saveLabel="Connect workspace"
                onSaved={() => void finishSetup("/dashboard/host-pools")}
              />
            ) : (
              <AgentProviderNotice providerType={selected} onDone={() => void finishSetup("/dashboard/desktops")} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Hyper-V and Proxmox authenticate via their own agent, so there is no
 * connection form — the workspace only needs to record which provider it uses.
 */
function AgentProviderNotice({
  providerType,
  onDone,
}: {
  providerType: ProviderType;
  onDone: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label =
    providerType === "hyperv"
      ? "Hyper-V"
      : providerType === "morpheus"
        ? "HPE VM Essentials / Morpheus"
        : "Proxmox";

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/desktops/connection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerType, config: {} }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Could not save the connection.");
        return;
      }
      onDone();
    } catch {
      setError("Could not save the connection.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {label} workspaces are driven by our agent, which authenticates itself &mdash; there
        are no credentials to enter here. Install the agent on the cluster and it will
        register automatically.
      </p>
      {error && (
        <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
      )}
      <button
        type="button"
        className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-teal/90 disabled:opacity-50"
        onClick={handleSave}
        disabled={saving}
      >
        Use {label} for this workspace
      </button>
    </div>
  );
}
