"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, Wrench } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { ConfirmDialog } from "../components/confirm-dialog";
import { EmptyState } from "../components/empty-state";
import {
  useDesktops,
  useCapabilities,
  useCreateDesktop,
  useDeleteDesktop,
  useStartDesktop,
  useStopDesktop,
} from "@/lib/hooks/use-desktops";
import { vdiPoolKeys } from "@/lib/hooks/use-vdi-pools";
import {
  useWorkspaceSettings,
  useSetVdiMaintenance,
} from "@/lib/hooks/use-workspace-settings";
import type { Desktop, ProviderType } from "@/lib/providers/types";
import { cn } from "@/lib/utils";
import { useAutoRefresh } from "@/lib/hooks/use-auto-refresh";
import { useJobs } from "@/lib/hooks/use-jobs";
import { useCluster } from "@/lib/hooks/use-cluster";
import { DesktopAddDialog } from "./desktop-add-dialog";
import { ConnectDialog } from "./connect-dialog";
import { VdiPoolsSection } from "./vdi-pools-section";
import { ClusterHealth } from "./cluster-health";
import { DomainClusters } from "./domain-clusters";
import { ClusterGuardrails } from "./cluster-guardrails";
import { UnifiedVmList } from "./unified-vm-list";

// ---------------------------------------------------------------------------
// Desktops tab
// ---------------------------------------------------------------------------

