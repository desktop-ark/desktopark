"use client";

import { useState, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Search, Users, Wifi, WifiOff, Clock } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { StatusBadge } from "../components/status-badge";
import { DataTable, type Column } from "../components/data-table";
import { EmptyState } from "../components/empty-state";
import { useSessions, desktopKeys } from "@/lib/hooks/use-desktops";
import { SESSION_LIMITS } from "@/lib/session-limits";
import type { DesktopSession, SessionState } from "@/lib/providers/types";

// ---------------------------------------------------------------------------
// Connection quality badge
// ---------------------------------------------------------------------------

function QualityBadge({ quality }: { quality: string }) {
  if (!quality || quality === "None") return <span className="text-xs text-muted-foreground">-</span>;

  const lower = quality.toLowerCase();
  const colorMap: Record<string, string> = {
    excellent: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400",
    good: "bg-blue-100 text-blue-700 dark:bg-blue-500/10 dark:text-blue-400",
    fair: "bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400",
    poor: "bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-400",
  };
  const classes = colorMap[lower] ?? "bg-muted text-muted-foreground";

  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${classes}`}>
      {quality}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Summary chip
// ---------------------------------------------------------------------------

function SummaryChip({
  label,
  value,
  icon: Icon,
  color,
}: {
  label: string;
  value: number;
  icon: typeof Users;
  color: string;
}) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
      <Icon className={`h-4 w-4 ${color}`} />
      <div>
        <p className="text-lg font-bold text-card-foreground leading-none">{value}</p>
        <p className="text-[11px] text-muted-foreground">{label}</p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

const sessionColumns: Column<DesktopSession>[] = [
  {
    key: "userName",
    header: "User",
    sortable: true,
    render: (row) => (
      <div>
        <span className="font-medium">{row.userName || row.userId || "-"}</span>
        {row.clientDevice && (
          <p className="text-xs text-muted-foreground truncate max-w-[180px]">{row.clientDevice}</p>
        )}
      </div>
    ),
  },
  {
    key: "state",
    header: "State",
    sortable: true,
    render: (row) => <StatusBadge status={row.state} />,
  },
  {
    key: "desktopName",
    header: "Desktop",
    sortable: true,
    render: (row) => <span className="text-sm">{row.desktopName || "-"}</span>,
  },
  {
    key: "source",
    header: "Source",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => <span className="text-xs text-muted-foreground">{row.source || "-"}</span>,
  },
  {
    key: "duration",
    header: "Duration",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => <span className="text-xs">{row.duration || "-"}</span>,
  },
  {
    key: "idleTime",
    header: "Idle",
    sortable: true,
    className: "hidden md:table-cell",
    render: (row) => <span className="text-xs text-muted-foreground">{row.idleTime || "-"}</span>,
  },
  {
    key: "clientIp",
    header: "Client IP",
    sortable: true,
    className: "hidden md:table-cell",
    render: (row) => <span className="text-xs font-mono">{row.clientIp || "-"}</span>,
  },
  {
    key: "connectionQuality",
    header: "Quality",
    sortable: true,
    className: "hidden lg:table-cell",
    render: (row) => <QualityBadge quality={row.connectionQuality} />,
  },
  {
    key: "latencyMs",
    header: "Latency",
    sortable: true,
    className: "hidden lg:table-cell",
    render: (row) =>
      row.latencyMs != null ? (
        <span className="text-xs">{row.latencyMs}ms</span>
      ) : (
        <span className="text-xs text-muted-foreground">-</span>
      ),
  },
  {
    key: "protocol",
    header: "Protocol",
    sortable: true,
    className: "hidden lg:table-cell",
    render: (row) => <span className="text-xs text-muted-foreground">{row.protocol || "-"}</span>,
  },
];

// ---------------------------------------------------------------------------
// State filter options
// ---------------------------------------------------------------------------

const STATE_OPTIONS: { label: string; value: SessionState | "All" }[] = [
  { label: "All States", value: "All" },
  { label: "Active", value: "Active" },
  { label: "Disconnected", value: "Disconnected" },
  { label: "Idle", value: "Idle" },
];

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function SessionsPage() {
  const [stateFilter, setStateFilter] = useState<SessionState | "All">("All");
  const [sourceFilter, setSourceFilter] = useState<string>("All");
  const [search, setSearch] = useState("");

  const queryClient = useQueryClient();
  const { data: sessions = [], isLoading, isFetching, dataUpdatedAt } = useSessions();

  const handleRefresh = () => {
    queryClient.invalidateQueries({ queryKey: desktopKeys.sessions() });
  };

  // Unique sources for the source filter dropdown
  const sourceOptions = useMemo(() => {
    const sources = new Set(sessions.map((s) => s.source).filter(Boolean));
    return ["All", ...Array.from(sources).sort()];
  }, [sessions]);

  // Client-side filtering
  const filtered = useMemo(() => {
    const searchLower = search.toLowerCase().slice(0, SESSION_LIMITS.MAX_SESSION_FILTER_LENGTH);
    return sessions.filter((s) => {
      if (stateFilter !== "All" && s.state !== stateFilter) return false;
      if (sourceFilter !== "All" && s.source !== sourceFilter) return false;
      if (searchLower) {
        const haystack = `${s.userName} ${s.desktopName} ${s.clientIp} ${s.clientDevice} ${s.userId}`.toLowerCase();
        if (!haystack.includes(searchLower)) return false;
      }
      return true;
    });
  }, [sessions, stateFilter, sourceFilter, search]);

  // Summary counts
  const counts = useMemo(() => {
    const total = sessions.length;
    const active = sessions.filter((s) => s.state === "Active").length;
    const disconnected = sessions.filter((s) => s.state === "Disconnected").length;
    const idle = sessions.filter((s) => s.state === "Idle").length;
    return { total, active, disconnected, idle };
  }, [sessions]);

  const lastUpdated = dataUpdatedAt
    ? new Date(dataUpdatedAt).toLocaleTimeString()
    : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Sessions"
        description="Monitor active user sessions across your desktop infrastructure"
        actions={
          <div className="flex items-center gap-2">
            {lastUpdated && (
              <span className="text-xs text-muted-foreground">
                Updated {lastUpdated}
              </span>
            )}
            <button
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-medium text-foreground hover:bg-muted transition-colors disabled:opacity-50"
              onClick={handleRefresh}
              disabled={isFetching}
              title="Refresh now"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
              {isFetching ? "Refreshing..." : "Refresh"}
            </button>
          </div>
        }
      />

      {/* Summary chips */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <SummaryChip label="Total" value={counts.total} icon={Users} color="text-teal" />
        <SummaryChip label="Active" value={counts.active} icon={Wifi} color="text-emerald-500" />
        <SummaryChip label="Disconnected" value={counts.disconnected} icon={WifiOff} color="text-red-500" />
        <SummaryChip label="Idle" value={counts.idle} icon={Clock} color="text-amber-500" />
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <select
          className="rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          value={stateFilter}
          onChange={(e) => setStateFilter(e.target.value as SessionState | "All")}
        >
          {STATE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        {/* Only when sessions actually come from more than one source. */}
        {sourceOptions.length > 2 && (
          <select
            className="rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            {sourceOptions.map((src) => (
              <option key={src} value={src}>
                {src === "All" ? "All Sources" : src}
              </option>
            ))}
          </select>
        )}

        <div className="relative flex-1 min-w-[180px] max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <input
            type="text"
            className="w-full rounded-lg border border-input bg-background pl-9 pr-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="Search user, host, IP..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={SESSION_LIMITS.MAX_SESSION_FILTER_LENGTH}
          />
        </div>

        {(stateFilter !== "All" || sourceFilter !== "All" || search) && (
          <span className="text-xs text-muted-foreground">
            {filtered.length} of {sessions.length} sessions
          </span>
        )}
      </div>

      {/* Table */}
      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      ) : sessions.length > 0 ? (
        <div className="max-h-[600px] overflow-y-auto">
          <DataTable
            columns={sessionColumns}
            data={filtered}
            keyExtractor={(s) => s.id}
            emptyMessage="No sessions match your filters"
          />
        </div>
      ) : (
        <EmptyState
          icon={Users}
          title="No active sessions"
          description="There are currently no user sessions on your desktop infrastructure. Sessions will appear here once users connect."
        />
      )}
    </div>
  );
}
