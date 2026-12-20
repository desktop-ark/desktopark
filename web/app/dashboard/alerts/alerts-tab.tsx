"use client";

import { useState } from "react";
import { CheckCheck, Bell } from "lucide-react";
import { cn } from "@/lib/utils";
import { PageHeader } from "../components/page-header";
import { DataTable, type Column } from "../components/data-table";
import { EmptyState } from "../components/empty-state";
import { StatusBadge } from "../components/status-badge";
import { SeverityBadge } from "@/app/components/ui/severity-badge";
import {
  useAlerts,
  useMarkAlertRead,
  useMarkAllAlertsRead,
  useUnreadAlertCount,
  type Alert,
  type AlertSeverity,
} from "@/lib/hooks/use-alerts";

function timeAgo(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diff = Math.max(0, now - then);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

type SeverityFilter = "all" | AlertSeverity;

export function AlertsTab() {
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");

  const filters = severityFilter !== "all" ? { severity: severityFilter } : undefined;
  const { data: alerts, isLoading } = useAlerts(filters);
  const { data: unreadData } = useUnreadAlertCount();
  const markRead = useMarkAlertRead();
  const markAllRead = useMarkAllAlertsRead();

  const unreadCount = unreadData?.count ?? 0;

  const severityOptions: { key: SeverityFilter; label: string }[] = [
    { key: "all", label: "All" },
    { key: "critical", label: "Critical" },
    { key: "warning", label: "Warning" },
    { key: "info", label: "Info" },
  ];

  const columns: Column<Alert>[] = [
    {
      key: "severity",
      header: "Severity",
      sortable: true,
      render: (row) => <SeverityBadge severity={row.severity} />,
    },
    {
      key: "title",
      header: "Alert",
      sortable: true,
      render: (row) => {
        const isRead = (row.read_by ?? []).length > 0;
        return (
          <div className="max-w-md">
            <div className="flex items-center gap-2">
              {!isRead && (
                <span className="h-2 w-2 shrink-0 rounded-full bg-teal" />
              )}
              <span className={cn("text-sm", !isRead && "font-semibold")}>
                {row.title}
              </span>
            </div>
            {row.message && (
              <p className="mt-0.5 text-xs text-muted-foreground line-clamp-2">
                {row.message}
              </p>
            )}
          </div>
        );
      },
    },
    {
      key: "desktop_name",
      header: "Desktop",
      sortable: true,
      className: "hidden sm:table-cell",
      render: (row) => (
        <span className="text-sm text-card-foreground">{row.desktop_name}</span>
      ),
    },
    {
      key: "current_status",
      header: "Status Change",
      className: "hidden md:table-cell",
      render: (row) => {
        if (!row.previous_status && !row.current_status) {
          return <span className="text-xs text-muted-foreground">-</span>;
        }
        return (
          <div className="flex items-center gap-1.5">
            {row.previous_status && (
              <StatusBadge status={row.previous_status} />
            )}
            {row.previous_status && row.current_status && (
              <span className="text-xs text-muted-foreground">&rarr;</span>
            )}
            {row.current_status && (
              <StatusBadge status={row.current_status} />
            )}
          </div>
        );
      },
    },
    {
      key: "created_at",
      header: "Time",
      sortable: true,
      render: (row) => (
        <span className="text-xs text-muted-foreground whitespace-nowrap">
          {timeAgo(row.created_at)}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      render: (row) => {
        const isRead = (row.read_by ?? []).length > 0;
        if (isRead) return null;
        return (
          <button
            className="text-xs text-teal hover:text-teal/80 transition-colors whitespace-nowrap"
            onClick={(e) => {
              e.stopPropagation();
              markRead.mutate(row.id);
            }}
            disabled={markRead.isPending}
          >
            Mark read
          </button>
        );
      },
    },
  ];

  if (!isLoading && (!alerts || alerts.length === 0) && severityFilter === "all") {
    return (
      <div>
        <PageHeader
          title="Alerts"
          description="Desktop status change notifications"
        />
        <div className="mt-6">
          <EmptyState
            icon={Bell}
            title="No alerts yet"
            description="When your desktops change status, alerts will appear here. Configure rules in the Rules tab."
          />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Alerts"
        description="Desktop status change notifications"
        actions={
          unreadCount > 0 ? (
            <button
              className="flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
              onClick={() => markAllRead.mutate()}
              disabled={markAllRead.isPending}
            >
              <CheckCheck className="h-4 w-4" />
              Mark all read ({unreadCount})
            </button>
          ) : undefined
        }
      />

      {/* Severity filter */}
      <div className="flex gap-1.5">
        {severityOptions.map((opt) => (
          <button
            key={opt.key}
            className={cn(
              "rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
              severityFilter === opt.key
                ? "bg-teal text-white"
                : "bg-muted text-muted-foreground hover:text-foreground"
            )}
            onClick={() => setSeverityFilter(opt.key)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Table with max height */}
      <div className="max-h-[600px] overflow-y-auto">
        <DataTable
          columns={columns}
          data={alerts ?? []}
          keyExtractor={(row) => row.id}
          emptyMessage={
            severityFilter !== "all"
              ? `No ${severityFilter} alerts found`
              : "No alerts found"
          }
        />
      </div>
    </div>
  );
}