export function DesktopsTab() {
  const [deleteTarget, setDeleteTarget] = useState<Desktop | null>(null);
  const [connectTarget, setConnectTarget] = useState<Desktop | null>(null);
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [confirmMaintenance, setConfirmMaintenance] = useState(false);

  // Workspace-wide maintenance switch (admin only — the query never fires for members,
  // so they never hit the admin-gated endpoint). Live server value, not the JWT.
  const { data: sessionData } = useSession();
  const isAdmin = (sessionData as any)?.orgRole === "admin";
  const { data: wsSettings } = useWorkspaceSettings(isAdmin);
  const setVdiMaintenance = useSetVdiMaintenance();
  const maintenanceOn = wsSettings?.vdiMaintenance === true;

  const queryClient = useQueryClient();
  const { data: desktops = [], isLoading, isFetching, refetch } = useDesktops();
  const { data: capabilities } = useCapabilities();
  const createDesktop = useCreateDesktop();
  const deleteDesktop = useDeleteDesktop();
  const startDesktop = useStartDesktop();
  const stopDesktop = useStopDesktop();
  // Cluster snapshot (nodes + storage + all VMs) — the SAME source that drives the
  // desktop list, folded in so the old Cluster tab's metrics live here (one page,
  // one truth). Hyper-V only in practice; cheap no-op for other providers.
  const { data: cluster, isFetching: clusterFetching, refetch: refetchCluster } = useCluster();

  // Default to Hyper-V until capabilities load.
  const canStartStop = capabilities?.canStartStop ?? true;
  const providerType: ProviderType = capabilities?.providerType ?? "hyperv";
  // Hyper-V, Proxmox and Morpheus are all agent-backed VDI (cluster health + pool
  // provisioning), so they share the same UI sections. Cloud providers (AWS/Azure) don't.
  const isVdi = providerType === "hyperv" || providerType === "proxmox" || providerType === "morpheus";

  // Recent jobs — overlaid on the list so a finished create/delete shows immediately
  // instead of waiting for the agent's next snapshot (see job-overrides.ts). Same
  // refresh cadence as the list (one extra request per tick, VDI only).
  const { data: jobs, refetch: refetchJobs } = useJobs(isVdi);

  // Refresh: re-pull the desktop list (shared by the pools section), the cluster
  // snapshot and the VDI pool cards. Fired by the button AND by the timer below.
  const handleRefresh = () => {
    refetch();
    refetchCluster();
    if (isVdi) refetchJobs();
    queryClient.invalidateQueries({ queryKey: vdiPoolKeys.all });
  };

  // Auto-refresh: ONE page-level timer (shared hook), skipped while hidden or in flight.
  useAutoRefresh(handleRefresh, isFetching || clusterFetching);

  const closeAddDialog = () => setShowAddDialog(false);

  const handleAwsSubmit = (data: {
    bundleId: string;
    directoryId: string;
    userName: string;
    name: string;
  }) => {
    createDesktop.mutate(
      {
        providerType: "aws-workspaces",
        bundleId: data.bundleId,
        directoryId: data.directoryId,
        userName: data.userName,
        name: data.name,
      },
      { onSuccess: closeAddDialog }
    );
  };

  const handleAzureSubmit = (data: {
    hostPoolName: string;
    imageId: string;
    vmSize: string;
    resourceGroup: string;
    name: string;
  }) => {
    createDesktop.mutate(
      {
        providerType: "azure-avd",
        hostPoolName: data.hostPoolName,
        vmSize: data.vmSize,
        resourceGroup: data.resourceGroup,
        name: data.name,
        imageId: data.imageId || undefined,
      },
      { onSuccess: closeAddDialog }
    );
  };

  const addButtonLabel =
    providerType === "aws-workspaces"
      ? "Create WorkSpace"
      : providerType === "azure-avd"
        ? "Add Session Host"
        : "Add Desktop";

  // One list for both managed desktops and unmanaged infra VMs. For non-Hyper-V
  // providers there are no "other" VMs, so it just shows the managed desktops.
  const vmList = (
    <UnifiedVmList
      desktops={desktops}
      clusterVms={isVdi ? cluster?.vms ?? [] : []}
      jobs={isVdi ? jobs : undefined}
      canStartStop={canStartStop}
      onConnect={setConnectTarget}
      onStart={(id) => startDesktop.mutate(id)}
      onStop={(id) => stopDesktop.mutate(id)}
      onDeleteDesktop={setDeleteTarget}
    />
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Desktops"
        description="Manage your virtual desktops and session hosts"
        actions={
          <div className="flex items-center gap-2">
            {isAdmin && isVdi && (
              <button
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors disabled:opacity-60",
                  maintenanceOn
                    ? "border-amber-500/40 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-500/10 dark:text-amber-400 dark:hover:bg-amber-500/20"
                    : "border-border bg-background text-foreground hover:bg-muted"
                )}
                onClick={() =>
                  maintenanceOn
                    ? setVdiMaintenance.mutate(false)
                    : setConfirmMaintenance(true)
                }
                disabled={setVdiMaintenance.isPending}
                title={
                  maintenanceOn
                    ? "Maintenance mode is ON — click to resume handing out desktops"
                    : "Pause all new desktop connections (active sessions are untouched)"
                }
              >
                <Wrench className="h-3.5 w-3.5" />
                {setVdiMaintenance.isPending
                  ? "Saving…"
                  : maintenanceOn
                    ? "End maintenance"
                    : "Maintenance"}
              </button>
            )}
            <button
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground hover:bg-muted transition-colors disabled:opacity-60"
              onClick={handleRefresh}
              disabled={isFetching || clusterFetching}
              title="Refresh desktops"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", (isFetching || clusterFetching) && "animate-spin")} />
              Refresh
            </button>
            {/* Hyper-V & Proxmox provision via pools ("New pool" in the Desktop pools
                section), not a single-VM dialog — so the add button is cloud-only. */}
            {!isVdi && (
              <button
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
                onClick={() => setShowAddDialog(true)}
              >
                <Plus className="h-3.5 w-3.5" />
                {addButtonLabel}
              </button>
            )}
          </div>
        }
      />

      {maintenanceOn && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-50 px-4 py-3 dark:bg-amber-500/10">
          <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <p className="text-sm text-amber-800 dark:text-amber-300">
            <span className="font-semibold">Maintenance mode is on.</span> No new desktops are
            being handed out — users asking for one see a &ldquo;temporarily unavailable for
            maintenance&rdquo; message. Existing sessions and leases are untouched, and their
            holders can still reconnect. Provisioning, recycling and check-ins run normally.
          </p>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <span className="ark-spinner ark-spinner--lg" />
        </div>
      ) : (
        <div className="space-y-6">
          {isVdi && (
            <ClusterHealth
              nodes={cluster?.nodes ?? []}
              volumes={cluster?.volumes ?? []}
              vms={cluster?.vms ?? []}
            />
          )}

          {providerType === "hyperv" && (
            <DomainClusters enabled={providerType === "hyperv"} />
          )}

          {/* Per-cluster storage + memory floors — applies to any VDI provider (Hyper-V + Proxmox
              both self-register into hyperv_clusters). */}
          {isVdi && <ClusterGuardrails enabled={isVdi} />}

          <VdiPoolsSection enabled={isVdi} />

          {isVdi ? (
            // Hyper-V/Proxmox always show the combined list (managed desktops + infra VMs).
            vmList
          ) : desktops.length > 0 ? (
            <section className="space-y-3">
              {vmList}
            </section>
          ) : (
            <EmptyState
              title="No desktops configured"
              description="Add your first desktop to start managing virtual desktop sessions."
              action={
                <button
                  className="rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
                  onClick={() => setShowAddDialog(true)}
                >
                  {addButtonLabel}
                </button>
              }
            />
          )}
        </div>
      )}

      <DesktopAddDialog
        open={showAddDialog}
        providerType={providerType}
        title={addButtonLabel}
        isPending={createDesktop.isPending}
        defaultResourceGroup={
          ((capabilities as unknown as Record<string, unknown>)?.resourceGroup as string) ?? ""
        }
        onClose={closeAddDialog}
        onSubmitAws={handleAwsSubmit}
        onSubmitAzure={handleAzureSubmit}
      />

      <ConnectDialog
        open={!!connectTarget}
        desktopId={connectTarget?.id ?? null}
        onClose={() => setConnectTarget(null)}
      />

      <ConfirmDialog
        open={confirmMaintenance}
        onOpenChange={setConfirmMaintenance}
        title="Turn on maintenance mode"
        description="Pause the whole workspace's VDI: no new desktops are handed out until you turn it off, and users asking for one see a maintenance message. Nobody currently connected is affected — active sessions keep running, and existing lease holders can still reconnect. Takes effect immediately."
        confirmLabel="Start maintenance"
        onConfirm={() => {
          setVdiMaintenance.mutate(true);
          setConfirmMaintenance(false);
        }}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="Remove Desktop"
        description={`Are you sure you want to remove "${deleteTarget?.name}"? This cannot be undone.`}
        confirmLabel="Remove"
        variant="destructive"
        onConfirm={() => {
          if (deleteTarget) {
            deleteDesktop.mutate(deleteTarget.id);
          }
          setDeleteTarget(null);
        }}
      />
    </div>
  );
}
