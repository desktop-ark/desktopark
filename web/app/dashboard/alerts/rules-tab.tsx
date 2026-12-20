"use client";

import { useState } from "react";
import { Plus, Pencil, Trash2, Bell } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { DataTable, type Column } from "../components/data-table";
import { EmptyState } from "../components/empty-state";
import { ConfirmDialog } from "../components/confirm-dialog";
import { SeverityBadge } from "@/app/components/ui/severity-badge";
import { StatusBadge } from "../components/status-badge";
import {
  useAlertRules,
  useUpdateAlertRule,
  useDeleteAlertRule,
  type AlertRule,
} from "@/lib/hooks/use-alerts";
import { RuleDialog } from "./rule-dialog";

export function RulesTab() {
  const { data: rules, isLoading } = useAlertRules();
  const updateRule = useUpdateAlertRule();
  const deleteRule = useDeleteAlertRule();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AlertRule | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AlertRule | null>(null);

  const handleEdit = (rule: AlertRule) => {
    setEditingRule(rule);
    setDialogOpen(true);
  };

  const handleAdd = () => {
    setEditingRule(null);
    setDialogOpen(true);
  };

  const handleToggleEnabled = (rule: AlertRule) => {
    updateRule.mutate({ id: rule.id, enabled: !rule.enabled });
  };

  const handleDelete = () => {
    if (deleteTarget) {
      deleteRule.mutate(deleteTarget.id);
      setDeleteTarget(null);
    }
  };

  const columns: Column<AlertRule>[] = [
    {
      key: "name",
      header: "Rule Name",
      sortable: true,
      render: (row) => (
        <span className="text-sm font-medium text-card-foreground">{row.name}</span>
      ),
    },
    {
      key: "trigger_statuses",
      header: "Triggers",
      render: (row) => (
        <div className="flex flex-wrap gap-1 max-w-xs">
          {(row.trigger_statuses ?? []).map((status) => (
            <StatusBadge key={status} status={status} />
          ))}
        </div>
      ),
    },
    {
      key: "desktop_filter",
      header: "Desktops",
      className: "hidden sm:table-cell",
      render: (row) => {
        const filter = row.desktop_filter ?? [];
        return (
          <span className="text-sm text-muted-foreground">
            {filter.length === 0 ? "All" : `${filter.length} selected`}
          </span>
        );
      },
    },
    {
      key: "severity",
      header: "Severity",
      sortable: true,
      render: (row) => <SeverityBadge severity={row.severity} />,
    },
    {
      key: "enabled",
      header: "Enabled",
      sortable: true,
      render: (row) => (
        <button
          className="relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none"
          style={{
            backgroundColor: row.enabled
              ? "var(--color-teal, #14b8a6)"
              : "var(--color-muted, #e2e8f0)",
          }}
          onClick={(e) => {
            e.stopPropagation();
            handleToggleEnabled(row);
          }}
          disabled={updateRule.isPending}
          aria-label={row.enabled ? "Disable rule" : "Enable rule"}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${
              row.enabled ? "translate-x-4.5" : "translate-x-1"
            }`}
          />
        </button>
      ),
    },
    {
      key: "actions",
      header: "",
      render: (row) => (
        <div className="flex items-center gap-1">
          <button
            className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            onClick={(e) => {
              e.stopPropagation();
              handleEdit(row);
            }}
            aria-label="Edit rule"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button
            className="rounded p-1.5 text-muted-foreground hover:bg-red-100 hover:text-red-600 dark:hover:bg-red-500/15 dark:hover:text-red-400 transition-colors"
            onClick={(e) => {
              e.stopPropagation();
              setDeleteTarget(row);
            }}
            aria-label="Delete rule"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ),
    },
  ];

  if (!isLoading && (!rules || rules.length === 0)) {
    return (
      <div>
        <PageHeader
          title="Alert Rules"
          description="Configure when to receive desktop status alerts"
          actions={
            <button
              className="flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
              onClick={handleAdd}
            >
              <Plus className="h-4 w-4" />
              Add Rule
            </button>
          }
        />
        <div className="mt-6">
          <EmptyState
            icon={Bell}
            title="No alert rules"
            description="Default rules will be created when you first load this page. Try refreshing."
          />
        </div>
        <RuleDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          rule={editingRule}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Alert Rules"
        description="Configure when to receive desktop status alerts"
        actions={
          <button
            className="flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
            onClick={handleAdd}
          >
            <Plus className="h-4 w-4" />
            Add Rule
          </button>
        }
      />

      <div className="max-h-[600px] overflow-y-auto">
        <DataTable
          columns={columns}
          data={rules ?? []}
          keyExtractor={(row) => row.id}
          emptyMessage="No rules configured"
        />
      </div>

      {/* Edit/Create dialog */}
      <RuleDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        rule={editingRule}
      />

      {/* Delete confirmation */}
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="Delete Alert Rule"
        description={`Are you sure you want to delete "${deleteTarget?.name}"? This action cannot be undone.`}
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={handleDelete}
      />
    </div>
  );
}
