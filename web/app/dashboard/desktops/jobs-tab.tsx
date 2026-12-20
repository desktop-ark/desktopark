"use client";

import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { DataTable, type Column } from "../components/data-table";
import { TruncatedText } from "@/app/components/ui/truncated-text";
import { useJobs, type VdiJob } from "@/lib/hooks/use-jobs";

// The Activity view: what the agent is DOING (queued/running/succeeded/failed),
// kept separate from the desktop list (which is the observed STATE).

const STATE_STYLES: Record<string, string> = {
  queued: "bg-muted text-muted-foreground",
  running: "bg-teal/10 text-teal",
  succeeded: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  failed: "bg-red-500/10 text-red-600 dark:text-red-400",
  canceled: "bg-muted text-muted-foreground",
};

function StateBadge({ state }: { state: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
        STATE_STYLES[state] ?? "bg-muted text-muted-foreground"
      )}
    >
      {state === "running" && <span className="ark-spinner" />}
      {state}
    </span>
  );
}

/** Friendly relative time (client-side; dates arrive as ISO from the server). */
function relTime(iso: string | null): string {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** create_desktop → "Create desktop" (fallback for unmapped types). */
function prettyType(t: string): string {
  return t.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

// Short action labels so each Activity row stays on ONE line (the Target column
// already shows WHICH box). Add new job types here as they appear.
const JOB_LABELS: Record<string, string> = {
  create_desktop: "Create",
  recycle_desktop: "Recycle",
  delete_desktop: "Delete",
  delete_vm: "Delete",
  start_vm: "Start",
  stop_vm: "Stop",
  force_stop_vm: "Force-stop",
  restart_vm: "Restart",
  pool_reconcile: "Reconcile",
  domain_join: "Join",
  prepare_image: "Prepare",
  repair: "Repair",
  refresh_state: "Refresh",
  reap_orphans: "Reap",
  replicate_golden: "Replicate",
  create_ad_user: "New user",
  disable_ad_user: "Disable user",
  create_ad_group: "New group",
  add_ad_group_member: "Add member",
  remove_ad_group_member: "Remove member",
};

function jobLabel(t: string): string {
  return JOB_LABELS[t] ?? prettyType(t);
}

const columns: Column<VdiJob>[] = [
  {
    key: "target",
    header: "Target",
    sortable: true,
    // Computer names must never wrap — w-0 + nowrap makes the auto-layout table
    // give this column exactly the width one line of name needs, no more.
    className: "w-0 whitespace-nowrap",
    render: (r) => <span className="font-medium text-foreground">{r.target ?? "—"}</span>,
  },
  {
    key: "jobType",
    header: "Job",
    sortable: true,
    className: "w-0 whitespace-nowrap",
    render: (r) => <span className="font-medium text-foreground">{jobLabel(r.jobType)}</span>,
  },
  {
    key: "state",
    header: "State",
    sortable: true,
    className: "w-0 whitespace-nowrap",
    render: (r) => <StateBadge state={r.state} />,
  },
  {
    key: "attempts",
    header: "Attempts",
    className: "w-0 whitespace-nowrap",
    render: (r) => (
      <span className="tabular-nums text-muted-foreground">
        {r.attempts}/{r.maxAttempts}
      </span>
    ),
  },
  {
    key: "createdAt",
    header: "When",
    sortable: true,
    className: "w-0 whitespace-nowrap",
    render: (r) => (
      <span className="text-muted-foreground">
        {relTime(r.finishedAt ?? r.startedAt ?? r.createdAt)}
      </span>
    ),
  },
  {
    // Detail soaks up whatever width is left; max-w-0 is what lets `truncate`
    // work inside an auto-layout table cell. Full text on hover.
    key: "lastError",
    header: "Detail",
    className: "w-full max-w-0",
    render: (r) =>
      r.lastError ? (
        <TruncatedText text={r.lastError} className="text-red-600 dark:text-red-400" copyLabel="Copy error" />
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  },
];

export function JobsTab() {
  const { data: jobs = [], isLoading, isFetching, refetch } = useJobs();

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-foreground">Activity</h2>
          <p className="text-sm text-muted-foreground">
            Recent create / delete / power jobs — what the agent is doing. Desktops show the
            state; jobs show the actions.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
            onClick={() => refetch()}
            disabled={isFetching}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
            Refresh
          </button>
        </div>
      </div>

      {isLoading ? (
        <p className="p-4 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <div>
          <DataTable<VdiJob>
            columns={columns}
            data={jobs}
            keyExtractor={(j) => j.id}
            emptyMessage="No recent jobs."
            dense
          />
        </div>
      )}
    </div>
  );
}
