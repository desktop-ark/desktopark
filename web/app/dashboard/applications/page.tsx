"use client";

import { useState } from "react";
import {
  Plus,
  Trash2,
  AppWindow,
} from "lucide-react";
import { PageHeader } from "../components/page-header";
import { StatusBadge } from "../components/status-badge";
import { DataTable, type Column } from "../components/data-table";
import { ConfirmDialog } from "../components/confirm-dialog";
import { EmptyState } from "../components/empty-state";
import { useApps } from "@/lib/hooks/use-desktops";
import type { ProviderApp } from "@/lib/providers/types";

const appColumns: Column<ProviderApp>[] = [
  {
    key: "name",
    header: "Name",
    sortable: true,
    render: (row) => (
      <div>
        <span className="font-medium">{row.name}</span>
        <p className="text-xs text-muted-foreground truncate max-w-[200px]">
          {row.description}
        </p>
      </div>
    ),
  },
  {
    key: "type",
    header: "Type",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.type}</span>
    ),
  },
  {
    key: "enabled",
    header: "Status",
    render: (row) => (
      <StatusBadge status={row.enabled ? "OK" : "Disabled"} />
    ),
  },
  {
    key: "target",
    header: "Target",
    className: "hidden md:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground truncate max-w-[200px] block">
        {row.target ?? "—"}
      </span>
    ),
  },
  {
    key: "actions",
    header: "",
    className: "w-12",
    render: () => null,
  },
];

export default function ApplicationsPage() {
  const [deleteApp, setDeleteApp] = useState<ProviderApp | null>(null);
  const [showAddApp, setShowAddApp] = useState(false);
  const [newAppName, setNewAppName] = useState("");
  const [newAppTarget, setNewAppTarget] = useState("");

  const { data: apps = [], isLoading } = useApps();

  const columnsWithActions: Column<ProviderApp>[] = appColumns.map((col) =>
    col.key === "actions"
      ? {
          ...col,
          render: (row: ProviderApp) => (
            <button
              className="rounded p-1.5 text-muted-foreground hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
              title="Delete application"
              onClick={() => setDeleteApp(row)}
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
        title="Published Resources"
        description="Manage published applications and desktops"
        actions={
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
            onClick={() => setShowAddApp(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            Publish App
          </button>
        }
      />

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      ) : apps.length > 0 ? (
        <div className="max-h-[600px] overflow-y-auto">
          <DataTable
            columns={columnsWithActions}
            data={apps}
            keyExtractor={(a) => a.id}
            emptyMessage="No published resources"
          />
        </div>
      ) : (
        <EmptyState
          icon={AppWindow}
          title="No Published Resources"
          description="Publish your first application or desktop to make it available to users."
          action={
            <button
              className="rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
              onClick={() => setShowAddApp(true)}
            >
              Publish App
            </button>
          }
        />
      )}

      {/* Add App Dialog */}
      {showAddApp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/60" onClick={() => setShowAddApp(false)} />
          <div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg mx-4">
            <h3 className="text-lg font-semibold text-card-foreground">Publish Application</h3>
            <p className="mt-1 text-sm text-muted-foreground">Specify the application name and executable path.</p>
            <div className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">Application Name</label>
                <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="e.g. Microsoft Word" value={newAppName} onChange={(e) => setNewAppName(e.target.value)} maxLength={255} />
              </div>
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">Target Path</label>
                <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="e.g. C:\Program Files\..." value={newAppTarget} onChange={(e) => setNewAppTarget(e.target.value)} maxLength={1024} />
              </div>
            </div>
            <div className="mt-6 flex items-center justify-end gap-3">
              <button className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors" onClick={() => { setShowAddApp(false); setNewAppName(""); setNewAppTarget(""); }}>Cancel</button>
              <button className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50" disabled={!newAppName.trim() || !newAppTarget.trim()} onClick={() => { setShowAddApp(false); setNewAppName(""); setNewAppTarget(""); }}>Publish</button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      <ConfirmDialog open={!!deleteApp} onOpenChange={(open) => !open && setDeleteApp(null)} title="Remove Application" description={`Are you sure you want to unpublish "${deleteApp?.name}"? Users will no longer be able to launch it.`} confirmLabel="Remove" variant="destructive" onConfirm={() => setDeleteApp(null)} />
    </div>
  );
}
