"use client";

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, Layers } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { StatusBadge } from "../components/status-badge";
import { DataTable, type Column } from "../components/data-table";
import { EmptyState } from "../components/empty-state";
import type { AzureHostPool } from "@/lib/providers/types";

const hostPoolColumns: Column<AzureHostPool>[] = [
  {
    key: "name",
    header: "Host Pool",
    sortable: true,
    render: (row) => (
      <div>
        <span className="font-medium">{row.name}</span>
        <p className="text-xs text-muted-foreground">RG: {row.resourceGroup}</p>
      </div>
    ),
  },
  {
    key: "hostPoolType",
    header: "Type",
    sortable: true,
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.hostPoolType}</span>
    ),
  },
  {
    key: "sessionHostCount",
    header: "Session Hosts",
    sortable: true,
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.sessionHostCount}</span>
    ),
  },
  {
    key: "maxSessionLimit",
    header: "Max Sessions",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">
        {row.maxSessionLimit === 0 ? "Unlimited" : row.maxSessionLimit}
      </span>
    ),
  },
  {
    key: "status",
    header: "Status",
    render: (row) => <StatusBadge status={row.status} />,
  },
  {
    key: "actions",
    header: "",
    className: "w-12",
    render: () => null,
  },
];

export default function HostPoolsPage() {
  const queryClient = useQueryClient();
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [newPoolName, setNewPoolName] = useState("");
  const [newPoolType, setNewPoolType] = useState<"Personal" | "Pooled">("Pooled");

  const { data: pools = [], isLoading } = useQuery({
    queryKey: ["azure", "host-pools"],
    queryFn: async () => {
      const res = await fetch("/api/provider/azure/host-pools");
      if (!res.ok) throw new Error(`API error (${res.status})`);
      return res.json() as Promise<AzureHostPool[]>;
    },
  });

  const createPool = useMutation({
    mutationFn: async (params: { name: string; hostPoolType: string }) => {
      const res = await fetch("/api/provider/azure/host-pools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // resourceGroup + location resolve server-side from the workspace's
        // provider connection — never sent by the client.
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error(`API error (${res.status})`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["azure", "host-pools"] });
    },
  });

  const columnsWithActions: Column<AzureHostPool>[] = hostPoolColumns.map((col) =>
    col.key === "actions"
      ? {
          ...col,
          // Delete is intentionally disabled: there is no DELETE endpoint yet, and
          // deleting a host pool in a customer tenant is irreversible (ARM has no
          // soft delete). A button that confirms and then does nothing is worse
          // than no button — re-enable together with the server route + audit log.
          render: (_row: AzureHostPool) => (
            <button
              className="rounded p-1.5 text-muted-foreground/40 cursor-not-allowed"
              title="Deleting host pools is not available yet"
              disabled
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          ),
        }
      : col
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Host Pools"
        description="Manage Azure Virtual Desktop host pools"
        actions={
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
            onClick={() => setShowAddDialog(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            Create Host Pool
          </button>
        }
      />

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      ) : pools.length > 0 ? (
        <DataTable
          columns={columnsWithActions}
          data={pools}
          keyExtractor={(p) => p.id}
          emptyMessage="No host pools configured"
        />
      ) : (
        <EmptyState
          icon={Layers}
          title="No host pools configured"
          description="Create a host pool to start managing Azure Virtual Desktop session hosts."
          action={
            <button
              className="rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
              onClick={() => setShowAddDialog(true)}
            >
              Create Host Pool
            </button>
          }
        />
      )}

      {/* Add Host Pool Dialog */}
      {showAddDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/60" onClick={() => setShowAddDialog(false)} />
          <div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg mx-4">
            <h3 className="text-lg font-semibold text-card-foreground">Create Host Pool</h3>
            <p className="mt-1 text-sm text-muted-foreground">Configure a new Azure Virtual Desktop host pool.</p>
            <div className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">Pool Name</label>
                <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="e.g. dev-pool-01" value={newPoolName} onChange={(e) => setNewPoolName(e.target.value)} maxLength={255} />
              </div>
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">Pool Type</label>
                <div className="flex gap-2">
                  <button
                    className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                      newPoolType === "Pooled"
                        ? "border-teal bg-teal/10 text-teal"
                        : "border-border text-muted-foreground hover:bg-muted"
                    }`}
                    onClick={() => setNewPoolType("Pooled")}
                  >
                    Pooled
                  </button>
                  <button
                    className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                      newPoolType === "Personal"
                        ? "border-teal bg-teal/10 text-teal"
                        : "border-border text-muted-foreground hover:bg-muted"
                    }`}
                    onClick={() => setNewPoolType("Personal")}
                  >
                    Personal
                  </button>
                </div>
              </div>
            </div>
            <div className="mt-6 flex items-center justify-end gap-3">
              <button className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors" onClick={() => { setShowAddDialog(false); setNewPoolName(""); }}>Cancel</button>
              <button
                className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
                disabled={!newPoolName.trim()}
                onClick={() => {
                  createPool.mutate({ name: newPoolName, hostPoolType: newPoolType });
                  setShowAddDialog(false);
                  setNewPoolName("");
                }}
              >
                Create
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation intentionally removed along with the no-op delete
          action — restore it when DELETE /api/provider/azure/host-pools exists. */}
    </div>
  );
}
